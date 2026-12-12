'use strict';

/**
 * 托盘模块（M7）。
 *
 * 契约：
 *   createTray({ Tray, Menu, nativeImage, iconPath, actions, getState, logger?, onFatal? })
 *     -> { refresh, setStatus, destroy, tray }
 *
 * actions 固定字段：{ showWindow, restartServer, openLogs, toggleAutostart, quit }
 * getState() -> { autostartEnabled, serverRunning, serverBusy }
 *
 * 可选依赖：
 *   logger  —— { info, warn, error }，打包后是无控制台 GUI 进程，日志必须落到文件；
 *              未提供时才退回 console（console 输出在 GUI 进程里会丢失）。
 *   onFatal —— function(err)，重试创建托盘仍失败时回调一次，供 main.js 决定是否弹窗/退出；
 *              未提供则只记录日志，安静放弃。
 *
 * 本文件不得 require('electron')；Tray / Menu / nativeImage 全部由 main.js 注入，
 * 保证可在纯 Node 下 require 与单测。
 */

const { TIMING } = require('./constants.js');

const BASE_TIP = 'SnowLuma 桌面版';
const STATUS_ONLINE = '在线';
const STATUS_OFFLINE = '离线';

const LABEL_RESTART = '重启机器人';
const LABEL_START = '启动机器人';

/**
 * 模块级闭包持有托盘实例。
 * new Tray() 返回的实例一旦被 GC 回收，任务栏图标会直接消失，所以绝不能只存局部变量。
 */
let trayRef = null;

function errText(err) {
  if (!err) return String(err);
  return err.message ? err.message : String(err);
}

/**
 * lib 层不直接写 console：优先走注入的 logger，缺失或自身抛错时才退回 console。
 * 任何一次日志失败都不允许影响托盘主流程。
 */
function createLog(logger) {
  const target = logger && typeof logger === 'object' ? logger : null;

  function toConsole(level, msg) {
    if (typeof console === 'undefined' || !console) return;
    const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    if (typeof fn !== 'function') return;
    try {
      fn.call(console, msg);
    } catch (_) {
      // 兜底输出也失败，只能静默
    }
  }

  function emit(level, msg, err) {
    if (target && typeof target[level] === 'function') {
      try {
        if (err === undefined) target[level](msg);
        else target[level](msg, err);
        return;
      } catch (_) {
        // logger 自身异常：退回 console，绝不外抛
      }
    }
    toConsole(level, msg);
    if (err && err.stack) toConsole(level, String(err.stack));
  }

  return {
    info: function (msg) { emit('info', msg); },
    warn: function (msg) { emit('warn', msg); },
    error: function (msg, err) { emit('error', msg, err); },
  };
}

/**
 * 图标优先用多尺寸 ICO 路径；读不出来就退回空图标并告警，绝不抛错。
 * 不从 512 PNG resize 生成小图（会糊）。
 */
function loadIcon(nativeImage, iconPath, log) {
  let image = null;
  try {
    image = nativeImage.createFromPath(iconPath);
  } catch (err) {
    log.warn('[tray] 读取托盘图标失败，改用空图标：' + iconPath + ' (' + errText(err) + ')');
  }
  if (!image) {
    log.warn('[tray] 托盘图标不可用，改用空图标：' + iconPath);
    return nativeImage.createEmpty();
  }
  if (typeof image.isEmpty === 'function' && image.isEmpty()) {
    log.warn('[tray] 托盘图标为空，改用空图标：' + iconPath);
    return nativeImage.createEmpty();
  }
  return image;
}

function normalizeStatus(text) {
  if (text === STATUS_ONLINE || text === STATUS_OFFLINE) return text;
  if (typeof text === 'string' && text.length > 0) return text;
  return STATUS_OFFLINE;
}

