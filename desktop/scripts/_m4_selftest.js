'use strict';

/**
 * M4 自检：全部使用 mock —— 不打网络、不 spawn 真进程、不执行 taskkill。
 *
 * 运行：node scripts/_m4_selftest.js
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createServerManager } = require('../src/lib/server.js');

const APP_ROOT = path.join(os.tmpdir(), 'snowluma-m4-approot');
const CFG = { port: 5099, host: '127.0.0.1', tls: false, baseUrl: 'http://127.0.0.1:5099' };
const FAST_TIMING = { probeMs: 20, pollMs: 10, readyTimeoutMs: 500, stopTimeoutMs: 150 };
const PORT_BUSY_MSG = '端口 5099 已被其它程序占用，请修改 config/runtime.json 的 webuiPort 或关闭占用程序';

let pass = 0;
let fail = 0;
const failedNames = [];

function ok(cond, message) {
  if (!cond) throw new Error(message || '断言失败');
}

function makeLogger() {
  const lines = [];
  return {
    lines: lines,
    info: function info(msg) { lines.push('INFO ' + msg); },
    warn: function warn(msg) { lines.push('WARN ' + msg); },
    error: function error(msg) { lines.push('ERROR ' + msg); },
  };
}

function makeProbe(spec) {
  const s = spec || {};
  const calls = { probePort: 0, verifyServer: 0, findListenerPid: 0, waitForReady: 0 };
  return {
    calls: calls,
    probePort: async function probePort() {
      calls.probePort += 1;
      return s.portOpen === true;
    },
    verifyServer: async function verifyServer() {
      calls.verifyServer += 1;
      return s.verify || { ok: true };
    },
    findListenerPid: async function findListenerPid() {
      calls.findListenerPid += 1;
      return s.listenerPid === undefined ? 4242 : s.listenerPid;
    },
    waitForReady: async function waitForReady() {
      calls.waitForReady += 1;
      return s.ready || { ok: true, listenerPid: 5150 };
    },
  };
}

function makeSpawnRecorder(spawnPid) {
  const rec = {
    calls: [],
    unrefCalled: 0,
  };
  rec.impl = function spawnMock(file, args, opts) {
    rec.calls.push({ file: file, args: args, opts: opts });
    return {
      pid: spawnPid === undefined ? 999999 : spawnPid,
      unref: function unref() { rec.unrefCalled += 1; },
      on: function on() { return this; },
    };
  };
  return rec;
}

function makeExecRecorder(parentMap) {
  const rec = { calls: [] };
  rec.impl = function execFileMock(file, args, opts, cb) {
    rec.calls.push({ file: file, args: args, opts: opts });
    if (typeof cb !== 'function') return;
    // powershell 查询父进程：按 parentMap（pid -> ppid）返回，未命中返回 1（表示根进程）
    if (String(file).toLowerCase().indexOf('powershell') >= 0) {
      const m = /ProcessId=(\d+)/.exec(String(args && args.join(' ')));
      const pid = m ? Number(m[1]) : 0;
      const ppid = parentMap && parentMap[pid] != null ? parentMap[pid] : 1;
      cb(null, String(ppid), '');
      return;
    }
    cb(null, '', '');
  };
  return rec;
}

function makeSettings() {
  return {
    path: path.join(os.tmpdir(), 'snowluma-m4-userdata', 'config.json'),
    get: function get() { return undefined; },
    set: function set() { return undefined; },
  };
}

function newManager(opts) {
  return createServerManager({
    appRoot: APP_ROOT,
    cfg: CFG,
    probe: opts.probe,
    settings: makeSettings(),
    logger: opts.logger || makeLogger(),
    spawnImpl: opts.spawnImpl(),
    managedPath: opts.managedPath,
    execFileImpl: opts.execFileImpl(),
    timing: FAST_TIMING,
  });
}

function readManaged(managedPath) {
  return JSON.parse(fs.readFileSync(managedPath, 'utf8'));
}

async function test(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (err) {
    fail += 1;
    failedNames.push(name);
    console.log('FAIL ' + name);
    console.log('     ' + (err && err.message ? err.message : String(err)));
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'snowluma-m4-'));
  const managedPath = path.join(tmpRoot, 'managed.json');

  function cleanupManaged() {
    fs.rmSync(managedPath, { force: true });
  }

  // 让 env 清洗断言有意义：先在本进程塞入应被剔除的变量
  process.env.ELECTRON_RUN_AS_NODE = '1';
  process.env.NODE_OPTIONS = '--max-old-space-size=64';
  process.env.ELECTRON_NO_ATTACH_CONSOLE = '1';

  // ① 端口通 + 指纹通过 → attached，且 spawn 未被调用
  await test('① 端口通+指纹通过 -> attached 且不 spawn', async function run() {
    cleanupManaged();
    const probe = makeProbe({ portOpen: true, verify: { ok: true }, listenerPid: 4242 });
    const spawn = makeSpawnRecorder();
    const mgr = newManager({ probe: probe, spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return makeExecRecorder().impl; }, managedPath: managedPath });

    const res = await mgr.ensureStarted({ onProgress: function onProgress() {} });

    assert.deepStrictEqual(res, { attached: true, listenerPid: 4242, managed: false, owner: 'external' });
    assert.strictEqual(spawn.calls.length, 0, 'attached 分支绝不允许调用 spawn');
    assert.strictEqual(fs.existsSync(managedPath), false, 'attached 分支不应写 managed.json');
    const st = mgr.status();
    assert.strictEqual(st.running, true);
    assert.strictEqual(st.mode, 'attached');
    assert.strictEqual(st.startedByUs, false);
    assert.strictEqual(st.listenerPid, 4242);
  });

  // ② 端口通 + 指纹不通过 → 抛中文错误，且 spawn 未被调用（最关键的安全断言）
  await test('② 端口通+指纹不通过 -> 抛错且不 spawn', async function run() {
    cleanupManaged();
    const probe = makeProbe({ portOpen: true, verify: { ok: false, reason: '端口被其它程序占用' }, listenerPid: 4242 });
    const spawn = makeSpawnRecorder();
    const mgr = newManager({ probe: probe, spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return makeExecRecorder().impl; }, managedPath: managedPath });

    await assert.rejects(
      function call() { return mgr.ensureStarted({}); },
      function match(err) {
        assert.strictEqual(err.message, PORT_BUSY_MSG, '错误文案必须与契约一致，实际：' + err.message);
        return true;
      }
    );
    assert.strictEqual(spawn.calls.length, 0, '指纹不符时绝不允许 spawn');
    assert.strictEqual(probe.calls.waitForReady, 0, '指纹不符时不应进入等待就绪');
    assert.strictEqual(fs.existsSync(managedPath), false);
  });

  // ③ 端口不通 → spawn → waitForReady 成功 → 写 managed.json → 返回 listenerPid
  //    注：真实世界 child.pid 就是监听者；这里 ready 不带 listenerPid，强制走 findListenerPid 回填（5150）。
  await test('③ 端口不通 -> spawn + ready -> 写 managed.json', async function run() {
    cleanupManaged();
    const probe = makeProbe({ portOpen: false, ready: { ok: true }, listenerPid: 5150 });
    const spawn = makeSpawnRecorder(5150);
    const exec = makeExecRecorder();
    const mgr = newManager({ probe: probe, spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return exec.impl; }, managedPath: managedPath });

    const res = await mgr.ensureStarted({ onProgress: function onProgress() {} });

    assert.deepStrictEqual(res, { attached: false, listenerPid: 5150, managed: true, owner: 'self' });
    assert.strictEqual(spawn.calls.length, 1, '应恰好 spawn 一次');

    const call = spawn.calls[0];
    assert.strictEqual(call.file, path.join(APP_ROOT, 'node.exe'), '必须 spawn appRoot 下的 node.exe');
    assert.deepStrictEqual(call.args, ['index.mjs']);
    assert.strictEqual(call.opts.cwd, APP_ROOT);
    assert.strictEqual(call.opts.detached, true);
    assert.strictEqual(call.opts.windowsHide, true);
    assert.strictEqual(call.opts.shell, false, 'shell 必须为 false');
    assert.strictEqual(call.opts.stdio, 'ignore');
    assert.strictEqual(spawn.unrefCalled, 1, '必须调用 child.unref()');

    assert.strictEqual('ELECTRON_RUN_AS_NODE' in call.opts.env, false, 'env 必须剔除 ELECTRON_RUN_AS_NODE');
    assert.strictEqual('NODE_OPTIONS' in call.opts.env, false, 'env 必须剔除 NODE_OPTIONS');
    assert.strictEqual('ELECTRON_NO_ATTACH_CONSOLE' in call.opts.env, false, 'env 必须剔除 ELECTRON_NO_ATTACH_CONSOLE');
    assert.notStrictEqual(call.opts.env, process.env, 'env 必须是拷贝，不能直接改 process.env');
    assert.strictEqual(process.env.NODE_OPTIONS, '--max-old-space-size=64', '不得篡改宿主 process.env');

    ok(fs.existsSync(managedPath), '必须写入 managed.json');
    const managed = readManaged(managedPath);
    assert.strictEqual(managed.listenerPid, 5150, 'managed.json 的 listenerPid 必须来自探测结果');
    assert.strictEqual(managed.appRoot, APP_ROOT);
    assert.strictEqual(managed.spawnPid, 5150, 'managed.json 必须记录 spawn 出来的子进程 PID 便于排查');
    ok(typeof managed.startedAt === 'string' && managed.startedAt.length > 0, 'startedAt 必须存在');

    const st = mgr.status();
    assert.strictEqual(st.mode, 'managed');
    assert.strictEqual(st.startedByUs, true);
    assert.strictEqual(st.listenerPid, 5150);
  });

  // ④ managed.json 的 pid 与当前 listenerPid 相同 → status().startedByUs === true
  await test('④ managed pid == listener pid -> startedByUs=true', async function run() {
    fs.writeFileSync(managedPath, JSON.stringify({ listenerPid: 4242, startedAt: '2026-01-01T00:00:00.000Z', appRoot: APP_ROOT }), 'utf8');
    const probe = makeProbe({ portOpen: true, verify: { ok: true }, listenerPid: 4242 });
    const mgr = newManager({ probe: probe, spawnImpl: function () { return makeSpawnRecorder().impl; }, execFileImpl: function () { return makeExecRecorder().impl; }, managedPath: managedPath });

    assert.strictEqual(mgr.load().listenerPid, 4242, 'load() 必须读出 managed.json');
    const res = await mgr.ensureStarted({});
    assert.strictEqual(res.attached, true);

    const st = mgr.status();
    assert.deepStrictEqual(st, { running: true, startedByUs: true, listenerPid: 4242, mode: 'managed' });
  });

  // ⑤ restart 在 stop 失败（端口仍在）时抛错且不 spawn
  await test('⑤ stop 失败 -> restart 抛错且不 spawn', async function run() {
    cleanupManaged();
    // 端口始终在监听（模拟 taskkill 无效 / 旧进程不退）
    const probe = makeProbe({ portOpen: true, verify: { ok: true }, listenerPid: 4242 });
    const spawn = makeSpawnRecorder();
    const exec = makeExecRecorder();
    const mgr = newManager({ probe: probe, spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return exec.impl; }, managedPath: managedPath });

    const stopped = await mgr.stop();
    assert.strictEqual(stopped, false, '端口未释放时 stop() 必须返回 false');
    assert.strictEqual(exec.calls.length, 1, '必须调用 taskkill 一次');
    assert.strictEqual(exec.calls[0].file, 'taskkill.exe');
    assert.deepStrictEqual(exec.calls[0].args, ['/PID', '4242', '/T', '/F'], '只允许 taskkill /PID <listenerPid> /T /F');

    await assert.rejects(
      function call() { return mgr.restart({}); },
      function match(err) {
        assert.strictEqual(err.message, '旧进程未退出，已取消重启');
        return true;
      }
    );
    assert.strictEqual(spawn.calls.length, 0, 'restart 失败路径绝不允许 spawn');
  });

  // ⑥ 端口仍在监听、但 findListenerPid 返回 null -> stop() 必须返回 false 且不 taskkill
  await test('⑥ 无法解析监听 PID -> stop()=false 且不 taskkill', async function run() {
    cleanupManaged();
    const logger = makeLogger();
    const probe = makeProbe({ portOpen: true, verify: { ok: true }, listenerPid: null });
    const spawn = makeSpawnRecorder();
    const exec = makeExecRecorder();
    const mgr = newManager({ probe: probe, logger: logger, spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return exec.impl; }, managedPath: managedPath });

    const stopped = await mgr.stop();

    assert.strictEqual(stopped, false, '端口未释放时 stop() 必须返回 false，不能谎报成功');
    assert.strictEqual(exec.calls.length, 0, '拿不到监听 PID 时绝不允许 taskkill');
    ok(
      logger.lines.some(function has(l) { return l.indexOf('ERROR') === 0 && l.indexOf('停止失败') >= 0; }),
      '必须用 logger.error 报出停止失败，实际日志：' + logger.lines.join(' / ')
    );
  });

  // ⑦ 端口仍在监听、findListenerPid 为 null，但 managed.json 里有历史 pid -> 仍然 false 且不 taskkill
  await test('⑦ 不回退杀 managed.json 里的历史 PID', async function run() {
    fs.writeFileSync(
      managedPath,
      JSON.stringify({ listenerPid: 4242, startedAt: '2026-01-01T00:00:00.000Z', appRoot: APP_ROOT }),
      'utf8'
    );
    const logger = makeLogger();
    const probe = makeProbe({ portOpen: true, verify: { ok: true }, listenerPid: null });
    const spawn = makeSpawnRecorder();
    const exec = makeExecRecorder();
    const mgr = newManager({ probe: probe, logger: logger, spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return exec.impl; }, managedPath: managedPath });

    assert.strictEqual(mgr.load().listenerPid, 4242, '前置条件：load() 应读到历史记录');

    const stopped = await mgr.stop();

    assert.strictEqual(stopped, false, '实时解析不到 PID 时必须返回 false');
    assert.strictEqual(exec.calls.length, 0, '不得用 managed.json 的历史 PID 执行 taskkill（PID 可能已被复用）');
    ok(fs.existsSync(managedPath), '停止失败时必须保留 managed.json 痕迹，不得清理');
    assert.strictEqual(readManaged(managedPath).listenerPid, 4242);
  });

  // ⑧ child.pid=111 但真实监听者是 222，且无亲缘关系 -> 不得写 managed.json，标记为外部实例
  await test('⑧ 监听者与我方子进程无亲缘关系 -> 不认领（不写 managed.json）', async function run() {
    cleanupManaged();
    const logger = makeLogger();
    const probe = makeProbe({ portOpen: false, ready: { ok: true, listenerPid: 222 }, listenerPid: 222 });
    const spawn = makeSpawnRecorder(111);
    // 222 的父进程是 1（与 111 无关）
    const exec = makeExecRecorder({ 222: 1 });
    const mgr = newManager({ probe: probe, logger: logger, spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return exec.impl; }, managedPath: managedPath });

    const res = await mgr.ensureStarted({});

    assert.strictEqual(spawn.calls.length, 1);
    assert.deepStrictEqual(res, { attached: false, listenerPid: 222, managed: false, owner: 'external' });
    assert.strictEqual(fs.existsSync(managedPath), false, 'TOCTOU 场景绝不允许写 managed.json');
    ok(
      logger.lines.some(function has(l) { return l.indexOf('WARN') === 0 && l.indexOf('无亲缘关系') >= 0; }),
      '必须告警说明监听者与本程序子进程无亲缘关系，实际日志：' + logger.lines.join(' / ')
    );
  });

  // ⑩ SnowLuma 启动后会再 fork 一层：监听者是子进程的派生进程 -> 必须认领
  await test('⑩ 监听者是我方子进程的派生进程 -> 认领（写 managed.json）', async function run() {
    cleanupManaged();
    const logger = makeLogger();
    const probe = makeProbe({ portOpen: false, ready: { ok: true, listenerPid: 333 }, listenerPid: 333 });
    const spawn = makeSpawnRecorder(111);
    // 333 的父进程是 111（我方 spawn 的子进程）
    const exec = makeExecRecorder({ 333: 111 });
    const mgr = newManager({ probe: probe, logger: logger, spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return exec.impl; }, managedPath: managedPath });

    const res = await mgr.ensureStarted({});

    assert.strictEqual(spawn.calls.length, 1);
    assert.strictEqual(res.managed, true, '派生进程应被认领');
    assert.strictEqual(res.owner, 'self');
    assert.strictEqual(fs.existsSync(managedPath), true, '认领后必须写入 managed.json');
    const saved = JSON.parse(fs.readFileSync(managedPath, 'utf8'));
    assert.strictEqual(saved.listenerPid, 333);
    assert.strictEqual(saved.spawnPid, 111);
    ok(
      logger.lines.some(function has(l) { return l.indexOf('派生进程') >= 0; }),
      '必须记录「按本程序启动处理」，实际日志：' + logger.lines.join(' / ')
    );
  });

  // ⑨ restart 并发两次 -> 互斥后只 spawn 一次，后一次看到端口已被占住而放弃
  await test('⑨ restart 并发两次 -> 只 spawn 一次', async function run() {
    cleanupManaged();
    const live = { portOpen: false, pid: null };
    const probe = {
      calls: { probePort: 0, verifyServer: 0, findListenerPid: 0, waitForReady: 0 },
      probePort: async function probePort() {
        probe.calls.probePort += 1;
        return live.portOpen;
      },
      verifyServer: async function verifyServer() {
        probe.calls.verifyServer += 1;
        return { ok: true };
      },
      findListenerPid: async function findListenerPid() {
        probe.calls.findListenerPid += 1;
        return live.pid;
      },
      waitForReady: async function waitForReady() {
        probe.calls.waitForReady += 1;
        await new Promise(function wait(resolve) { setTimeout(resolve, 25); });
        live.portOpen = true;
        live.pid = 4321;
        return { ok: true, listenerPid: 4321 };
      },
    };
    const spawn = makeSpawnRecorder(4321);
    const exec = makeExecRecorder(); // taskkill 永远"无效"：端口保持监听
    const mgr = newManager({ probe: probe, logger: makeLogger(), spawnImpl: function () { return spawn.impl; }, execFileImpl: function () { return exec.impl; }, managedPath: managedPath });

    const settled = await Promise.allSettled([mgr.restart({}), mgr.restart({})]);

    assert.strictEqual(spawn.calls.length, 1, '并发 restart 必须串行，实际 spawn ' + spawn.calls.length + ' 次');
    assert.strictEqual(settled[0].status, 'fulfilled', '第一次 restart 应成功');
    assert.strictEqual(settled[1].status, 'rejected', '第二次 restart 应因端口未释放而失败');
    assert.strictEqual(settled[1].reason.message, '旧进程未退出，已取消重启');
  });

  fs.rmSync(tmpRoot, { recursive: true, force: true });

  console.log('');
  console.log('PASS ' + pass + ' / FAIL ' + fail);
  if (fail > 0) {
    console.log('失败项：' + failedNames.join('；'));
    process.exit(1);
  }
}

main().catch(function onFatal(err) {
  console.error('自检框架异常：' + (err && err.stack ? err.stack : String(err)));
  process.exit(1);
});
