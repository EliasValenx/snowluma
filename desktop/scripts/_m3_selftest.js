'use strict';

/**
 * M3 probe.js 自检（临时脚本，可留在 scripts 下）。
 * 运行：node scripts/_m3_selftest.js
 * 纯 Node，不 require electron。结束不调用 process.exit，用于暴露句柄泄漏。
 */

const assert = require('node:assert');
const { createProbe } = require('../src/lib/probe.js');

const HOST = '127.0.0.1';
const PORT = 5099;
const BASE_URL = 'http://127.0.0.1:5099';

let pass = 0;
let fail = 0;
let skip = 0;

/** 机器人没在运行时，依赖真实 5099 的用例记 SKIP，而不是 FAIL */
let LIVE = false;

function skipped(name, why) {
  skip += 1;
  console.log('SKIP  ' + name + '  ->  ' + why);
}

function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('PASS  ' + name);
  } catch (err) {
    fail += 1;
    console.log('FAIL  ' + name + '  ->  ' + (err && err.message ? err.message : String(err)));
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('PASS  ' + name);
  } catch (err) {
    fail += 1;
    console.log('FAIL  ' + name + '  ->  ' + (err && err.message ? err.message : String(err)));
  }
}

/* ------------------------------------------------------------------ */
/* 假 fetch / 假 execFile                                              */
/* ------------------------------------------------------------------ */

function makeFetch(body, status, calls) {
  return async (url, init) => {
    if (calls) calls.push({ url: url, init: init });
    return {
      ok: status >= 200 && status < 300,
      status: status,
      text: async () => body,
    };
  };
}

function makeFetchThrow(message) {
  return async () => {
    throw new Error(message);
  };
}

// 永远不返回，只在 abort 时 reject —— 用来验证 verifyServer 的超时保护真的生效
function makeFetchHang() {
  return (url, init) => {
    return new Promise((resolve, reject) => {
      const signal = init && init.signal;
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }
    });
  };
}

function makeExecFile(stdout, failWith) {
  const calls = [];
  const fn = (file, args, options, cb) => {
    calls.push({ file: file, args: args });
    setImmediate(() => cb(failWith || null, stdout || '', ''));
  };
  fn.calls = calls;
  return fn;
}

// 造一份 netstat 文本：含 5099 的正确行，也含 50990 / 15999 / 192.168.x:5099 干扰行
const NETSTAT_SAMPLE = [
  '',
  '活动连接',
  '',
  '  协议  本地地址          外部地址        状态           PID',
  '  TCP    127.0.0.1:50990        0.0.0.0:0              LISTENING       1111',
  '  TCP    127.0.0.1:15999        0.0.0.0:0              LISTENING       2222',
  '  TCP    192.168.1.5:5099       0.0.0.0:0              LISTENING       3333',
  '  TCP    127.0.0.1:5099         0.0.0.0:0              LISTENING       28200',
  '  TCP    [::1]:5099             [::]:0                 LISTENING       28200',
  '  TCP    0.0.0.0:5099           0.0.0.0:0              LISTENING       4444',
  '  TCP    127.0.0.1:5099         127.0.0.1:27325        ESTABLISHED     28200',
  '',
].join('\r\n');

/* ------------------------------------------------------------------ */
/* ① verifyServer 的四种 mock 场景                                     */
/* ------------------------------------------------------------------ */

