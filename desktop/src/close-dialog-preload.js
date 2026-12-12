'use strict';

/**
 * 关窗确认框的 preload：只暴露一个最小的提交接口，不给页面任何 Node 能力。
 */
const { contextBridge, ipcRenderer } = require('electron');

const id = new URLSearchParams(globalThis.location?.search || '').get('id') || '';

contextBridge.exposeInMainWorld('closeDialog', {
  choose: function choose(action, remember) {
    ipcRenderer.send('snowluma:close-dialog', {
      id: id,
      action: action === 'hide' || action === 'stop' ? action : 'cancel',
      remember: remember === true,
    });
  },
  /** 让主进程按页面内容高度调整窗口，避免固定高度出现大片留白 */
  resize: function resize(height) {
    const h = Number(height);
    if (!Number.isFinite(h) || h <= 0) return;
    ipcRenderer.send('snowluma:close-dialog-resize', { id: id, height: h });
  },
});
