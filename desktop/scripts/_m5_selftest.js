'use strict';

/**
 * M5 window.js 导航策略自检（纯 mock，不启动 electron）。
 * 运行：node scripts/_m5_selftest.js
 */

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { createWindow } = require('../src/lib/window.js');

const BASE_URL = 'http://127.0.0.1:5099';
const SPLASH_PATH = path.join(__dirname, '..', 'src', 'renderer', 'splash.html');
const OFFLINE_PATH = path.join(__dirname, '..', 'src', 'renderer', 'offline.html');
const SPLASH_URL = pathToFileURL(SPLASH_PATH).href;

let passCount = 0;
let failCount = 0;

function check(label, condition, detail) {
  if (condition) {
    passCount += 1;
    console.log('  PASS  ' + label);
    return;
  }
  failCount += 1;
  console.log('  FAIL  ' + label + (detail ? '  -> ' + detail : ''));
}

function checkEqual(label, actual, expected) {
  check(label, actual === expected, '实际=' + JSON.stringify(actual) + ' 期望=' + JSON.stringify(expected));
}

function group(title) {
  console.log('\n[' + title + ']');
}

/* ---------------------------------------------------------------- mock */

function createMockWebContents(record) {
  const listeners = Object.create(null);

  const add = function add(event, fn, once) {
    if (!listeners[event]) listeners[event] = [];
    listeners[event].push({ fn: fn, once: once === true });
  };

  return {
    on: function on(event, fn) { add(event, fn, false); },
    once: function once(event, fn) { add(event, fn, true); },
    removeListener: function removeListener(event, fn) {
      const list = listeners[event] || [];
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].fn === fn) list.splice(i, 1);
      }
    },
    isDestroyed: function isDestroyed() { return false; },
    executeJavaScript: function executeJavaScript() { return Promise.resolve(); },
    setWindowOpenHandler: function setWindowOpenHandler(handler) {
      record.windowOpenHandler = handler;
    },
    emit: function emit(event, eventObj, url) {
      const list = (listeners[event] || []).slice();
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].once) this.removeListener(event, list[i].fn);
        list[i].fn(eventObj, url);
      }
    },
  };
}

function createHarness() {
  const record = {
    options: null,
    windowOpenHandler: null,
    shellCalls: [],
  };

  const shell = {
    openExternal: function openExternal(url) {
      record.shellCalls.push(url);
      return Promise.resolve();
    },
  };

  const settings = {
    store: {},
    set: function set(key, value) { this.store[key] = value; },
    save: function save() {},
  };

  function BrowserWindow(options) {
    record.options = options;
    this.webContents = createMockWebContents(record);
    this._handlers = Object.create(null);
    this.on = function on(event, fn) {
      if (!this._handlers[event]) this._handlers[event] = [];
      this._handlers[event].push(fn);
    };
    this.once = this.on;
    this.isDestroyed = function isDestroyed() { return false; };
    this.show = function show() {};
    this.maximize = function maximize() {};
    this.getNormalBounds = function getNormalBounds() {
      return { x: 10, y: 20, width: 1200, height: 800 };
    };
    this.loadURL = function loadURL(url) { record.loadedUrl = url; return Promise.resolve(); };
    this.loadFile = function loadFile(file) { record.loadedFile = file; return Promise.resolve(); };
  }

  const win = createWindow({
    BrowserWindow: BrowserWindow,
    shell: shell,
    screen: null,
    iconPath: null,
    bounds: null,
    wasMaximized: false,
    settings: settings,
    baseUrl: BASE_URL,
    splashPath: SPLASH_PATH,
    offlinePath: OFFLINE_PATH,
  });

  return { win: win, record: record, shell: shell, settings: settings };
}

/** 触发一次 will-navigate，返回 { prevented, shellCalls }。 */
function navigate(record, url) {
  const before = record.shellCalls.length;
  const event = {
    prevented: false,
    preventDefault: function preventDefault() { this.prevented = true; },
  };
  record.webContentsRef.emit('will-navigate', event, url);
  return { prevented: event.prevented, shellCalls: record.shellCalls.slice(before) };
}

/* ------------------------------------------------------------- 静音 warn */

const originalWarn = console.warn;
console.warn = function mutedWarn() {};

/* ---------------------------------------------------------------- 用例 */

