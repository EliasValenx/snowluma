'use strict';

/**
 * 关窗流程（M6）。
 *
 * 这是全工程最容易翻车的模块，任何一条防线缺失都会导致：
 *   - 弹窗叠三层（缺重入锁）
 *   - 关不掉机 / 注销卡死（缺 session-end 放行）
 *   - 退出死循环（缺 isQuitting 逃生门）
 *   - 窗口已销毁还在操作它（缺 await 后复检）
 *
 * 铁律：本文件不得引入 electron 模块，dialog 由 main.js 注入，
 * 因此可以在纯 Node 下被单测直接 require。
 *
 * 五条防线（缺一不可）：
 *   1. `if (state.isQuitting) return;`              —— 放行退出
 *   2. `e.preventDefault();`                        —— 任何 await 之前同步调用
 *   3. `if (state.dialogOpen) return;`              —— 重入锁
 *   4. `void handle(win).finally(...)`              —— 复位重入锁
 *   5. `win.on('session-end', ...)`                 —— 关机/注销绝不拦截
 *
 * 三条语义约束：
 *   - 「服务未运行」不等于「外部实例」：外部判定必须 running === true 且 startedByUs === false
 *   - 停止失败不得静默退出：必须二次确认（仍然退出 / 返回）
 *   - 记忆的 stop 不能绕开外部实例警告：那一次强制弹窗，且不改写记忆
 */

const { CLOSE_ACTION } = require('./constants.js');

const TITLE = '关闭 SnowLuma 桌面版';
const MESSAGE = '要只关闭窗口，还是连机器人一起停掉？';
const CHECKBOX_LABEL = '记住我的选择，下次不再询问';

const BUTTON_HIDE = '只关闭窗口（机器人继续运行）';
const BUTTON_STOP = '关闭并停止机器人';
const BUTTON_STOP_EXTERNAL = '关闭并停止机器人（当前实例非本程序启动）';
const BUTTON_CANCEL = '取消';

const DEFAULT_DETAIL = '机器人仍在后台运行时，可以直接从托盘图标重新打开控制台。';
const EXTERNAL_NOTE = '该进程由外部启动，强制结束可能中断正在执行的任务';

const ID_HIDE = 0;
const ID_STOP = 1;
const ID_CANCEL = 2;

/**
 * @param {object} deps
 * @param {{ showMessageBox: Function }} deps.dialog  Electron dialog（注入）
 * @param {{ get: Function, set: Function, save: Function }} deps.settings
 * @param {() => { startedByUs?: boolean }} [deps.getStatus]
 * @param {() => Promise<any>} deps.stopServer
 * @param {() => void} deps.quitApp
 * @param {{ info?: Function, warn?: Function, error?: Function }} [deps.logger]
 * @returns {{ attach: (win: any) => void, isQuitting: () => boolean, markQuitting: () => void }}
 */
