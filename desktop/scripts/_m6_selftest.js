'use strict';

/**
 * M6 close-flow 自检（纯 Node，无 electron、无网络、无对话框）。
 *
 * 运行：node scripts/_m6_selftest.js
 * 覆盖：取消 / 记住 hide / 记住 stop / 连点两次只弹一次 / isQuitting 放行 / 外部实例文案
 *       / 未运行不误判外部 / 停止失败二次确认 / 记忆 stop 不绕过外部警告 / 记忆 hide 不误伤
 */

const path = require('node:path');
const { EventEmitter } = require('node:events');

const closeFlowPath = path.join(__dirname, '..', 'src', 'lib', 'close-flow.js');
const { createCloseFlow } = require(closeFlowPath);

const results = [];

function check(name, ok, extra) {
  results.push({ name, ok: !!ok, extra: extra || '' });
}

function eq(name, actual, expected) {
  const ok = actual === expected;
  check(name, ok, ok ? '' : ' 期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual));
}

/** 造一个假窗口：EventEmitter + hide/isDestroyed/destroy 计数 */
function createWindow() {
  const win = new EventEmitter();
  win.hideCalls = 0;
  win.destroyed = false;
  win.prevented = 0;
  win.hide = function hide() {
    win.hideCalls += 1;
  };
  win.isDestroyed = function isDestroyed() {
    return win.destroyed;
  };
  win.destroy = function destroy() {
    win.destroyed = true;
  };
  return win;
}

/** 触发一次 close，返回事件对象（用于观测 preventDefault 是否被调用） */
function fireClose(win) {
  const e = {
    prevented: 0,
    preventDefault() {
      this.prevented += 1;
      win.prevented += 1;
    },
  };
  win.emit('close', e);
  return e;
}

const flush = (ms) => new Promise((resolve) => setTimeout(resolve, ms || 30));

function createHarness(cfg) {
  const conf = cfg || {};
  const store = { closeAction: Object.prototype.hasOwnProperty.call(conf, 'closeAction') ? conf.closeAction : 'ask' };
  const calls = { save: 0, stop: 0, quit: 0, dialog: 0 };
  const seen = [];

  const settings = {
    get(key) {
      return store[key];
    },
    set(key, val) {
      store[key] = val;
    },
    save() {
      calls.save += 1;
    },
  };

  const dialog = {
    showMessageBox(parent, opts) {
      calls.dialog += 1;
      seen.push({ parent, opts });
      if (typeof conf.showMessageBox === 'function') return conf.showMessageBox(parent, opts);
      const response = conf.response === undefined ? 2 : conf.response;
      return Promise.resolve({ response, checkboxChecked: !!conf.checkboxChecked });
    },
  };

  const win = createWindow();
  const flow = createCloseFlow({
    dialog,
    settings,
    getStatus() {
      if (typeof conf.status === 'function') return conf.status();
      return conf.status || { startedByUs: true };
    },
    stopServer() {
      calls.stop += 1;
      if (conf.stopRejects) return Promise.reject(new Error(conf.stopRejects === true ? 'mock stop failure' : conf.stopRejects));
      return Promise.resolve(true);
    },
    quitApp() {
      calls.quit += 1;
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  flow.attach(win);

  return { flow, win, store, calls, seen };
}

/** 按顺序吐出一串弹窗结果，用于「三按钮框 + 二次确认框」这类多段交互 */
function queueDialogs(list) {
  const queue = list.slice();
  return function showMessageBox() {
    const next = queue.shift();
    return Promise.resolve(next || { response: 2, checkboxChecked: false });
  };
}

async function main() {
  // ── ① 取消：hide 与 quitApp 都不得被调用 ───────────────────────────────
  {
    const h = createHarness({ response: 2, checkboxChecked: false });
    fireClose(h.win);
    await flush();
    eq('① 取消后 win.hide 未被调用', h.win.hideCalls, 0);
    eq('① 取消后 quitApp 未被调用', h.calls.quit, 0);
    eq('① 取消后 stopServer 未被调用', h.calls.stop, 0);
    eq('① 取消时确实弹出一次确认框', h.calls.dialog, 1);
    eq('① 取消不写入 closeAction', h.store.closeAction, 'ask');
  }

  // ── ② 选 hide 且勾记住 ────────────────────────────────────────────────
  {
    const h = createHarness({ response: 0, checkboxChecked: true });
    fireClose(h.win);
    await flush();
    eq('② hide 被调用 1 次', h.win.hideCalls, 1);
    eq('② quitApp 未被调用', h.calls.quit, 0);
    eq('② settings 写入 hide', h.store.closeAction, 'hide');
    eq('② settings.save 被调用', h.calls.save, 1);
  }

  // ── ③ 选 stop 且勾记住 ────────────────────────────────────────────────
  {
    const h = createHarness({ response: 1, checkboxChecked: true });
    fireClose(h.win);
    await flush(50);
    eq('③ stopServer 被调用', h.calls.stop, 1);
    eq('③ quitApp 被调用', h.calls.quit, 1);
    eq('③ settings 写入 stop', h.store.closeAction, 'stop');
    eq('③ stop 路径不调用 win.hide', h.win.hideCalls, 0);
  }

  // ── ④ 连点两次 close 只弹一个框 ───────────────────────────────────────
  {
    const h = createHarness({
      showMessageBox() {
        return new Promise((resolve) => {
          setTimeout(() => resolve({ response: 2, checkboxChecked: false }), 40);
        });
      },
    });
    fireClose(h.win); // 第一次：进入 handle，弹窗挂在 pending
    fireClose(h.win); // 第二次：应被 dialogOpen 重入锁挡住
    const first = h.win.prevented;
    await flush(100);
    eq('④ dialog 只被调用 1 次', h.calls.dialog, 1);
    eq('④ 两次 close 都同步 preventDefault', first, 2);
    const h2 = createHarness({ response: 2 });
    fireClose(h2.win);
    await flush();
    fireClose(h2.win); // 上一个流程结束后，重入锁必须已复位
    await flush();
    eq('④ 上一次流程结束后重入锁已复位', h2.calls.dialog, 2);
  }

  // ── ⑤ markQuitting 后放行，不弹窗也不 preventDefault ──────────────────
  {
    const h = createHarness({ response: 2 });
    h.flow.markQuitting();
    eq('⑤ isQuitting() 返回 true', h.flow.isQuitting(), true);
    const e = fireClose(h.win);
    await flush();
    eq('⑤ 未弹出确认框', h.calls.dialog, 0);
    eq('⑤ 事件未被 preventDefault', e.prevented, 0);
    eq('⑤ 窗口未被隐藏', h.win.hideCalls, 0);
    eq('⑤ quitApp 未被额外调用', h.calls.quit, 0);
  }

  // ── ⑥ startedByUs:false 时按钮文案与 detail ───────────────────────────
  {
    const h = createHarness({ response: 2, status: { running: true, startedByUs: false } });
    fireClose(h.win);
    await flush();
    const call = h.seen[0];
    const opts = call ? call.opts : {};
    const buttons = opts.buttons || [];

    eq('⑥ dialog 被调用一次', h.calls.dialog, 1);
    eq('⑥ parent 为窗口本身', call ? call.parent === h.win : false, true);
    eq('⑥ type=question', opts.type, 'question');
    eq('⑥ noLink=true', opts.noLink, true);
    eq('⑥ defaultId=0', opts.defaultId, 0);
    eq('⑥ cancelId=2', opts.cancelId, 2);
    eq('⑥ title 正确', opts.title, '关闭 SnowLuma 桌面版');
    eq('⑥ message 正确', opts.message, '要只关闭窗口，还是连机器人一起停掉？');
    eq('⑥ checkboxLabel 正确', opts.checkboxLabel, '记住我的选择，下次不再询问');
    eq('⑥ checkboxChecked 默认 false', opts.checkboxChecked, false);
    eq('⑥ 按钮个数为 3', buttons.length, 3);
    eq('⑥ 第一个按钮文案', buttons[0], '只关闭窗口（机器人继续运行）');
    check(
      '⑥ 第二个按钮文案包含（当前实例非本程序启动）',
      typeof buttons[1] === 'string' && buttons[1].indexOf('（当前实例非本程序启动）') >= 0,
      ' 实际 ' + JSON.stringify(buttons[1])
    );
    eq('⑥ 第二个按钮完整文案', buttons[1], '关闭并停止机器人（当前实例非本程序启动）');
    eq('⑥ 第三个按钮文案', buttons[2], '取消');
    check(
      '⑥ detail 含「外部启动」',
      typeof opts.detail === 'string' && opts.detail.indexOf('外部启动') >= 0,
      ' 实际 ' + JSON.stringify(opts.detail)
    );
    eq('⑥ 取消后不写 closeAction', h.store.closeAction, 'ask');

    // 对照组：本程序启动的实例不得带后缀
    const normal = createHarness({ response: 2, status: { running: true, startedByUs: true } });
    fireClose(normal.win);
    await flush();
    const normalButtons = (normal.seen[0] && normal.seen[0].opts.buttons) || [];
    eq('⑥ 对照组第二个按钮无后缀', normalButtons[1], '关闭并停止机器人');
    check(
      '⑥ 对照组 detail 不含「外部启动」',
      (normal.seen[0].opts.detail || '').indexOf('外部启动') < 0,
      ''
    );
  }

  // ── ⑦ 服务未运行（running:false + startedByUs:false）不得误判为外部实例 ──
  {
    const h = createHarness({ response: 2, status: { running: false, startedByUs: false } });
    fireClose(h.win);
    await flush();
    const opts = (h.seen[0] && h.seen[0].opts) || {};
    const buttons = opts.buttons || [];
    const joined = buttons.join(' | ');
    eq('⑦ dialog 被调用一次', h.calls.dialog, 1);
    eq('⑦ 第二个按钮为普通文案', buttons[1], '关闭并停止机器人');
    check(
      '⑦ 按钮文案不含「非本程序启动」',
      joined.indexOf('非本程序启动') < 0,
      ' 实际 ' + JSON.stringify(joined)
    );
    check(
      '⑦ detail 不含「外部启动」',
      typeof opts.detail === 'string' && opts.detail.indexOf('外部启动') < 0,
      ' 实际 ' + JSON.stringify(opts.detail)
    );
  }

  // ── ⑧ stopServer 抛错：必须先二次确认，再按用户选择执行 ────────────────
  {
    // ⑧-a 用户选「返回」：quitApp 与 win.hide 都不动，窗口保留
    const h = createHarness({
      showMessageBox: queueDialogs([
        { response: 1, checkboxChecked: false }, // 三按钮框：关闭并停止机器人
        { response: 1 }, // 二次确认：返回
      ]),
      stopRejects: true,
    });
    fireClose(h.win);
    await flush(80);
    eq('⑧ 停止失败后共弹两个框', h.calls.dialog, 2);
    const second = (h.seen[1] && h.seen[1].opts) || {};
    eq('⑧ 二次确认 title', second.title, '机器人未能停止');
    eq('⑧ 二次确认 message', second.message, '机器人进程没有成功停止。');
    eq('⑧ 二次确认 type', second.type, 'warning');
    eq('⑧ 二次确认 noLink', second.noLink, true);
    eq('⑧ 二次确认 defaultId=1', second.defaultId, 1);
    eq('⑧ 二次确认 cancelId=1', second.cancelId, 1);
    eq('⑧ 二次确认按钮个数', (second.buttons || []).length, 2);
    eq('⑧ 二次确认第一个按钮', (second.buttons || [])[0], '仍然退出');
    eq('⑧ 二次确认第二个按钮', (second.buttons || [])[1], '返回');
    eq('⑧ 返回后 quitApp 未被调用', h.calls.quit, 0);
    eq('⑧ 返回后 win.hide 未被调用', h.win.hideCalls, 0);
    eq('⑧ 返回后窗口保留', h.win.isDestroyed(), false);
    eq('⑧ 返回后 isQuitting 仍为 false', h.flow.isQuitting(), false);
    eq('⑧ 返回不改写 closeAction', h.store.closeAction, 'ask');

    // ⑧-b 用户选「仍然退出」：quitApp 必须被调用
    const h2 = createHarness({
      showMessageBox: queueDialogs([
        { response: 1, checkboxChecked: false },
        { response: 0 }, // 仍然退出
      ]),
      stopRejects: true,
    });
    fireClose(h2.win);
    await flush(80);
    eq('⑧ 仍然退出时共弹两个框', h2.calls.dialog, 2);
    eq('⑧ 仍然退出时 quitApp 被调用', h2.calls.quit, 1);
    eq('⑧ 仍然退出时 isQuitting=true', h2.flow.isQuitting(), true);
    eq('⑧ 仍然退出时不走 hide 路径', h2.win.hideCalls, 0);
  }

  // ── ⑨ 记忆 stop + 外部实例：仍然弹窗，不被记忆绕过 ─────────────────────
  {
    const h = createHarness({
      closeAction: 'stop',
      response: 2, // 用户取消
      status: { running: true, startedByUs: false },
    });
    fireClose(h.win);
    await flush(50);
    eq('⑨ 外部实例仍弹出确认框', h.calls.dialog, 1);
    eq('⑨ 未直接停止机器人', h.calls.stop, 0);
    eq('⑨ 未直接退出', h.calls.quit, 0);
    eq('⑨ 未隐藏窗口', h.win.hideCalls, 0);
    eq('⑨ 记忆仍是 stop（不写回 ask）', h.store.closeAction, 'stop');
    const buttons = ((h.seen[0] && h.seen[0].opts && h.seen[0].opts.buttons) || []);
    eq('⑨ 弹出的是外部实例文案', buttons[1], '关闭并停止机器人（当前实例非本程序启动）');
  }

  // ── ⑩ 记忆 hide：不弹窗直接隐藏（不得误伤） ───────────────────────────
  {
    const h = createHarness({
      closeAction: 'hide',
      response: 1,
      status: { running: true, startedByUs: false },
    });
    fireClose(h.win);
    await flush(50);
    eq('⑩ 记忆 hide 不弹窗', h.calls.dialog, 0);
    eq('⑩ 记忆 hide 直接隐藏窗口', h.win.hideCalls, 1);
    eq('⑩ 记忆 hide 不停止机器人', h.calls.stop, 0);
    eq('⑩ 记忆 hide 不退出', h.calls.quit, 0);
  }

  // ── 汇总 ─────────────────────────────────────────────────────────────
  let pass = 0;
  let fail = 0;
  for (const r of results) {
    if (r.ok) {
      pass += 1;
      console.log('  ok   ' + r.name);
    } else {
      fail += 1;
      console.log('  FAIL ' + r.name + (r.extra || ''));
    }
  }
  console.log('');
  console.log('PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('自检脚本崩溃：', err && err.stack ? err.stack : err);
  console.log('PASS 0 / FAIL 1');
  process.exit(1);
});