async function testVerifyServerMocks() {
  const calls = [];
  const probeOk = createProbe({ fetchImpl: makeFetch('<html>SnowLuma v2.4.2</html>', 200, calls), execFile: makeExecFile('') });
  const r1 = await probeOk.verifyServer(BASE_URL);
  check('verifyServer: 200 且含 SnowLuma -> ok', () => {
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.reason, undefined);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, BASE_URL + '/');
    assert.strictEqual(calls[0].init.cache, 'no-store');
    assert.ok(calls[0].init.signal, '必须带 AbortSignal');
  });

  const probeOther = createProbe({ fetchImpl: makeFetch('<title>Welcome to nginx!</title>', 200), execFile: makeExecFile('') });
  const r2 = await probeOther.verifyServer(BASE_URL);
  check('verifyServer: 200 但不含 SnowLuma -> 占用提示', () => {
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.reason, '端口被其它程序占用（响应不是 SnowLuma）');
  });

  const probe500 = createProbe({ fetchImpl: makeFetch('internal error', 500), execFile: makeExecFile('') });
  const r3 = await probe500.verifyServer(BASE_URL);
  check('verifyServer: 500 -> ok:false', () => {
    assert.strictEqual(r3.ok, false);
    assert.ok(typeof r3.reason === 'string' && r3.reason.length > 0);
  });

  const probeErr = createProbe({ fetchImpl: makeFetchThrow('connect ECONNREFUSED 127.0.0.1:5099'), execFile: makeExecFile('') });
  const r4 = await probeErr.verifyServer(BASE_URL);
  check('verifyServer: fetch 抛异常 -> 带出错误信息', () => {
    assert.strictEqual(r4.ok, false);
    assert.ok(r4.reason.indexOf('ECONNREFUSED') >= 0, 'reason 应含原始错误：' + r4.reason);
  });

  const probeHang = createProbe({ fetchImpl: makeFetchHang(), execFile: makeExecFile('') });
  const t0 = Date.now();
  const r5 = await probeHang.verifyServer(BASE_URL, { timeoutMs: 150 });
  const cost = Date.now() - t0;
  check('verifyServer: fetch 挂住 -> 150ms 内被 AbortController 打断', () => {
    assert.strictEqual(r5.ok, false);
    assert.ok(cost < 1200, '耗时过长：' + cost + 'ms');
    assert.ok(/超时/.test(r5.reason), 'reason 应提示超时：' + r5.reason);
  });

  // 未注入 fetchImpl 也不能抛
  const probeNoFetch = createProbe({ execFile: makeExecFile('') });
  const r6 = await probeNoFetch.verifyServer(BASE_URL);
  check('verifyServer: 未注入 fetchImpl -> ok:false 不抛', () => {
    assert.strictEqual(r6.ok, false);
  });
}

/* ------------------------------------------------------------------ */
/* ② findListenerPid 的 mock 场景                                      */
/* ------------------------------------------------------------------ */

async function testFindListenerPidMocks() {
  const execOk = makeExecFile(NETSTAT_SAMPLE);
  const probe = createProbe({ fetchImpl: makeFetch('', 200), execFile: execOk });
  const pid = await probe.findListenerPid(PORT);
  check('findListenerPid: netstat 正常输出解析出 28200（忽略干扰行）', () => {
    assert.strictEqual(pid, 28200);
    assert.strictEqual(typeof pid, 'number');
    assert.strictEqual(execOk.calls.length, 1);
    assert.strictEqual(execOk.calls[0].file, 'netstat.exe');
    assert.deepStrictEqual(execOk.calls[0].args, ['-ano', '-p', 'TCP']);
  });

  const probeEmpty = createProbe({ fetchImpl: makeFetch('', 200), execFile: makeExecFile('') });
  const pid2 = await probeEmpty.findListenerPid(PORT);
  check('findListenerPid: 空输出 -> null', () => {
    assert.strictEqual(pid2, null);
  });

  const probeNoise = createProbe({ fetchImpl: makeFetch('', 200), execFile: makeExecFile(NETSTAT_SAMPLE) });
  const pid3 = await probeNoise.findListenerPid(1234);
  check('findListenerPid: 端口不在 netstat 中 -> null', () => {
    assert.strictEqual(pid3, null);
  });

  const probeErr = createProbe({ fetchImpl: makeFetch('', 200), execFile: makeExecFile('', new Error('netstat.exe 不存在')) });
  const pid4 = await probeErr.findListenerPid(PORT);
  check('findListenerPid: execFile 报错 -> null 不抛', () => {
    assert.strictEqual(pid4, null);
  });

  const probeBadPort = createProbe({ fetchImpl: makeFetch('', 200), execFile: makeExecFile(NETSTAT_SAMPLE) });
  const pid5 = await probeBadPort.findListenerPid('abc');
  check('findListenerPid: 非法端口 -> null', () => {
    assert.strictEqual(pid5, null);
  });
}

/* ------------------------------------------------------------------ */
/* ②b parseNetstat 等价用例（FIX-1：任意绑定都要拿到 PID）             */
/* ------------------------------------------------------------------ */

// 单行 netstat 文本工厂：addr 可为 127.0.0.1 / 0.0.0.0 / [::] / 192.168.1.10
function netstatLine(addr, port, state, pid) {
  return '  TCP    ' + addr + ':' + port + '        0.0.0.0:0              ' + state + '       ' + pid;
}

function netstatDoc(lines) {
  return ['', '活动连接', '', '  协议  本地地址          外部地址        状态           PID']
    .concat(lines)
    .concat([''])
    .join('\r\n');
}

