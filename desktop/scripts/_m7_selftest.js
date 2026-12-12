'use strict';

/**
 * M7 tray.js 一次性自检（mock Tray / Menu / nativeImage，不启动 electron）。
 * 运行：node scripts/_m7_selftest.js
 *
 * 覆盖：
 *   1-5  基础契约（菜单结构 / busy 禁用 / setStatus / 点击分派 / destroy）
 *   6    action 抛错与异步拒绝不冒泡
 *   7    空图标退回 createEmpty()
 *   8    重试一次成功后恢复（TIMING.trayRetryMs）
 *   ⑦   连续两次失败：不在定时器里 throw（uncaughtException 计数 0）+ onFatal 调用 1 次
 *   ⑧   注入 logger 时失败路径只走 logger，console 完全不被调用
 *   ⑨   serverRunning 影响第二项文案（启动机器人 / 重启机器人）
 */

const assert = require('node:assert');
const { createTray } = require('../src/lib/tray.js');
const { TIMING } = require('../src/lib/constants.js');

const EXPECTED_START = ['打开控制台', '启动机器人', '-', '开机自启', '-', '打开日志目录', '退出 SnowLuma'];
const EXPECTED_RUNNING = ['打开控制台', '重启机器人', '-', '开机自启', '-', '打开日志目录', '退出 SnowLuma'];

function makeMocks(options) {
  const opts = options || {};
  const rec = {
    menus: [],
    setContextMenu: 0,
    toolTips: [],
    destroyed: 0,
    removedListeners: 0,
    created: 0,
    actions: { showWindow: 0, restartServer: 0, openLogs: 0, toggleAutostart: 0, quit: 0 },
  };

  class MockTray {
    constructor(icon) {
      rec.created += 1;
      if (typeof opts.failTimes === 'number' && rec.created <= opts.failTimes) {
        throw new Error('模拟 new Tray() 失败（登录瞬间偶发）');
      }
      this.icon = icon;
      this.toolTip = '';
      this.contextMenu = null;
      this.listeners = Object.create(null);
      this.isDestroyed = false;
      rec.last = this;
    }
    setToolTip(text) {
      this.toolTip = text;
      rec.toolTips.push(text);
    }
    setContextMenu(menu) {
      this.contextMenu = menu;
      rec.setContextMenu += 1;
    }
    on(event, fn) {
      if (!this.listeners[event]) this.listeners[event] = [];
      this.listeners[event].push(fn);
    }
    removeAllListeners() {
      this.listeners = Object.create(null);
      rec.removedListeners += 1;
    }
    destroy() {
      this.isDestroyed = true;
      rec.destroyed += 1;
    }
    emit(event) {
      (this.listeners[event] || []).forEach(function (fn) { fn(); });
    }
  }

  const Menu = {
    buildFromTemplate(template) {
      const menu = { template: template };
      rec.menus.push(menu);
      return menu;
    },
  };

  const nativeImage = {
    createFromPath(p) {
      if (opts.emptyIcon) return { path: p, isEmpty: () => true };
      return { path: p, isEmpty: () => false };
    },
    createEmpty() {
      rec.emptyIconUsed = true;
      return { empty: true, isEmpty: () => true };
    },
  };

  function actions() {
    return {
      showWindow() { rec.actions.showWindow += 1; },
      restartServer() { rec.actions.restartServer += 1; },
      openLogs() { rec.actions.openLogs += 1; },
      toggleAutostart() { rec.actions.toggleAutostart += 1; },
      quit() { rec.actions.quit += 1; },
    };
  }

  return { Tray: MockTray, Menu, nativeImage, rec, actions };
}

function labels(template) {
  return template.map(function (item) { return item.type === 'separator' ? '-' : item.label; });
}