function createCloseFlow(deps) {
  const opts = deps || {};
  const dialog = opts.dialog;
  const settings = opts.settings;
  const getStatus = opts.getStatus;
  const stopServer = opts.stopServer;
  const quitApp = opts.quitApp;
  const logger = opts.logger;
  // 自绘确认框（可选）。提供时优先使用；失败/未提供则回退到系统弹窗。
  const showCloseDialog = opts.showCloseDialog;

  const state = {
    isQuitting: false,
    dialogOpen: false,
  };

  function logError(msg, err) {
    try {
      if (logger && typeof logger.error === 'function') logger.error(msg, err);
    } catch (_e) {
      /* 日志失败绝不能影响主流程 */
    }
  }

  function logWarn(msg) {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(msg);
    } catch (_e) {
      /* 同上 */
    }
  }

  function readSetting(key) {
    try {
      if (settings && typeof settings.get === 'function') return settings.get(key);
    } catch (err) {
      logError('读取关窗设置失败', err);
    }
    return undefined;
  }

  function rememberAction(action) {
    try {
      if (settings && typeof settings.set === 'function') settings.set('closeAction', action);
      if (settings && typeof settings.save === 'function') settings.save();
    } catch (err) {
      logError('保存关窗方式失败', err);
    }
  }

  function isWindowGone(win) {
    try {
      if (!win) return true;
      if (typeof win.isDestroyed !== 'function') return false;
      return win.isDestroyed() === true;
    } catch (err) {
      logError('判断窗口是否已销毁失败', err);
      return true;
    }
  }

  /** 读取服务状态；失败返回 null（按「本程序托管」处理，绝不误判成外部实例） */
  function readStatus() {
    try {
      if (typeof getStatus === 'function') return getStatus() || null;
    } catch (err) {
      logError('读取服务状态失败，按本程序托管处理', err);
    }
    return null;
  }

  /**
   * 是否外部实例。
   * 必须同时满足「确实在运行」+「不是本程序启动」：
   * 服务未运行时 server.status() 返回 {running:false, startedByUs:false}，
   * 只看 startedByUs 会把「没在跑」误判成「外部进程」，离线页关窗也会弹外部警告。
   */
  function isExternalStatus(status) {
    return !!status && status.running === true && status.startedByUs === false;
  }

  /** 组装弹窗内容；外部启动的实例必须给出更强的警告文案 */
  function buildDialogContent(status) {
    const external = isExternalStatus(status);
    const buttons = [
      BUTTON_HIDE,
      external ? BUTTON_STOP_EXTERNAL : BUTTON_STOP,
      BUTTON_CANCEL,
    ];
    const detail = external ? DEFAULT_DETAIL + '\n' + EXTERNAL_NOTE : DEFAULT_DETAIL;

    return { buttons, detail, external };
  }

  /**
   * 停止失败后的二次确认。返回 true = 仍然退出，false = 返回继续使用。
   * 原则：绝不替用户静默退出——壳退了机器人还在跑，是最难排查的状态。
   * @param {any} win
   * @returns {Promise<boolean>}
   */
  async function confirmQuitAnyway(win) {
    if (!dialog || typeof dialog.showMessageBox !== 'function') {
      // 无法询问用户时不做破坏性决定：保持窗口，保留机器人
      logWarn('无法显示「机器人未能停止」确认框，保持窗口开启');
      return false;
    }

    const parent = isWindowGone(win) ? null : win;
    let result = null;
    try {
      result = await dialog.showMessageBox(parent, {
        type: 'warning',
        noLink: true,
        defaultId: 1,
        cancelId: 1,
        title: '机器人未能停止',
        message: '机器人进程没有成功停止。',
        detail:
          '可能原因：进程已在退出中、或权限不足。你可以仍然退出（机器人会留在后台运行），或返回继续使用。',
        buttons: ['仍然退出', '返回'],
      });
    } catch (err) {
      logError('显示「机器人未能停止」确认框失败，保持窗口开启', err);
      return false;
    }

    // await 后复检：干等期间窗口可能已被销毁，这时不能再卡住用户，直接放行退出
    if (isWindowGone(win)) {
      logWarn('二次确认期间窗口已销毁，按退出处理');
      return true;
    }

    return !!(result && result.response === 0);
  }

  /**
   * 停止机器人后退出。停止失败不静默退出，而是再问一次用户。
   * @param {any} win
   */
  async function stopThenQuit(win) {
    let stopFailed = null;
    try {
      if (typeof stopServer === 'function') await stopServer();
    } catch (err) {
      stopFailed = err || new Error('stopServer failed');
    }

    if (stopFailed) {
      logError('停止机器人失败，改为二次确认', stopFailed);
      const quitAnyway = await confirmQuitAnyway(win);
      if (!quitAnyway) return; // 返回：不退出、不隐藏窗口，机器人保持原状
    }

    // await 回来后必须复检：等待期间窗口可能已被销毁（例如 system 关机 / 用户已退出）
    if (isWindowGone(win)) logWarn('停止机器人期间窗口已销毁，跳过窗口操作');

    // 先立逃生门再触发退出，避免 app.quit() 再次走到 close 时被自己拦住
    state.isQuitting = true;
    try {
      if (typeof quitApp === 'function') quitApp();
    } catch (err) {
      logError('退出应用失败', err);
    }
  }

  /** 弹一次三按钮确认框并按选择执行（记忆勾选只影响此后自动流程） */
  async function askThenAct(win) {
    const content = buildDialogContent(readStatus());

    // 优先用自绘确认框：视觉与 WebUI 一致，且不会被长文案撑成一条横条
    if (typeof showCloseDialog === 'function') {
      let custom = null;
      try {
        custom = await showCloseDialog({ external: content.external === true });
      } catch (err) {
        logWarn('自绘确认框失败，回退系统弹窗', err);
        custom = null;
      }

      if (isWindowGone(win)) logWarn('等待用户选择期间窗口已销毁');

      if (custom && (custom.action === 'hide' || custom.action === 'stop')) {
        if (custom.remember === true) {
          rememberAction(custom.action === 'hide' ? CLOSE_ACTION.HIDE : CLOSE_ACTION.STOP);
        }
        if (custom.action === 'hide') {
          if (!isWindowGone(win)) win.hide();
          return;
        }
        await stopThenQuit(win);
        return;
      }
      if (custom && custom.action === 'cancel') return;
      // custom 为 null（弹窗不可用）→ 往下走系统弹窗兜底
    }

    if (!dialog || typeof dialog.showMessageBox !== 'function') {
      logError('未注入 dialog.showMessageBox，保持窗口开启', new Error('missing dialog'));
      return;
    }

    const parent = isWindowGone(win) ? null : win;
    const dialogOpts = {
      type: 'question',
      noLink: true,
      buttons: content.buttons,
      defaultId: ID_HIDE,
      cancelId: ID_CANCEL,
      title: TITLE,
      message: MESSAGE,
      detail: content.detail,
      checkboxLabel: CHECKBOX_LABEL,
      checkboxChecked: false,
    };

    let result = null;
    try {
      result = await dialog.showMessageBox(parent, dialogOpts);
    } catch (err) {
      // 弹窗失败时不要替用户做决定：保持窗口原样
      logError('显示关窗确认框失败，保持窗口开启', err);
      return;
    }

    // await 后复检：弹窗期间窗口可能已销毁
    if (isWindowGone(win)) logWarn('等待用户选择期间窗口已销毁');

    const response = result && typeof result.response === 'number' ? result.response : ID_CANCEL;
    const checked = !!(result && result.checkboxChecked);

    if (response !== ID_HIDE && response !== ID_STOP) return; // 取消 / 未知响应：什么都不做

    if (checked) rememberAction(response === ID_HIDE ? CLOSE_ACTION.HIDE : CLOSE_ACTION.STOP);

    if (response === ID_HIDE) {
      if (!isWindowGone(win)) win.hide();
      return;
    }

    await stopThenQuit(win);
  }

  /**
   * 处理一次关窗意图。本函数**不抛出**：任何异常都进 logger，避免 .finally 之后留下未处理拒绝。
   * @param {any} win
   */
  async function handle(win) {
    try {
      const action = readSetting('closeAction');

      if (action === CLOSE_ACTION.HIDE) {
        // hide 无破坏性，记忆可直接生效
        if (!isWindowGone(win)) win.hide();
        return;
      }

      if (action === CLOSE_ACTION.STOP) {
        const status = readStatus();
        if (!isExternalStatus(status)) {
          await stopThenQuit(win);
          return;
        }
        // 记忆的是 stop，但当前实例是用户手动启动的：强制本次走弹窗，
        // 不能靠记忆绕开「外部启动」警告；也不改写记忆（只是这一次询问）。
        logWarn('记忆的关窗方式为 stop，但机器人由外部启动，本次改为询问');
      }

      await askThenAct(win);
    } catch (err) {
      logError('关窗流程异常', err);
    }
  }

  /**
   * 挂载到窗口。仅允许调用一次（每个窗口一份）。
   * @param {any} win Electron BrowserWindow
   */
  function attach(win) {
    if (!win || typeof win.on !== 'function') return;

    win.on('close', function onClose(e) {
      if (state.isQuitting) return; // ① 放行：真正退出时不再拦截
      if (e && typeof e.preventDefault === 'function') e.preventDefault(); // ② 必须在任何 await 之前同步调用
      if (state.dialogOpen) return; // ③ 重入锁：连点 X / Alt+F4 只弹一个框
      state.dialogOpen = true;
      void handle(win).finally(function release() {
        state.dialogOpen = false;
      });
    });

    // ⑤ 关机 / 注销：系统发来 session-end，直接放行，绝不允许拦截
    win.on('session-end', function onSessionEnd() {
      state.isQuitting = true;
    });
  }

  function isQuitting() {
    return state.isQuitting === true;
  }

  function markQuitting() {
    state.isQuitting = true;
  }

  return { attach, isQuitting, markQuitting };
}

module.exports = { createCloseFlow };