async function testParseNetstatCases() {
  // ① 标准回环
  const p1 = createProbe({
    fetchImpl: makeFetch('', 200),
    execFile: makeExecFile(netstatDoc([netstatLine('127.0.0.1', 5099, 'LISTENING', 28200)])),
  });
  const pid1 = await p1.findListenerPid(PORT);
  check('parseNetstat ①: 127.0.0.1:5099 LISTENING -> 28200', () => {
    assert.strictEqual(pid1, 28200);
    assert.strictEqual(typeof pid1, 'number');
  });

  // ② 0.0.0.0 与 127.0.0.1 并存 -> 取 127.0.0.1 那条
  const p2 = createProbe({
    fetchImpl: makeFetch('', 200),
    execFile: makeExecFile(
      netstatDoc([
        netstatLine('0.0.0.0', 5099, 'LISTENING', 4444),
        netstatLine('127.0.0.1', 5099, 'LISTENING', 28200),
      ])
    ),
  });
  const pid2 = await p2.findListenerPid(PORT);
  check('parseNetstat ②: 0.0.0.0 + 127.0.0.1 并存 -> 127.0.0.1 的 28200', () => {
    assert.strictEqual(pid2, 28200);
  });

  // ③ 具体网卡 IP 单条（本次修复核心）
  const p3 = createProbe({
    fetchImpl: makeFetch('', 200),
    execFile: makeExecFile(netstatDoc([netstatLine('192.168.1.10', 5099, 'LISTENING', 31337)])),
  });
  const pid3 = await p3.findListenerPid(PORT);
  check('parseNetstat ③: 192.168.1.10:5099 单条 -> 31337（FIX-1 核心）', () => {
    assert.strictEqual(pid3, 31337);
  });

  // ④ 仅 IPv6 通配
  const p4 = createProbe({
    fetchImpl: makeFetch('', 200),
    execFile: makeExecFile(netstatDoc([netstatLine('[::]', 5099, 'LISTENING', 5555)])),
  });
  const pid4 = await p4.findListenerPid(PORT);
  check('parseNetstat ④: [::]:5099 单条 -> 5555', () => {
    assert.strictEqual(pid4, 5555);
  });

  // ⑤ 只有 TIME_WAIT 占用该端口 -> null（不得放宽状态）
  const p5 = createProbe({
    fetchImpl: makeFetch('', 200),
    execFile: makeExecFile(
      netstatDoc([netstatLine('127.0.0.1', 5099, 'TIME_WAIT', 0)])
    ),
  });
  const pid5 = await p5.findListenerPid(PORT);
  check('parseNetstat ⑤: 仅 TIME_WAIT -> null', () => {
    assert.strictEqual(pid5, null);
  });

  // ⑥ 50990 不得误匹配 5099
  const p6 = createProbe({
    fetchImpl: makeFetch('', 200),
    execFile: makeExecFile(netstatDoc([netstatLine('127.0.0.1', 50990, 'LISTENING', 1111)])),
  });
  const pid6 = await p6.findListenerPid(PORT);
  check('parseNetstat ⑥: 50990 不误匹配 5099 -> null', () => {
    assert.strictEqual(pid6, null);
  });

  // ⑦ 缺状态列的行不采信（FIX-2 兜底只记 debug）
  const p7 = createProbe({
    fetchImpl: makeFetch('', 200),
    execFile: makeExecFile(
      netstatDoc(['  TCP    127.0.0.1:5099        0.0.0.0:0              9999'])
    ),
  });
  const pid7 = await p7.findListenerPid(PORT);
  check('parseNetstat ⑦: 状态列缺失 -> null（仅 debug，不采信）', () => {
    assert.strictEqual(pid7, null);
  });
}

/* ------------------------------------------------------------------ */
/* ③ 真实 127.0.0.1:5099                                               */
/* ------------------------------------------------------------------ */

async function testReal() {
  const { execFile } = require('node:child_process');
  const real = createProbe({ fetchImpl: globalThis.fetch, execFile: execFile });

  if (!LIVE) {
    skipped('真实 probePort(127.0.0.1, 5099) -> true', 'SnowLuma 未运行（5099 未监听）');
    skipped('真实 verifyServer(http://127.0.0.1:5099) -> ok', 'SnowLuma 未运行');
    skipped('真实 findListenerPid(5099) -> 数字', 'SnowLuma 未运行');
  } else {
    await checkAsync('真实 probePort(127.0.0.1, 5099) -> true', async () => {
      const ok = await real.probePort(HOST, PORT, 800);
      assert.strictEqual(ok, true);
    });

    await checkAsync('真实 verifyServer(http://127.0.0.1:5099) -> ok', async () => {
      const r = await real.verifyServer(BASE_URL);
      assert.strictEqual(r.ok, true);
    });

    await checkAsync('真实 findListenerPid(5099) -> 数字', async () => {
      const pid = await real.findListenerPid(PORT);
      assert.strictEqual(typeof pid, 'number', '期望 number，实际：' + pid);
      assert.ok(pid > 0, 'PID 应为正数：' + pid);
      console.log('      当前 listenerPid = ' + pid + '（不写死）');
    });
  }

  await checkAsync('真实 probePort(127.0.0.1, 1) 未监听 -> false', async () => {
    const ok = await real.probePort(HOST, 1, 500);
    assert.strictEqual(ok, false);
  });
}

