'use strict';

/**
 * 端口 / 服务指纹探测。
 * 只依赖 node:* 与 ./constants.js，绝不 require('electron')。
 * 所有外部能力（fetch、execFile）由工厂函数注入，便于纯 Node 单测。
 */

const net = require('node:net');
const { TIMING } = require('./constants.js');

const VERIFY_TIMEOUT_MS = 3000;
const OCCUPIED_REASON = '端口被其它程序占用（响应不是 SnowLuma）';

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function errMessage(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  if (err.message) return String(err.message);
  return String(err);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * netstat 行：协议 本地地址 外部地址 状态 PID。
 * 本地地址可能是 127.0.0.1:5099 / 0.0.0.0:5099 / [::]:5099 / 192.168.1.10:5099，
 * 用贪婪 \S+ 让「最后一个冒号之后的数字」成为端口。宽松匹配所有绑定，
 * 不再把回环/0.0.0.0 写死（否则用户把 webuiHost 改成网卡 IP 就永远拿不到 PID）。
 * 不锚定协议大小写与状态取值，由调用方按 state 再过滤。
 */
const NETSTAT_ROW_RE = /^\s*TCP\s+(\S+):(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/i;

/** 只用于定位「看起来是 TCP 行但格式不完整」的行（例如缺状态列），仅做 debug 记录。 */
const NETSTAT_LOOSE_RE = /^\s*TCP\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s*$/i;

/** 监听地址优先级，数字越小越优先。 */
function addrRank(addr) {
  const a = String(addr || '').toLowerCase();
  if (a === '127.0.0.1') return 0;
  if (a === '0.0.0.0') return 1;
  if (a === '[::]') return 2;
  // [::1]、具体网卡地址（如 192.168.1.10）以及其它本机绑定
  return 3;
}

/** 从 netstat 的本地地址列取端口：一律取最后一个冒号之后的部分。 */
function portOfAddrColumn(local) {
  const s = String(local || '');
  const idx = s.lastIndexOf(':');
  if (idx < 0) return NaN;
  return Number(s.slice(idx + 1));
}

/**
 * 解析 `netstat -ano -p TCP` 的文本，返回监听目标端口的 PID。
 * 严格：只采信 state === LISTENING 的行（TIME_WAIT / ESTABLISHED 一律不算）。
 * @param {string} text netstat 输出
 * @param {number} port 目标端口
 * @param {(msg: string) => void} [onNote] debug 钩子，仅记录不采信
 * @returns {number|null}
 */
function parseNetstat(text, port, onNote) {
  const target = Number(port);
  if (!Number.isFinite(target) || target <= 0) return null;

  const lines = String(text || '').split(/\r?\n/);
  const hits = [];

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (!line || !/^\s*TCP\s/i.test(line)) continue;

    const m = NETSTAT_ROW_RE.exec(line);
    if (!m) {
      const loose = NETSTAT_LOOSE_RE.exec(line);
      if (loose) {
        const loosePort = portOfAddrColumn(loose[1]);
        if (loosePort === target && typeof onNote === 'function') {
          onNote('行格式不完整（疑似缺少状态列），未采信：' + line.trim());
        }
      }
      continue;
    }

    const addr = m[1];
    const linePort = Number(m[2]);
    const state = String(m[4]).toUpperCase();
    const pid = Number(m[5]);

    if (linePort !== target) continue;

    if (state !== 'LISTENING') {
      if (typeof onNote === 'function') {
        onNote('端口 ' + target + ' 命中非 LISTENING 状态 ' + state + '，未采信：' + line.trim());
      }
      continue;
    }

    if (!Number.isFinite(pid) || pid <= 0) {
      if (typeof onNote === 'function') onNote('PID 非法（' + m[5] + '），未采信：' + line.trim());
      continue;
    }

    hits.push({ addr: addr, pid: pid, rank: addrRank(addr) });
  }

  if (hits.length === 0) return null;

  // Array#sort 稳定：同优先级（如 IPv4 + IPv6 双栈同 PID）保留 netstat 原顺序。
  hits.sort((a, b) => a.rank - b.rank);
  return hits[0].pid;
}

/**
 * @param {{ fetchImpl?: Function, execFile?: Function, execFileImpl?: Function }} deps
 */
function createProbe(deps) {
  const inject = deps || {};
  const fetchImpl = inject.fetchImpl;
  // 契约里两种写法都出现过（execFile / execFileImpl），同时兼容。
  const execFileImpl = inject.execFile || inject.execFileImpl;

  /**
   * 尝试建立一次 TCP 连接。
   * @returns {Promise<boolean>} 连上 true；error / 超时 false。绝不 reject。
   */
  function probePort(host, port, timeoutMs) {
    const timeout = toPositiveInt(timeoutMs, TIMING.probeMs);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let socket = null;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (socket) {
          socket.removeListener('connect', onConnect);
          socket.removeListener('error', onError);
          socket.removeListener('timeout', onTimeout);
          socket.destroy();
        }
      };

      const finish = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(ok);
      };

      function onConnect() {
        finish(true);
      }
      function onError() {
        finish(false);
      }
      function onTimeout() {
        finish(false);
      }

      try {
        socket = net.connect({ host: host, port: port });
        socket.setTimeout(timeout);
        socket.once('connect', onConnect);
        socket.once('error', onError);
        socket.once('timeout', onTimeout);
      } catch (err) {
        finish(false);
        return;
      }

      timer = setTimeout(() => finish(false), timeout + 50);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  /**
   * 校验目标端口上跑的确实是 SnowLuma。
   * @returns {Promise<{ ok: boolean, reason?: string }>} 绝不 reject。
   */
  async function verifyServer(baseUrl, options) {
    const opts = options || {};
    const timeoutMs = toPositiveInt(opts.timeoutMs, VERIFY_TIMEOUT_MS);
    const controller = new AbortController();
    let timer = null;

    try {
      if (typeof fetchImpl !== 'function') {
        return { ok: false, reason: '未注入 fetchImpl，无法校验服务' };
      }
      timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetchImpl(baseUrl + '/', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!res || !res.ok) {
        return { ok: false, reason: OCCUPIED_REASON };
      }
      const text = await res.text();
      if (/snowluma/i.test(String(text || ''))) {
        return { ok: true };
      }
      return { ok: false, reason: OCCUPIED_REASON };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return { ok: false, reason: '校验 SnowLuma 超时（端口可能被其它程序占用）' };
      }
      return { ok: false, reason: errMessage(err) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 用 netstat 找监听该端口的进程 PID。
   * @returns {Promise<number|null>} 失败或找不到返回 null，绝不抛错。
   */
  function findListenerPid(port) {
    const target = Number(port);
    if (!Number.isFinite(target) || target <= 0) return Promise.resolve(null);
    if (typeof execFileImpl !== 'function') return Promise.resolve(null);

    return new Promise((resolve) => {
      let done = false;
      const settle = (value) => {
        if (done) return;
        done = true;
        resolve(value);
      };

      try {
        execFileImpl(
          'netstat.exe',
          ['-ano', '-p', 'TCP'],
          { windowsHide: true, timeout: 5000 },
          (err, stdout) => {
            if (err) {
              settle(null);
              return;
            }
            // 仅在显式开启调试时记录被拒绝的行，默认零副作用。
            const onNote = process.env.SNOWLUMA_PROBE_DEBUG
              ? (msg) => {
                  try {
                    console.debug('[probe] ' + msg);
                  } catch (e) {
                    /* 调试输出失败不影响解析 */
                  }
                }
              : undefined;
            settle(parseNetstat(stdout, target, onNote));
          }
        );
      } catch (err) {
        settle(null);
      }
    });
  }

  /**
   * 轮询直到端口可连并且指纹校验通过。
   * @returns {Promise<{ ok: boolean, listenerPid?: number|null, reason?: string }>}
   */
  async function waitForReady(options) {
    const opts = options || {};
    const host = opts.host;
    const port = opts.port;
    const baseUrl = opts.baseUrl;
    const timeoutMs = toPositiveInt(opts.timeoutMs, TIMING.readyTimeoutMs);
    const onTick = typeof opts.onTick === 'function' ? opts.onTick : null;
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    let lastReason = 'SnowLuma 服务未就绪';

    const tick = () => {
      if (!onTick) return;
      try {
        onTick({ elapsed: Date.now() - startedAt });
      } catch (err) {
        /* onTick 抛错不影响探测 */
      }
    };

    while (Date.now() <= deadline) {
      tick();

      const remaining = Math.max(1, deadline - Date.now());
      const open = await probePort(host, port, Math.min(TIMING.probeMs, remaining));
      if (open) {
        const verdict = await verifyServer(baseUrl);
        if (verdict.ok) {
          const listenerPid = await findListenerPid(port);
          return { ok: true, listenerPid: listenerPid };
        }
        lastReason = verdict.reason || OCCUPIED_REASON;
      } else {
        lastReason = '端口 ' + port + ' 未监听';
      }

      const left = deadline - Date.now();
      if (left <= 0) break;
      await delay(Math.min(TIMING.pollMs, left));
    }

    return {
      ok: false,
      reason: '等待 SnowLuma 服务就绪超时（' + timeoutMs + 'ms）：' + lastReason,
    };
  }

  return { probePort, verifyServer, findListenerPid, waitForReady };
}

module.exports = { createProbe };