function createTray(deps) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('createTray 必须传入依赖对象');
  }

  const Tray = deps.Tray;
  const Menu = deps.Menu;
  const nativeImage = deps.nativeImage;
  const iconPath = deps.iconPath;
  const actions = deps.actions || {};
  const getState = typeof deps.getState === 'function' ? deps.getState : null;
  const onFatal = typeof deps.onFatal === 'function' ? deps.onFatal : null;
  const log = createLog(deps.logger);

  if (typeof Tray !== 'function') throw new TypeError('createTray: 缺少注入的 Tray 构造函数');
  if (!Menu || typeof Menu.buildFromTemplate !== 'function') throw new TypeError('createTray: 缺少注入的 Menu');
  if (!nativeImage || typeof nativeImage.createFromPath !== 'function') {
    throw new TypeError('createTray: 缺少注入的 nativeImage');
  }
  if (typeof iconPath !== 'string' || iconPath.length === 0) {
    throw new TypeError('createTray: 缺少 iconPath');
  }

  const icon = loadIcon(nativeImage, iconPath, log);

  let status = STATUS_OFFLINE;
  let statusSet = false;
  let held = null;
  let destroyed = false;
  let retryTimer = null;
  let refreshTimer = null;

  /** 未调用 setStatus 之前保持契约里的裸文案「SnowLuma 桌面版」。 */
  function tip() {
    return statusSet ? BASE_TIP + ' · ' + status : BASE_TIP;
  }

  /** getState 由 main.js 提供，任何异常都不能影响托盘本身可用。 */
  function readState() {
    const fallback = { autostartEnabled: false, serverRunning: false, serverBusy: false };
    if (!getState) return fallback;
    try {
      const s = getState();
      if (!s || typeof s !== 'object') return fallback;
      return {
        autostartEnabled: s.autostartEnabled === true,
        serverRunning: s.serverRunning === true,
        serverBusy: s.serverBusy === true,
      };
    } catch (err) {
      log.error('[tray] getState 抛错：' + errText(err), err);
      return fallback;
    }
  }

  /** 所有菜单动作统一走这里：同步异常 + 异步拒绝都不能让托盘点击崩主进程。 */
  function run(label, fn) {
    if (typeof fn !== 'function') {
      log.warn('[tray] 菜单动作未注入：' + label);
      return;
    }
    try {
      const ret = fn();
      if (ret && typeof ret.then === 'function') {
        Promise.resolve(ret).then(null, function (err) {
          log.error('[tray] 菜单动作异步失败（' + label + '）：' + errText(err), err);
        });
      }
    } catch (err) {
      log.error('[tray] 菜单动作失败（' + label + '）：' + errText(err), err);
    }
  }

  function buildTemplate() {
    const s = readState();
    // 服务未运行时也必须可点（用于启动）；仅 busy 时禁用，避免并发重启
    const canRestart = s.serverBusy !== true;
    // serverRunning 直接影响第二项文案：未运行 = 启动，运行中 = 重启
    const serverLabel = s.serverRunning ? LABEL_RESTART : LABEL_START;

    return [
      {
        label: '打开控制台',
        click: function () { run('打开控制台', actions.showWindow); },
      },
      {
        label: serverLabel,
        enabled: canRestart,
        click: function () { run(serverLabel, actions.restartServer); },
      },
      { type: 'separator' },
      {
        label: '开机自启',
        type: 'checkbox',
        checked: s.autostartEnabled,
        click: function () {
          run('开机自启', actions.toggleAutostart);
          refreshSoon();
        },
      },
      { type: 'separator' },
      {
        label: '打开日志目录',
        click: function () { run('打开日志目录', actions.openLogs); },
      },
      {
        label: '退出 SnowLuma',
        click: function () { run('退出 SnowLuma', actions.quit); },
      },
    ];
  }

  /**
   * Windows 上只改 menuItem.checked 不一定刷新，所以一律整体重建菜单。
   */
  function refresh() {
    if (destroyed || !held) return;
    let menu = null;
    try {
      menu = Menu.buildFromTemplate(buildTemplate());
    } catch (err) {
      log.error('[tray] 构建托盘菜单失败：' + errText(err), err);
      return;
    }
    try {
      held.setContextMenu(menu);
    } catch (err) {
      log.error('[tray] setContextMenu 失败：' + errText(err), err);
    }
  }

  /** 动作可能异步改状态，下一拍再刷新，避免抢在状态落盘之前。 */
  function refreshSoon() {
    if (destroyed || refreshTimer) return;
    refreshTimer = setTimeout(function () {
      refreshTimer = null;
      refresh();
    }, 0);
  }

  function setStatus(text) {
    status = normalizeStatus(text);
    statusSet = true;
    if (!destroyed && held) {
      try {
        held.setToolTip(tip());
      } catch (err) {
        log.error('[tray] setToolTip 失败：' + errText(err), err);
      }
    }
    refresh();
  }

  function spawnTray() {
    const tray = new Tray(icon);
    tray.setToolTip(tip());
    tray.on('click', function () { run('打开控制台', actions.showWindow); });
    held = tray;
    trayRef = tray;
    return tray;
  }

  /**
   * 重试仍失败时唯一允许的出口。
   * 绝不能在 setTimeout 回调里 throw——那会变成 uncaughtException，
   * 自启模式下既无托盘也无窗口，用户只能开任务管理器。
   */
  function giveUp(err) {
    held = null;
    if (onFatal) {
      try {
        onFatal(err);
      } catch (cbErr) {
        log.error('[tray] onFatal 回调自身抛错：' + errText(cbErr), cbErr);
      }
      return;
    }
    log.warn('[tray] 未注入 onFatal，托盘创建失败后已放弃（自启模式下将无任何界面）');
  }

  /**
   * 登录瞬间 new Tray() 偶发失败，重试一次（自启场景必须）。
   * 只重试 1 次；仍失败则清理现场、回调 onFatal、干净放弃，不留定时器也不抛错。
   */
  function createWithRetry() {
    try {
      return spawnTray();
    } catch (err) {
      log.error('[tray] 创建托盘失败，' + TIMING.trayRetryMs + 'ms 后重试一次：' + errText(err), err);
    }

    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (destroyed) return;
      try {
        spawnTray();
        refresh();
      } catch (err) {
        log.error('[tray] 重试创建托盘仍失败，放弃创建：' + errText(err), err);
        giveUp(err);
      }
    }, TIMING.trayRetryMs);

    return null;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;

    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }

    const tray = held;
    held = null;

    if (tray) {
      try {
        tray.removeAllListeners();
      } catch (err) {
        log.error('[tray] removeAllListeners 失败：' + errText(err), err);
      }
      try {
        tray.destroy();
      } catch (err) {
        log.error('[tray] destroy 失败：' + errText(err), err);
      }
    }

    if (trayRef === tray) trayRef = null;
  }

  createWithRetry();
  refresh();

  const api = { refresh: refresh, setStatus: setStatus, destroy: destroy };
  Object.defineProperty(api, 'tray', {
    enumerable: true,
    get: function () { return held; },
  });

  return api;
}

module.exports = { createTray };