/* ------------------------------------------------------------------ */
/* ④ waitForReady                                                      */
/* ------------------------------------------------------------------ */

async function testWaitForReady() {
  const { execFile } = require('node:child_process');
  const real = createProbe({ fetchImpl: globalThis.fetch, execFile: execFile });
  const ticks = [];

  if (!LIVE) {
    skipped('waitForReady(真实, timeout 5s) -> ok', 'SnowLuma 未运行');
    skipped('waitForReady: onTick 抛错不影响探测', 'SnowLuma 未运行');
    skipped('waitForReady(mock 全链路) -> { ok:true, listenerPid:28200 }', 'probePort 需真实端口在线');
  } else {
    await checkAsync('waitForReady(真实, timeout 5s) -> ok', async () => {
      const r = await real.waitForReady({
        baseUrl: BASE_URL,
        host: HOST,
        port: PORT,
        timeoutMs: 5000,
        onTick: (info) => ticks.push(info.elapsed),
      });
      assert.strictEqual(r.ok, true, 'reason: ' + r.reason);
      assert.strictEqual(typeof r.listenerPid, 'number');
      assert.ok(ticks.length >= 1, 'onTick 应至少被调用一次');
    });

    const real2 = createProbe({ fetchImpl: globalThis.fetch, execFile: execFile });
    await checkAsync('waitForReady: onTick 抛错不影响探测', async () => {
      let n = 0;
      const r = await real2.waitForReady({
        baseUrl: BASE_URL,
        host: HOST,
        port: PORT,
        timeoutMs: 5000,
        onTick: () => {
          n += 1;
          throw new Error('tick boom');
        },
      });
      assert.strictEqual(r.ok, true, 'reason: ' + r.reason);
      assert.ok(n >= 1);
    });

    // mock 全链路：probePort 仍需真实端口在线（probePort 不走注入），故与 LIVE 同条件
    const mocked = createProbe({ fetchImpl: makeFetch('SnowLuma', 200), execFile: makeExecFile(NETSTAT_SAMPLE) });
    await checkAsync('waitForReady(mock 全链路) -> { ok:true, listenerPid:28200 }', async () => {
      const r = await mocked.waitForReady({ baseUrl: BASE_URL, host: HOST, port: PORT, timeoutMs: 1000 });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.listenerPid, 28200);
    });
  }

  // 端口不通的失败路径：短超时，必须按时返回 { ok:false, reason }
  const dead = createProbe({ fetchImpl: globalThis.fetch, execFile: execFile });
  await checkAsync('waitForReady(未监听端口, 800ms) -> ok:false 且按时返回', async () => {
    const t = Date.now();
    const r = await dead.waitForReady({ baseUrl: 'http://127.0.0.1:1', host: HOST, port: 1, timeoutMs: 800 });
    const cost = Date.now() - t;
    assert.strictEqual(r.ok, false);
    assert.ok(typeof r.reason === 'string' && r.reason.length > 0);
    assert.ok(cost >= 700 && cost < 3000, '耗时应在超时窗口附近：' + cost + 'ms');
  });
}

/* ------------------------------------------------------------------ */

async function main() {
  // 9s 看门狗：若有句柄泄漏导致进程挂着，这里会兜底打印失败（unref 不影响自然退出判断）
  const watchdog = setTimeout(() => {
    console.log('FAIL  进程未能自然退出（疑似句柄泄漏）');
    process.exitCode = 1;
  }, 9000);
  if (typeof watchdog.unref === 'function') watchdog.unref();

  const { execFile: probeExec } = require('node:child_process');
  const detector = createProbe({ fetchImpl: globalThis.fetch, execFile: probeExec });
  LIVE = await detector.probePort(HOST, PORT, 800);
  console.log('环境：SnowLuma ' + (LIVE ? '在线（跑全量用例）' : '未运行（跳过依赖真实端口的用例）'));
  console.log('');

  await testVerifyServerMocks();
  await testFindListenerPidMocks();
  await testParseNetstatCases();
  await testReal();
  await testWaitForReady();

  clearTimeout(watchdog);
  console.log('');
  console.log('PASS ' + pass + ' / FAIL ' + fail + ' / SKIP ' + skip);
  if (fail > 0) process.exitCode = 1;
}

main().catch((err) => {
  fail += 1;
  console.log('FAIL  未捕获异常 -> ' + (err && err.stack ? err.stack : String(err)));
  console.log('');
  console.log('PASS ' + pass + ' / FAIL ' + fail);
  process.exitCode = 1;
});