group('用例 1：https://evil.example/x 跨源 -> 拦截并交系统浏览器');
{
  const h = createHarness();
  h.record.webContentsRef = h.win.webContents;
  const r = navigate(h.record, 'https://evil.example/x');
  checkEqual('preventDefault 被调用', r.prevented, true);
  checkEqual('openExternal 调用 1 次', r.shellCalls.length, 1);
  checkEqual('openExternal 参数正确', r.shellCalls[0], 'https://evil.example/x');
}

group('用例 2：file:///C:/Windows/System32/calc.exe -> 拦截且不 openExternal');
{
  const h = createHarness();
  h.record.webContentsRef = h.win.webContents;
  const r = navigate(h.record, 'file:///C:/Windows/System32/calc.exe');
  checkEqual('preventDefault 被调用', r.prevented, true);
  checkEqual('openExternal 未被调用', r.shellCalls.length, 0);
}

group('用例 3：ms-settings:network -> 拦截且不 openExternal');
{
  const h = createHarness();
  h.record.webContentsRef = h.win.webContents;
  const r = navigate(h.record, 'ms-settings:network');
  checkEqual('preventDefault 被调用', r.prevented, true);
  checkEqual('openExternal 未被调用', r.shellCalls.length, 0);
}

group('用例 4：localhost:5099 与 base 127.0.0.1:5099 视为同源');
{
  const h = createHarness();
  h.record.webContentsRef = h.win.webContents;
  const r = navigate(h.record, 'http://localhost:5099/processes');
  checkEqual('不 preventDefault', r.prevented, false);
  checkEqual('openExternal 未被调用', r.shellCalls.length, 0);
}

group('用例 5：127.0.0.1:5100 端口不同 -> 拦截');
{
  const h = createHarness();
  h.record.webContentsRef = h.win.webContents;
  const r = navigate(h.record, 'http://127.0.0.1:5100/x');
  checkEqual('preventDefault 被调用', r.prevented, true);
  checkEqual('openExternal 调用 1 次（http 允许外开）', r.shellCalls.length, 1);
}

group('用例 6：file: 指向 splashPath 本身 -> 不拦截');
{
  const h = createHarness();
  h.record.webContentsRef = h.win.webContents;
  const r = navigate(h.record, SPLASH_URL);
  checkEqual('不 preventDefault', r.prevented, false);
  checkEqual('openExternal 未被调用', r.shellCalls.length, 0);
}

group('用例 7：附加守卫（未破坏既有配置与导出）');
{
  const h = createHarness();
  checkEqual('导出 createWindow 为函数', typeof createWindow, 'function');
  const keys = ['loadApp', 'showOffline', 'loadSplash'];
  for (let i = 0; i < keys.length; i += 1) {
    checkEqual('实例挂载 ' + keys[i], typeof h.win[keys[i]], 'function');
  }
  checkEqual('webPreferences.sandbox === true', h.record.options.webPreferences.sandbox, true);
  checkEqual('webPreferences.backgroundThrottling === false', h.record.options.webPreferences.backgroundThrottling, false);
  checkEqual('webPreferences.contextIsolation === true', h.record.options.webPreferences.contextIsolation, true);
  checkEqual('setWindowOpenHandler 已注册', typeof h.record.windowOpenHandler, 'function');

  const denied = h.record.windowOpenHandler({ url: 'file:///C:/Windows/System32/calc.exe' });
  checkEqual('windowOpenHandler 对 file: 返回 deny', denied && denied.action, 'deny');
  checkEqual('windowOpenHandler 对 file: 不 openExternal', h.record.shellCalls.length, 0);

  const opened = h.record.windowOpenHandler({ url: 'https://example.com/a' });
  checkEqual('windowOpenHandler 对 https 仍 deny', opened && opened.action, 'deny');
  checkEqual('windowOpenHandler 对 https openExternal 1 次', h.record.shellCalls.length, 1);

  // will-redirect 走同一守卫
  const event = { prevented: false, preventDefault: function preventDefault() { this.prevented = true; } };
  h.win.webContents.emit('will-redirect', event, 'smb://evil/share');
  checkEqual('will-redirect 对 smb: 拦截', event.prevented, true);
  checkEqual('will-redirect 对 smb: 不 openExternal', h.record.shellCalls.length, 1);
}

console.warn = originalWarn;

/* ---------------------------------------------------------------- 汇总 */
console.log('\n----------------------------------------');
console.log('PASS ' + passCount + ' / FAIL ' + failCount);
console.log('----------------------------------------');

if (failCount > 0) {
  process.exit(1);
}