function withSilencedConsole(fn) {
  const warn = console.warn;
  const error = console.error;
  const logs = { warn: [], error: [] };
  console.warn = function (msg) { logs.warn.push(String(msg)); };
  console.error = function (msg) { logs.error.push(String(msg)); };
  try {
    return fn(logs);
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

/** 同上，但覆盖 await 期间的定时器 / 微任务日志（重试路径都在 setTimeout 里）。 */
async function withSilencedConsoleAsync(fn) {
  const warn = console.warn;
  const error = console.error;
  const logs = { warn: [], error: [] };
  console.warn = function (msg) { logs.warn.push(String(msg)); };
  console.error = function (msg) { logs.error.push(String(msg)); };
  try {
    return await fn(logs);
  } finally {
    console.warn = warn;
    console.error = error;
  }
}

/** 全量 console 打桩：用来证明「注入 logger 后 console 一次都没被调用」。 */
function stubConsole() {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const calls = { log: [], warn: [], error: [] };
  console.log = function (msg) { calls.log.push(String(msg)); };
  console.warn = function (msg) { calls.warn.push(String(msg)); };
  console.error = function (msg) { calls.error.push(String(msg)); };
  return {
    calls: calls,
    restore: function () {
      console.log = orig.log;
      console.warn = orig.warn;
      console.error = orig.error;
    },
  };
}

function makeLogger() {
  const lines = { info: [], warn: [], error: [] };
  return {
    lines: lines,
    info(msg) { lines.info.push(String(msg)); },
    warn(msg) { lines.warn.push(String(msg)); },
    error(msg, err) { lines.error.push(String(msg) + (err ? ' :: ' + String(err && err.message) : '')); },
  };
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

const results = [];
function ok(name) {
  results.push(name);
  console.log('  ok  ' + name);
}

async function main() {
  // 1. 正常创建 + 菜单结构（serverRunning=false -> 第二项为「启动机器人」）
  withSilencedConsole(function () {
    const m = makeMocks();
    const state = { autostartEnabled: true, serverRunning: false, serverBusy: false };
    const tray = createTray({
      Tray: m.Tray, Menu: m.Menu, nativeImage: m.nativeImage,
      iconPath: 'build/app.ico', actions: m.actions(), getState: () => state,
    });

    assert.ok(tray.tray, 'tray 实例应可读（防 GC）');
    assert.strictEqual(m.rec.created, 1, '应只创建 1 个 Tray');
    assert.ok(m.rec.setContextMenu >= 1, '创建后应已 setContextMenu');
    assert.strictEqual(m.rec.last.toolTip, 'SnowLuma 桌面版', '初始 tooltip');

    const before = m.rec.setContextMenu;
    tray.refresh();
    const tpl = m.rec.last.contextMenu.template;
    assert.strictEqual(m.rec.setContextMenu, before + 1, 'refresh() 必须重新 setContextMenu');
    assert.deepStrictEqual(labels(tpl), EXPECTED_START, '菜单项数量与顺序固定');
    assert.strictEqual(tpl[1].label, '启动机器人', 'serverRunning=false 时第二项为启动');
    assert.strictEqual(tpl[3].type, 'checkbox', '开机自启是 checkbox');
    assert.strictEqual(tpl[3].checked, true, 'checked 取 getState().autostartEnabled');
    assert.strictEqual(tpl[1].enabled, true, 'serverRunning=false 时第二项可点');
    ok('菜单 7 项、顺序固定、checkbox checked、refresh 重建菜单');

    // 2. busy 时禁用第二项
    state.serverBusy = true;
    tray.refresh();
    assert.strictEqual(m.rec.last.contextMenu.template[1].enabled, false, 'serverBusy 时第二项禁用');
    state.serverBusy = false;
    tray.refresh();

    // 3. setStatus('离线')
    const n = m.rec.setContextMenu;
    tray.setStatus('离线');
    assert.strictEqual(m.rec.last.toolTip, 'SnowLuma 桌面版 · 离线');
    assert.ok(m.rec.last.toolTip.indexOf('离线') !== -1);
    assert.strictEqual(m.rec.setContextMenu, n + 1, 'setStatus 自动 refresh');
    tray.setStatus('在线');
    assert.strictEqual(m.rec.last.toolTip, 'SnowLuma 桌面版 · 在线');
    ok('setStatus("离线") 后 tooltip 含「离线」且自动 refresh');

    // 4. 菜单点击 + tray click
    m.rec.last.contextMenu.template[0].click();
    assert.strictEqual(m.rec.actions.showWindow, 1, '打开控制台 -> showWindow');
    m.rec.last.emit('click');
    assert.strictEqual(m.rec.actions.showWindow, 2, 'tray click -> showWindow');
    m.rec.last.contextMenu.template[6].click();
    assert.strictEqual(m.rec.actions.quit, 1, '退出 -> quit');
    ok('菜单 click / tray click 分派正确');

    // 5. destroy
    tray.destroy();
    assert.strictEqual(m.rec.destroyed, 1, 'destroy() 调用 tray.destroy()');
    assert.strictEqual(m.rec.removedListeners, 1, 'destroy() 移除所有监听');
    tray.refresh();
    tray.setStatus('在线'); // 已销毁，均不得抛错
    ok('destroy() 移除监听 + tray.destroy()，之后调用安全');
  });

  // 6. action 抛错不能冒泡
  await withSilencedConsoleAsync(async function (logs) {
    const m = makeMocks();
    const tray = createTray({
      Tray: m.Tray, Menu: m.Menu, nativeImage: m.nativeImage,
      iconPath: 'build/app.ico',
      actions: {
        showWindow() { throw new Error('boom'); },
        restartServer() { return Promise.reject(new Error('async boom')); },
        openLogs() {}, toggleAutostart() {}, quit() {},
      },
      getState: () => ({ autostartEnabled: false, serverRunning: true, serverBusy: false }),
    });
    m.rec.last.contextMenu.template[0].click();
    m.rec.last.contextMenu.template[1].click();
    await sleep(20); // 等异步拒绝走到日志回调
    assert.ok(logs.error.some(function (s) { return s.indexOf('boom') !== -1; }), '异常应打到 console.error');
    tray.destroy();
    ok('action 抛错/异步拒绝仅记 console.error，不崩调用方');
  });

  // 7. 空图标退回 createEmpty + warn（未注入 logger -> 退回 console）
  withSilencedConsole(function (logs) {
    const m = makeMocks({ emptyIcon: true });
    const tray = createTray({
      Tray: m.Tray, Menu: m.Menu, nativeImage: m.nativeImage,
      iconPath: 'build/app.ico', actions: m.actions(),
      getState: () => ({}),
    });
    assert.strictEqual(m.rec.emptyIconUsed, true, '空图标应退回 createEmpty()');
    assert.ok(logs.warn.length >= 1, '应记一条 console.warn');
    tray.destroy();
    ok('图标为空 -> createEmpty() + console.warn，不抛错');
  });

  // 8. new Tray() 失败 -> trayRetryMs 后重试一次成功
  await withSilencedConsoleAsync(async function () {
    const m = makeMocks({ failTimes: 1 });
    const tray = createTray({
      Tray: m.Tray, Menu: m.Menu, nativeImage: m.nativeImage,
      iconPath: 'build/app.ico', actions: m.actions(),
      getState: () => ({ autostartEnabled: false, serverRunning: false, serverBusy: false }),
    });
    assert.strictEqual(tray.tray, null, '首次失败时 tray 暂为 null');
    await sleep(TIMING.trayRetryMs + 120);
    assert.strictEqual(m.rec.created, 2, '应在 trayRetryMs 后重试一次');
    assert.ok(m.rec.last, '重试成功后有实例');
    assert.ok(m.rec.setContextMenu >= 1, '重试成功后重建菜单');
    tray.destroy();
    ok('new Tray() 首次失败 -> ' + TIMING.trayRetryMs + 'ms 后重试成功');
  });

  // ⑦ FIX-1：连续两次失败 -> 定时器内绝不 throw，onFatal 恰好被调 1 次且参数是 Error
  await withSilencedConsoleAsync(async function () {
    let uncaught = 0;
    const onUncaught = function () { uncaught += 1; };
    let fatalCalls = 0;
    let fatalArg = null;

    process.on('uncaughtException', onUncaught);
    const m = makeMocks({ failTimes: 2 });
    let tray = null;
    try {
      tray = createTray({
        Tray: m.Tray, Menu: m.Menu, nativeImage: m.nativeImage,
        iconPath: 'build/app.ico', actions: m.actions(),
        getState: () => ({ autostartEnabled: false, serverRunning: false, serverBusy: false }),
        onFatal: function (err) { fatalCalls += 1; fatalArg = err; },
      });
      assert.strictEqual(tray.tray, null, '首次失败时 tray 为 null');
      await sleep(TIMING.trayRetryMs + 150);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
    }

    assert.strictEqual(uncaught, 0, '定时器回调不得 throw 到 uncaughtException');
    assert.strictEqual(fatalCalls, 1, 'onFatal 应恰好被调用 1 次');
    assert.ok(fatalArg instanceof Error, 'onFatal 参数应为 Error');
    assert.strictEqual(m.rec.created, 2, '只重试 1 次（共 2 次 new Tray）');
    assert.strictEqual(tray.tray, null, '放弃后 tray 保持 null');
    tray.destroy(); // 失败后 destroy 仍需安全
    ok('⑦ 连续两次失败：uncaughtException=0、onFatal 调用 1 次且为 Error、只重试 1 次');
  });

  // ⑧ FIX-2：注入 logger 后，失败/降级路径只走 logger，console 一次都不被调用
  {
    const stub = stubConsole();
    const logger = makeLogger();
    const m = makeMocks({ failTimes: 2, emptyIcon: true });
    let tray = null;
    try {
      tray = createTray({
        Tray: m.Tray, Menu: m.Menu, nativeImage: m.nativeImage,
        iconPath: 'build/app.ico', actions: m.actions(),
        getState: () => ({ autostartEnabled: false, serverRunning: false, serverBusy: false }),
        logger: logger,
      });
      await sleep(TIMING.trayRetryMs + 150);
    } finally {
      stub.restore();
    }

    assert.ok(logger.lines.warn.length >= 1, '图标降级应走 logger.warn');
    assert.ok(logger.lines.error.length >= 2, '两次创建失败应走 logger.error');
    assert.strictEqual(stub.calls.warn.length, 0, '注入 logger 后 console.warn 不得被调用');
    assert.strictEqual(stub.calls.error.length, 0, '注入 logger 后 console.error 不得被调用');
    assert.strictEqual(stub.calls.log.length, 0, '注入 logger 后 console.log 不得被调用');
    if (tray) tray.destroy();
    ok('⑧ 注入 logger：warn/error 全部落 logger，console 调用为 0');
  }

  // ⑨ FIX-3：serverRunning 真正影响第二项 UI 文案
  withSilencedConsole(function () {
    const m = makeMocks();
    const state = { autostartEnabled: false, serverRunning: false, serverBusy: false };
    const tray = createTray({
      Tray: m.Tray, Menu: m.Menu, nativeImage: m.nativeImage,
      iconPath: 'build/app.ico', actions: m.actions(), getState: () => state,
    });

    assert.strictEqual(m.rec.last.contextMenu.template[1].label, '启动机器人', '未运行 -> 启动机器人');
    assert.deepStrictEqual(labels(m.rec.last.contextMenu.template), EXPECTED_START);

    state.serverRunning = true;
    tray.refresh();
    assert.strictEqual(m.rec.last.contextMenu.template[1].label, '重启机器人', '运行中 -> 重启机器人');
    assert.deepStrictEqual(labels(m.rec.last.contextMenu.template), EXPECTED_RUNNING);

    // 动态文案不影响动作绑定：仍派发 restartServer
    m.rec.last.contextMenu.template[1].click();
    assert.strictEqual(m.rec.actions.restartServer, 1, '第二项 -> restartServer');

    state.serverRunning = false;
    tray.refresh();
    m.rec.last.contextMenu.template[1].click();
    assert.strictEqual(m.rec.actions.restartServer, 2, '启动状态下同一动作仍为 restartServer');
    tray.destroy();
    ok('⑨ serverRunning=false -> 「启动机器人」，true -> 「重启机器人」，动作不变');
  });

  console.log('\nM7 tray.js 自检通过：' + results.length + ' 组断言');
}

main().catch(function (err) {
  console.error('\nM7 自检失败：', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
