'use strict';

/**
 * M4 进程管理：探测已有实例 / 按需拉起 `node.exe index.mjs` / 停止 / 重启。
 *
 * 铁律：
 * 1. 本文件不得 require('electron')，也不得 require probe / app-root，全部由参数注入。
 * 2. 永不信任 spawn 返回的 pid：一切以 netstat 解析到的 listenerPid 为准。
 * 3. verifyServer 指纹不通过时，绝不 spawn、绝不 kill。
 * 4. 不向 stdout 打印任何内容，日志一律走注入的 logger。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const { DEFAULT_PORT, DEFAULT_HOST, TIMING } = require('./constants.js');

const MANAGED_FILE = 'managed.json';

const SILENT_LOGGER = {
  info: function noop() {},
  warn: function noop() {},
  error: function noop() {},
};

function stripBom(text) {
  if (text.charCodeAt(0) === 0xfeff) return text.slice(1);
  return text;
}

function toPid(value) {
  const pid = Number(value);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return pid;
}

function delay(ms) {
  return new Promise(function executor(resolve) {
    setTimeout(resolve, ms);
  });
}

/**
 * @param {object} deps
 * @param {string} deps.appRoot       SnowLuma 程序目录（含 node.exe / index.mjs）
 * @param {object} deps.cfg           { port, host, tls, baseUrl }
 * @param {object} deps.probe         createProbe() 的产物
 * @param {object} [deps.settings]    createSettings() 的产物，仅用于推导默认 managedPath
 * @param {object} [deps.logger]      { info, warn, error }
 * @param {Function} [deps.spawnImpl] 默认为 node:child_process.spawn（自检注入 mock）
 * @param {string} [deps.managedPath] managed.json 路径，默认与 settings 同目录
 * @param {object} [deps.execFileImpl] 默认为 node:child_process.execFile（仅用于 taskkill）
 * @param {object} [deps.timing]      覆盖 TIMING 的调试用超时，默认取 TIMING
 */
