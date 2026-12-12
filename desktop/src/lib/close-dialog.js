'use strict';

/**
 * 自绘关窗确认框。
 *
 * 为什么不用 dialog.showMessageBox：它是系统模态框，字体/圆角/配色/按钮排布全是 Windows 默认样式，
 * 与 WebUI 的视觉语言（14–16px 圆角、lavender 强调色、12.5px 正文）完全不搭；而且长文本会把
 * 系统弹窗撑得很宽。这里用一个 frameless 的 modal 子窗口渲染同风格的 HTML。
 *
 * 本模块需要 electron 的 BrowserWindow / ipcMain，由 main.js 注入。
 */

const CHANNEL = 'snowluma:close-dialog';
const RESIZE_CHANNEL = 'snowluma:close-dialog-resize';
const DIALOG_WIDTH = 432;
const DIALOG_HEIGHT = 200;
const MIN_HEIGHT = 150;
const MAX_HEIGHT = 340;

/**
 * @param {{BrowserWindow: any, ipcMain: any, dialogPath: string, preloadPath: string, logger?: any}} deps
 * @returns {(options: {parent: any, isDark: boolean, accent: string, external: boolean}) => Promise<{action: 'hide'|'stop'|'cancel', remember: boolean}>}
 */
function createCloseDialog(deps) {
  const BrowserWindow = deps && deps.BrowserWindow;
  const ipcMain = deps && deps.ipcMain;
  const dialogPath = deps && deps.dialogPath;
  const preloadPath = deps && deps.preloadPath;
  const logger = (deps && deps.logger) || { warn: function noop() {}, error: function noop() {} };

  if (typeof BrowserWindow !== 'function' || !ipcMain || !dialogPath || !preloadPath) {
    throw new TypeError('createCloseDialog 缺少必要依赖');
  }

  /** id -> { resolve, win } */
  const pending = new Map();
  let listenerReady = false;

  function ensureListener() {
    if (listenerReady) return;
    listenerReady = true;
    ipcMain.on(CHANNEL, function onMessage(event, payload) {
      if (!payload || typeof payload !== 'object') return;
      const entry = pending.get(payload.id);
      if (!entry) return;
      pending.delete(payload.id);
      const action = payload.action === 'hide' || payload.action === 'stop' ? payload.action : 'cancel';
      entry.resolve({ action: action, remember: payload.remember === true });
      closeQuietly(entry.win);
    });

    // 页面量出内容高度后回调，把窗口收紧到刚好容纳内容
    ipcMain.on(RESIZE_CHANNEL, function onResize(_event, payload) {
      if (!payload || typeof payload !== 'object') return;
      const entry = pending.get(payload.id);
      if (!entry || !entry.win) return;
      const win = entry.win;
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
      const h = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(Number(payload.height) || 0)));
      if (h <= 0) return;
      try {
        win.setContentSize(DIALOG_WIDTH, h);
      } catch (err) {
        /* 调整尺寸失败时保持原尺寸，不影响使用 */
      }
    });
  }

  function closeQuietly(win) {
    try {
      if (win && typeof win.isDestroyed === 'function' && !win.isDestroyed()) win.destroy();
    } catch (err) {
      /* 关闭失败不影响结果 */
    }
  }

  return function show(options) {
    const opts = options || {};
    const parent = opts.parent;
    const isDark = opts.isDark === true;
    const accent = typeof opts.accent === 'string' ? opts.accent : '#8561bd';
    const external = opts.external === true;
    const id = String(Date.now()) + '-' + String(Math.random()).slice(2, 8);

    ensureListener();

    return new Promise(function executor(resolve) {
      let settled = false;

      function finish(result) {
        if (settled) return;
        settled = true;
        pending.delete(id);
        resolve(result);
      }

      let win;
      try {
        win = new BrowserWindow({
          width: DIALOG_WIDTH,
          height: DIALOG_HEIGHT,
          parent: parent && !parent.isDestroyed() ? parent : undefined,
          modal: parent && !parent.isDestroyed() ? true : false,
          frame: false,
          hasShadow: true,
          resizable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          show: false,
          backgroundColor: isDark ? '#141824' : '#ffffff',
          webPreferences: {
            preload: preloadPath,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            devTools: false,
          },
        });
      } catch (err) {
        logger.error('创建关窗确认框失败', err);
        finish({ action: 'cancel', remember: false });
        return;
      }

      pending.set(id, { resolve: finish, win: win });

      win.once('ready-to-show', function onReady() {
        try {
          win.show();
          win.focus();
        } catch (err) {
          /* 显示失败时用户仍可通过父窗口操作 */
        }
      });

      win.on('closed', function onClosed() {
        // 用户用 Esc / 关闭键 / 系统事件关掉弹窗，一律按取消处理
        finish({ action: 'cancel', remember: false });
      });

      win.webContents.on('did-fail-load', function onFail(_e, code, desc) {
        logger.warn('关窗确认框加载失败：' + code + ' ' + desc);
        finish({ action: 'cancel', remember: false });
        closeQuietly(win);
      });

      win.loadFile(dialogPath, {
        query: {
          id: id,
          theme: isDark ? 'dark' : 'light',
          accent: accent,
          external: external ? '1' : '0',
        },
      }).catch(function onLoadError(err) {
        logger.error('加载关窗确认框失败', err);
        finish({ action: 'cancel', remember: false });
        closeQuietly(win);
      });
    });
  };
}

module.exports = { createCloseDialog };