function createServerManager(deps) {
  const options = deps || {};

  if (!options.appRoot || typeof options.appRoot !== 'string') {
    throw new TypeError('createServerManager 必须注入 appRoot（SnowLuma 程序目录）');
  }
  const probe = options.probe;
  if (!probe || typeof probe.probePort !== 'function' || typeof probe.verifyServer !== 'function' ||
      typeof probe.findListenerPid !== 'function' || typeof probe.waitForReady !== 'function') {
    throw new TypeError('createServerManager 必须注入完整的 probe（probePort / verifyServer / findListenerPid / waitForReady）');
  }

  const appRoot = options.appRoot;
  const cfg = options.cfg || {};
  const settings = options.settings || null;
  const logger = options.logger || SILENT_LOGGER;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : childProcess.spawn;
  const execFileImpl = typeof options.execFileImpl === 'function' ? options.execFileImpl : childProcess.execFile;
  const timing = Object.assign({}, TIMING, options.timing || {});

  const port = Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port < 65536 ? cfg.port : DEFAULT_PORT;
  const host = typeof cfg.host === 'string' && cfg.host ? cfg.host : DEFAULT_HOST;
  const scheme = cfg.tls === true ? 'https' : 'http';
  const baseUrl = typeof cfg.baseUrl === 'string' && cfg.baseUrl ? cfg.baseUrl : scheme + '://' + host + ':' + port;

  function defaultManagedPath(st) {
    const settingsPath = st && typeof st.path === 'string' ? st.path : null;
    if (settingsPath) return path.join(path.dirname(settingsPath), MANAGED_FILE);
    // 兜底：绝不写入 SnowLuma 本体目录，落到临时目录。
    return path.join(os.tmpdir(), MANAGED_FILE);
  }

  const managedPath = options.managedPath || defaultManagedPath(settings);

  const state = {
    managed: null,
    child: null,
    childExit: null,
    spawnError: null,
    usedHiddenLauncher: false,
  };

  // status() 必须是同步的（close-flow / tray 同步取用），因此这里缓存最近一次探测结果。
  const snapshot = {
    portOpen: false,
    listenerPid: null,
  };
  let refreshing = false;

  /**
   * 互斥锁：ensureStarted / stop / restart 串行执行，避免并发进程操作互相踩踏。
   * 公开方法走 withLock，内部互相调用走不带锁的 *Unlocked 版本（否则自己等自己死锁）。
   */
  let opChain = Promise.resolve();
  function withLock(fn) {
    const run = opChain.then(fn, fn);
    opChain = run.then(function pass() {}, function pass() {});
    return run;
  }

  function setSnapshot(portOpen, listenerPid) {
    snapshot.portOpen = portOpen === true;
    snapshot.listenerPid = snapshot.portOpen ? toPid(listenerPid) : null;
  }

  function load() {
    state.managed = null;
    try {
      const raw = stripBom(fs.readFileSync(managedPath, 'utf8'));
      const parsed = JSON.parse(raw);
      const pid = toPid(parsed && parsed.listenerPid);
      if (!pid) {
        logger.warn('managed.json 内容无效（缺少 listenerPid），已忽略');
      } else if (parsed.appRoot !== appRoot) {
        // 别的程序目录留下的记录：PID 可能已被系统复用，绝不能采信（只清内存，不删文件）。
        logger.warn(
          'managed.json 属于其它程序目录（appRoot=' + String(parsed.appRoot || '未知') +
          '，当前=' + appRoot + '），视为陈旧记录，已忽略'
        );
      } else {
        state.managed = {
          listenerPid: pid,
          spawnPid: toPid(parsed.spawnPid),
          startedAt: parsed.startedAt || null,
          appRoot: parsed.appRoot || null,
        };
      }
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        logger.warn('managed.json 读取失败，已忽略：' + (err.message || String(err)));
      }
    }
    return state.managed;
  }

  function writeManaged(data) {
    const tmpPath = managedPath + '.tmp';
    const dir = path.dirname(managedPath);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmpPath, managedPath);
      state.managed = data;
      return true;
    } catch (err) {
      logger.error('写入 managed.json 失败（不影响本次启动）', err);
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch (ignored) {
        // 清理失败无需处理
      }
      return false;
    }
  }

  function clearManaged() {
    state.managed = null;
    try {
      fs.rmSync(managedPath, { force: true });
    } catch (err) {
      logger.warn('清理 managed.json 失败：' + (err.message || String(err)));
    }
  }

  function computeStatus() {
    if (snapshot.portOpen !== true) {
      return { running: false, startedByUs: false, listenerPid: null, mode: 'stopped' };
    }
    const listenerPid = toPid(snapshot.listenerPid);
    const managedPid = state.managed ? toPid(state.managed.listenerPid) : null;
    const startedByUs = listenerPid != null && managedPid != null && listenerPid === managedPid;
    return {
      running: true,
      startedByUs: startedByUs,
      listenerPid: listenerPid,
      mode: startedByUs ? 'managed' : 'attached',
    };
  }

  /** 后台刷新缓存，供 status() 同步读取；失败静默。 */
  function refreshInBackground() {
    if (refreshing) return;
    refreshing = true;
    Promise.resolve()
      .then(function probeOnce() {
        return probe.probePort(host, port, timing.probeMs);
      })
      .then(function readPid(open) {
        if (open !== true) {
          setSnapshot(false, null);
          return null;
        }
        return Promise.resolve(probe.findListenerPid(port)).then(function apply(pid) {
          setSnapshot(true, pid);
          return null;
        });
      })
      .catch(function swallow() {
        // 后台刷新失败不改变既有快照，也不抛给调用方
      })
      .then(function done() {
        refreshing = false;
      });
  }

  function status() {
    refreshInBackground();
    return computeStatus();
  }

  function buildEnv() {
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
    return env;
  }

  /**
   * 隐藏启动器（wscript + launch-hidden.vbs）。
   *
   * 为什么需要它：直接 spawn(node.exe) 时子进程没有控制台，而 SnowLuma 启动后还会再 fork
   * 一层干活进程，那个孙进程因为「父进程没有控制台」会被 Windows 分配一个全新的、可见的
   * 控制台窗口（Win11 上表现为一个 Windows Terminal 窗口）。用 wscript 以 SW_HIDE 拉起，
   * 子进程会获得一个「隐藏的控制台」，孙进程继承它，就不会再弹窗。
   */
  function resolveHiddenLauncher() {
    try {
      const base = process.resourcesPath;
      if (!base) return null; // 开发态没有 resourcesPath
      const candidate = path.join(base, 'launch-hidden.vbs');
      return fs.existsSync(candidate) ? candidate : null;
    } catch (err) {
      return null;
    }
  }

  function spawnServer() {
    const nodeExe = path.join(appRoot, 'node.exe');
    state.childExit = null;
    state.spawnError = null;

    const hiddenLauncher = resolveHiddenLauncher();
    let child;
    if (hiddenLauncher) {
      state.usedHiddenLauncher = true;
      child = spawnImpl('wscript.exe', ['//nologo', hiddenLauncher, nodeExe, appRoot, 'index.mjs'], {
        cwd: appRoot,
        env: buildEnv(),
        detached: false,
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
      });
    } else {
      state.usedHiddenLauncher = false;
      child = spawnImpl(nodeExe, ['index.mjs'], {
        cwd: appRoot,
        env: buildEnv(),
        detached: true,
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
      });
    }
    state.child = child || null;
    if (!child) {
      state.spawnError = new Error('未能创建子进程');
      return;
    }
    if (typeof child.on === 'function') {
      child.on('exit', function onExit(code, signal) {
        state.childExit = { code: code, signal: signal };
        state.child = null;
      });
      child.on('error', function onError(err) {
        state.spawnError = err;
        logger.error('启动子进程失败', err);
      });
    }
    if (typeof child.unref === 'function') child.unref();
  }

  function describeStartFailure(reason) {
    if (state.spawnError) {
      const detail = state.spawnError.message || String(state.spawnError);
      return '无法启动机器人进程（' + detail + '），请检查 ' + path.join(appRoot, 'node.exe') + ' 是否存在';
    }
    let message = '机器人启动超时，请查看 logs 目录';
    if (state.childExit && state.childExit.code != null) {
      message += '（子进程退出码 ' + state.childExit.code + '）';
    } else if (state.childExit && state.childExit.signal) {
      message += '（子进程被信号 ' + state.childExit.signal + ' 终止）';
    } else if (reason) {
      message += '（' + reason + '）';
    }
    return message;
  }

  async function ensureStartedUnlocked(opts) {
    const options2 = opts || {};
    const onProgress = typeof options2.onProgress === 'function' ? options2.onProgress : null;

    // 1. 端口已通：只允许“附着”，绝不 spawn
    const portOpen = await probe.probePort(host, port, timing.probeMs);
    if (portOpen === true) {
      const verify = await probe.verifyServer(baseUrl);
      if (!verify || verify.ok !== true) {
        const reason = verify && verify.reason ? verify.reason : '服务指纹校验未通过';
        logger.error('端口 ' + port + ' 被非 SnowLuma 程序占用：' + reason);
        throw new Error('端口 ' + port + ' 已被其它程序占用，请修改 config/runtime.json 的 webuiPort 或关闭占用程序');
      }
      const listenerPid = toPid(await probe.findListenerPid(port));
      setSnapshot(true, listenerPid);
      const claimed = listenerPid != null && state.managed != null &&
        toPid(state.managed.listenerPid) === listenerPid;
      logger.info('检测到已运行的 SnowLuma 实例（端口 ' + port + '，PID ' + (listenerPid || '未知') + '），直接附着');
      return { attached: true, listenerPid: listenerPid, managed: claimed, owner: claimed ? 'self' : 'external' };
    }

    // 2. 端口不通：拉起 node.exe index.mjs
    logger.info('端口 ' + port + ' 未监听，启动 ' + path.join(appRoot, 'node.exe') + ' index.mjs');
    spawnServer();
    if (state.spawnError) {
      throw new Error(describeStartFailure('spawn 失败'));
    }

    let ready;
    try {
      ready = await probe.waitForReady({
        baseUrl: baseUrl,
        host: host,
        port: port,
        timeoutMs: timing.readyTimeoutMs,
        onTick: onProgress || undefined,
      });
    } catch (err) {
      throw new Error(describeStartFailure(err && err.message ? err.message : null));
    }

    if (!ready || ready.ok !== true) {
      const reason = ready && ready.reason ? ready.reason : null;
      logger.error('等待服务就绪失败：' + (reason || '超时'));
      throw new Error(describeStartFailure(reason));
    }

    // 3. 以监听者 PID 为准，绝不使用 spawn 返回的 pid
    let listenerPid = toPid(ready.listenerPid);
    if (listenerPid == null) listenerPid = toPid(await probe.findListenerPid(port));
    setSnapshot(true, listenerPid);

    // 4. 认领校验（防 TOCTOU）：监听者必须是我方子进程本人或其派生进程，才敢写 managed.json
    //    注意：SnowLuma 启动后会再 fork 一层，「监听者」通常不是直接子进程。
    const childPid = state.child && state.child.pid ? Number(state.child.pid) : null;
    let owner;
    if (listenerPid == null) {
      owner = 'unknown';
      logger.warn(
        '端口 ' + port + ' 已就绪，但无法解析监听进程 PID，不写入 managed.json（无法确认由本程序启动）'
      );
    } else if (childPid != null && listenerPid !== childPid) {
      const derived = await isDescendantOf(childPid, listenerPid, 6);
      if (derived) {
        owner = 'self';
        writeManaged({
          listenerPid: listenerPid,
          spawnPid: childPid,
          startedAt: new Date().toISOString(),
          appRoot: appRoot,
        });
        logger.info(
          '监听进程 PID=' + listenerPid + ' 是本程序子进程 PID=' + childPid + ' 的派生进程，按本程序启动处理'
        );
      } else if (state.usedHiddenLauncher) {
        // wscript 转一层后父链会断开，无法用亲缘关系证明；此时依据「启动前端口是空的、
        // 且监听者是在本次等待窗口内出现的」判定归属，并在日志里注明证据较弱。
        owner = 'self';
        writeManaged({
          listenerPid: listenerPid,
          spawnPid: childPid,
          startedAt: new Date().toISOString(),
          appRoot: appRoot,
        });
        logger.warn(
          '监听进程 PID=' + listenerPid + ' 由隐藏启动器拉起（父链已断开），按本程序启动处理'
        );
      } else {
        owner = 'external';
        logger.warn(
          '监听进程 PID=' + listenerPid + ' 与本程序子进程 PID=' + childPid + ' 无亲缘关系，按外部实例处理（不写入 managed.json）'
        );
      }
    } else {
      owner = 'self';
      writeManaged({
        listenerPid: listenerPid,
        spawnPid: childPid,
        startedAt: new Date().toISOString(),
        appRoot: appRoot,
      });
      if (state.usedHiddenLauncher) {
        logger.info(
          '监听进程 PID=' + listenerPid + ' 由隐藏启动器拉起（父链已断开），按本程序启动处理'
        );
      }
    }

    logger.info('SnowLuma 已启动（端口 ' + port + '，监听 PID ' + (listenerPid || '未知') + '）');
    return { attached: false, listenerPid: listenerPid, managed: owner === 'self', owner: owner };
  }

  async function resolveListenerPid(opts) {
    const liveOnly = !!(opts && opts.liveOnly === true);
    try {
      const pid = toPid(await probe.findListenerPid(port));
      if (pid) return pid;
    } catch (err) {
      logger.warn('解析监听进程失败：' + (err.message || String(err)));
    }
    // liveOnly：只认实时探测结果。managed.json 里的历史 PID 可能已被系统复用，绝不用于杀进程。
    if (liveOnly) return null;
    if (state.managed) {
      const pid = toPid(state.managed.listenerPid);
      if (pid) return pid;
    }
    return null;
  }

  /** 读某个进程的父进程 PID（失败返回 null，调用方按「无法确认」处理） */
  function readParentPid(pid) {
    return new Promise(function executor(resolve) {
      const target = Number(pid);
      if (!Number.isFinite(target) || target <= 0) {
        resolve(null);
        return;
      }
      const script =
        '(Get-CimInstance Win32_Process -Filter "ProcessId=' +
        target +
        '" -ErrorAction SilentlyContinue).ParentProcessId';
      try {
        execFileImpl(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { windowsHide: true, timeout: 5000 },
          function onDone(err, stdout) {
            if (err) {
              resolve(null);
              return;
            }
            const value = Number(String(stdout || '').trim());
            resolve(Number.isFinite(value) && value > 0 ? value : null);
          }
        );
      } catch (err) {
        resolve(null);
      }
    });
  }

  /**
   * 判断 pid 是否为 ancestorPid 的派生进程（沿父链向上最多 maxHops 层）。
   * 用于识别 SnowLuma「启动后再 fork 一层」的场景。任何读取失败都返回 false（保守判定为外部）。
   */
  async function isDescendantOf(ancestorPid, pid, maxHops) {
    const ancestor = Number(ancestorPid);
    let current = Number(pid);
    if (!Number.isFinite(ancestor) || !Number.isFinite(current) || ancestor <= 0 || current <= 0) return false;
    if (ancestor === current) return true;

    const hops = Number.isFinite(maxHops) && maxHops > 0 ? maxHops : 6;
    for (let i = 0; i < hops; i += 1) {
      const parent = await readParentPid(current);
      if (parent == null) return false;
      if (parent === ancestor) return true;
      if (parent <= 1) return false;
      current = parent;
    }
    return false;
  }

  function runTaskkill(listenerPid) {
    return new Promise(function executor(resolve) {
      try {
        execFileImpl('taskkill.exe', ['/PID', String(listenerPid), '/T', '/F'], { windowsHide: true }, function onDone(err) {
          resolve(err || null);
        });
      } catch (err) {
        resolve(err);
      }
    });
  }

  async function stopUnlocked() {
    const portOpen = await probe.probePort(host, port, timing.probeMs);
    if (portOpen !== true) {
      setSnapshot(false, null);
      if (state.managed) clearManaged();
      logger.info('端口 ' + port + ' 未被监听，无需停止');
      return true;
    }

    // 只认实时解析结果：managed.json 的历史 PID 可能被系统复用，采信它会杀掉无关进程。
    const listenerPid = await resolveListenerPid({ liveOnly: true });
    if (!listenerPid) {
      // 端口仍在但杀不掉目标：这是失败，不能谎报成功，也保留 managed 痕迹便于排查
      setSnapshot(true, null);
      logger.error('端口 ' + port + ' 仍在监听，但无法解析监听 PID，停止失败');
      return false;
    }

    // 安全闸：确认占用者确实是 SnowLuma，避免误杀别人的程序
    const verify = await probe.verifyServer(baseUrl);
    if (!verify || verify.ok !== true) {
      const reason = verify && verify.reason ? verify.reason : '服务指纹校验未通过';
      logger.error('拒绝停止：端口 ' + port + ' 已被其它程序占用（' + reason + '）');
      throw new Error('端口 ' + port + ' 已被其它程序占用，已取消停止操作（不会结束非 SnowLuma 进程）');
    }

    logger.info('正在结束监听进程 PID ' + listenerPid);
    const killErr = await runTaskkill(listenerPid);
    if (killErr) {
      logger.warn('taskkill 返回非零：' + (killErr.message || String(killErr)));
    }

    const deadline = Date.now() + timing.stopTimeoutMs;
    while (Date.now() < deadline) {
      const stillOpen = await probe.probePort(host, port, timing.probeMs);
      if (stillOpen !== true) {
        setSnapshot(false, null);
        if (state.managed) clearManaged();
        logger.info('端口 ' + port + ' 已释放');
        return true;
      }
      await delay(timing.pollMs);
    }

    logger.error('停止超时：端口 ' + port + ' 在 ' + timing.stopTimeoutMs + 'ms 内仍未释放');
    return false;
  }

  async function restartUnlocked(opts) {
    const options2 = opts || {};
    const onProgress = typeof options2.onProgress === 'function' ? options2.onProgress : null;

    const stopped = await stopUnlocked();
    if (stopped !== true) {
      throw new Error('旧进程未退出，已取消重启');
    }

    // 必须再次确认端口已释放，否则应用自身不处理 EADDRINUSE，必然崩溃
    const stillOpen = await probe.probePort(host, port, timing.probeMs);
    if (stillOpen === true) {
      logger.error('重启失败：端口 ' + port + ' 仍被占用');
      throw new Error('旧进程未退出，已取消重启');
    }

    return ensureStartedUnlocked({ onProgress: onProgress });
  }

  function ensureStarted(opts) {
    return withLock(function run() {
      return ensureStartedUnlocked(opts);
    });
  }

  function stop() {
    return withLock(function run() {
      return stopUnlocked();
    });
  }

  function restart(opts) {
    return withLock(function run() {
      return restartUnlocked(opts);
    });
  }

  load();

  return {
    load: load,
    status: status,
    ensureStarted: ensureStarted,
    stop: stop,
    restart: restart,
  };
}

module.exports = { createServerManager: createServerManager };
