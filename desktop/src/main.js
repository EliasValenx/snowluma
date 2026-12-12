'use strict';

/**
 * M12 — 主进程编排层。
 *
 * 本文件是全工程唯一允许 require('electron') 的位置，只负责：解析路径 → 按契约组装 lib 模块
 * → 串起启动 / 托盘 / 关窗 / 自启 / 证书流程。探测、杀进程、弹窗、托盘、窗口行为一律交给
 * src/lib/*.js，这里不实现任何业务逻辑。
 */

const electron = require('electron');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  dialog,
  shell,
  screen,
  nativeImage,
  nativeTheme,
  net,
  session,
  ipcMain,
  clipboard,
} = electron;

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const { APP_ID, DEFAULT_APP_ROOT, TIMING } = require('./lib/constants.js');
const { createLogger } = require('./lib/logger.js');
const { createSettings } = require('./lib/settings.js');
const { validateAppRoot, readRuntimeConfig, readUiConfig } = require('./lib/app-root.js');
const { createProbe } = require('./lib/probe.js');
const { createServerManager } = require('./lib/server.js');
const { createWindow } = require('./lib/window.js');
const { createCloseFlow } = require('./lib/close-flow.js');
const { createTray } = require('./lib/tray.js');
const { createAutostart } = require('./lib/autostart.js');
const { resolveTheme } = require('./lib/theme.js');
const { buildPatchScript, buildTemplate } = require('./lib/contextmenu.js');
const { createCloseDialog } = require('./lib/close-dialog.js');

const STATUS_ONLINE = '在线';
const STATUS_OFFLINE = '离线';

/* ------------------------------------------------------------------ */
/* 1. 进程级设置：必须在任何窗口创建之前                                 */
/* ------------------------------------------------------------------ */

app.setAppUserModelId(APP_ID);
// 隐藏窗口被系统判定为「遮挡」时会节流渲染，导致自启后首次显示白屏
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

/* ------------------------------------------------------------------ */
/* 1.5 便携模式：用户数据落在应用自身目录，便于整目录搬移              */
/* ------------------------------------------------------------------ */

// 打包后 exe 位于 <appRoot>\Desktop\，resourcesPath = <appRoot>\Desktop\resources
const APP_DIR = app.isPackaged
  ? path.resolve(process.resourcesPath, '..')
  : path.join(__dirname, '..');

// 必须在任何 getPath('userData') / 单实例锁 / session 访问之前设置
if (app.isPackaged) {
  app.setPath('userData', path.join(APP_DIR, 'data'));
}

/* ------------------------------------------------------------------ */
/* 2. 单实例锁                                                         */
/* ------------------------------------------------------------------ */

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
  // 锁拿不到就不注册任何监听：直接结束主线程（CommonJS 顶层 return 会被 ESM 解析器报错）
  process.exit(0);
}

/* ------------------------------------------------------------------ */
/* 路径与状态                                                          */
/* ------------------------------------------------------------------ */

const userDataDir = app.getPath('userData');
const splashPath = path.join(__dirname, 'splash.html');
const offlinePath = path.join(__dirname, 'offline.html');
const isAutostartLaunch = process.argv.indexOf('--autostart') !== -1;

// 首次便携化：把旧的 %APPDATA%\SnowLuma Desktop 里的配置与登录态搬过来
const legacyUserDataDir = path.join(process.env.APPDATA || '', 'SnowLuma Desktop');
const migration = migrateLegacyUserData(legacyUserDataDir, userDataDir);

const logger = createLogger(path.join(userDataDir, 'desktop.log'));

if (migration.migrated) {
  logger.info(
    '已从旧目录迁移用户数据（' + migration.copied + ' 项）：' + legacyUserDataDir + ' → ' + userDataDir
  );
} else if (migration.reason && migration.reason !== 'dev' && migration.reason !== 'no-legacy') {
  logger.warn('旧用户数据迁移跳过：' + migration.reason);
}

const settings = createSettings(path.join(userDataDir, 'config.json'), {
  appRoot: DEFAULT_APP_ROOT,
  closeAction: 'ask',
  windowBounds: null,
  wasMaximized: false,
  autostartInitialized: false,
});

let appRoot = '';
let cfg = null;
let probe = null;
let server = null;
let closeFlow = null;
let autostart = null;
let tray = null;

// 外观：从 SnowLuma 的 config/ui.json 读，决定标题栏明暗、窗口底色、弹窗强调色
let uiConfig = { appearance: {}, customContextMenu: true, source: 'default' };
let theme = { isDark: false, themeSource: 'system', bg: '#f4f7fb', accent: '#8561bd', palette: 'default' };
let showCloseDialog = null;
let uiWatcher = null;
let uiWatchTimer = null;

const closeDialogPath = path.join(__dirname, 'close-dialog.html');
const closeDialogPreloadPath = path.join(__dirname, 'close-dialog-preload.js');

let win = null;
let booted = false;
let bootPromise = null;
let serverBusy = false;
let statusTimer = null;
let lastOnline = null;

/* ------------------------------------------------------------------ */
/* 14. 全局错误兜底（只记录，不退出）                                    */
/* ------------------------------------------------------------------ */

process.on('uncaughtException', function onUncaughtException(err) {
  logger.error('未捕获异常', err);
});

process.on('unhandledRejection', function onUnhandledRejection(reason) {
  logger.error('未处理的 Promise 拒绝', reason);
});

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function errText(err) {
  if (!err) return String(err);
  return err.message ? String(err.message) : String(err);
}

function windowAlive() {
  return isAlive(win);
}

/** 对「被操作的那个窗口对象」判存活，避免用全局 win 去守卫局部 current。 */
function isAlive(target) {
  return !!target && typeof target.isDestroyed === 'function' && target.isDestroyed() === false;
}

/**
 * 便携化迁移：把旧的 %APPDATA%\SnowLuma Desktop 里的配置与登录态复制到应用目录内。
 * 只在「目标里还没有 config.json」时执行一次；任何失败都静默降级（最坏是重登一次）。
 */
function migrateLegacyUserData(legacyDir, targetDir) {
  try {
    if (!app.isPackaged) return { migrated: false, reason: 'dev' };
    if (!legacyDir || !fs.existsSync(legacyDir)) return { migrated: false, reason: 'no-legacy' };
    if (path.resolve(legacyDir) === path.resolve(targetDir)) return { migrated: false, reason: 'same-dir' };
    if (fs.existsSync(path.join(targetDir, 'config.json'))) return { migrated: false, reason: 'already-migrated' };

    fs.mkdirSync(targetDir, { recursive: true });

    // config.json 是壳自己的设置；Network 里是 Chromium 的 Cookies（新版位置）
    const items = ['config.json', 'Cookies', 'Cookies-journal', 'Network', 'Local Storage', 'Session Storage', 'Preferences'];
    let copied = 0;
    for (const name of items) {
      const from = path.join(legacyDir, name);
      if (!fs.existsSync(from)) continue;
      try {
        fs.cpSync(from, path.join(targetDir, name), { recursive: true, force: true, errorOnExist: false });
        copied += 1;
      } catch (err) {
        /* 单项失败不影响其它项，也不阻断启动 */
      }
    }
    return { migrated: copied > 0, copied: copied };
  } catch (err) {
    return { migrated: false, reason: errText(err) };
  }
}

function resolveIconPath() {
  const bundled = path.join(process.resourcesPath || '', 'icon.ico');
  if (app.isPackaged) return bundled;
  const devPath = path.join(__dirname, '..', 'build', 'icon.ico');
  try {
    if (fs.existsSync(devPath)) return devPath;
  } catch (err) {
    /* 存在性检查失败时退回打包路径 */
  }
  return bundled;
}

function setTrayStatus(online) {
  if (!tray) return;
  tray.setStatus(online ? STATUS_ONLINE : STATUS_OFFLINE);
}

/* ------------------------------------------------------------------ */
/* 15. 所有涉窗操作都先判存活                                            */
/* ------------------------------------------------------------------ */

function setSplashStatus(text) {
  if (!windowAlive()) return;
  const webContents = win.webContents;
  if (!webContents || webContents.isDestroyed()) return;
  try {
    const script = 'window.__setStatus && window.__setStatus(' + JSON.stringify(String(text)) + ')';
    const pending = webContents.executeJavaScript(script, true);
    if (pending && typeof pending.catch === 'function') pending.catch(function ignore() {});
  } catch (err) {
    logger.warn('更新启动进度失败：' + errText(err));
  }
}

function onServerProgress(info) {
  const elapsed = info && Number.isFinite(info.elapsed) ? info.elapsed : 0;
  const seconds = Math.max(0, Math.round(elapsed / 1000));
  if (seconds > 0) {
    setSplashStatus('正在启动 SnowLuma…已等待 ' + seconds + ' 秒');
    return;
  }
  setSplashStatus('正在启动 SnowLuma…');
}

/* ------------------------------------------------------------------ */
/* 5.5 外观同步：标题栏 / 窗口底色 / 右键菜单                            */
/* ------------------------------------------------------------------ */

/**
 * 重新读取 config/ui.json 并应用到窗口装饰。
 * WebUI 允许用户切换明暗与强调色，壳的原生部分（标题栏、弹窗）必须跟着走，
 * 否则会出现「深色页面 + 白色标题栏」的割裂感。
 */
function refreshAppearance() {
  try {
    uiConfig = readUiConfig(appRoot);
  } catch (err) {
    logger.warn('读取 ui.json 失败，沿用上次外观：' + errText(err));
  }

  let next;
  try {
    next = resolveTheme({
      appearance: uiConfig.appearance,
      systemDark: nativeTheme.shouldUseDarkColors === true,
    });
  } catch (err) {
    logger.warn('解析外观失败：' + errText(err));
    return false;
  }

  const changed =
    next.themeSource !== theme.themeSource || next.bg !== theme.bg || next.accent !== theme.accent;
  theme = next;

  try {
    nativeTheme.themeSource = theme.themeSource;
  } catch (err) {
    logger.warn('设置 nativeTheme.themeSource 失败：' + errText(err));
  }

  if (changed && windowAlive()) {
    try {
      win.setBackgroundColor(theme.bg);
    } catch (err) {
      /* 设置底色失败不影响使用 */
    }
  }

  return changed;
}

/**
 * 用户在 WebUI 里切换主题时，WebUI 会改写 config/ui.json。
 * 只靠「窗口获得焦点时重读」会让标题栏滞后到下次切窗口才变色，所以直接监听文件。
 * Windows 非客户区有时要等一次标题更新才重绘，这里顺手 setTitle 触发。
 */
function applyThemeChange() {
  const changed = refreshAppearance();
  if (!changed) return;
  if (!windowAlive()) return;
  try {
    win.setTitle(win.getTitle());
  } catch (err) {
    /* 触发重绘失败不影响主题本身 */
  }
  logger.info('外观已随 WebUI 更新：' + (theme.isDark ? '深色' : '浅色') + '（' + theme.themeSource + '）');
}

function watchUiConfig() {
  if (!appRoot) return;
  const configDir = path.join(appRoot, 'config');
  const uiFile = path.join(configDir, 'ui.json');
  if (!fs.existsSync(configDir)) return;

  try {
    uiWatcher = fs.watch(configDir, function onConfigChange(_event, filename) {
      const name = typeof filename === 'string' ? filename.toLowerCase() : '';
      // filename 有时为 null（目录级变更），不能一律忽略
      if (name && name !== 'ui.json') return;
      if (uiWatchTimer) clearTimeout(uiWatchTimer);
      uiWatchTimer = setTimeout(function apply() {
        uiWatchTimer = null;
        if (!fs.existsSync(uiFile)) return;
        applyThemeChange();
      }, 250);
    });
    logger.info('已监听外观配置：' + uiFile);
  } catch (err) {
    logger.warn('监听 ui.json 失败（切换主题后需手动聚焦窗口）：' + errText(err));
  }
}

/**
 * 右键菜单：
 *   - WebUI 自定义菜单开启（默认）→ 注入媒体查询补丁，让页面自己的菜单出现（风格天然一致）；
 *   - 用户在 WebUI 里关掉了自定义菜单 → 由壳提供一份原生菜单兜底（浏览器此时也是原生菜单）。
 */
function installContextMenu(target) {
  if (!isAlive(target)) return;
  const webContents = target.webContents;
  if (!webContents || webContents.isDestroyed()) return;

  const injectPatch = function injectPatch() {
    if (!uiConfig || uiConfig.customContextMenu === false) return;
    if (!isAlive(target) || webContents.isDestroyed()) return;
    try {
      const pending = webContents.executeJavaScript(buildPatchScript(), true);
      if (pending && typeof pending.catch === 'function') pending.catch(function ignore() {});
    } catch (err) {
      logger.warn('注入右键菜单补丁失败：' + errText(err));
    }
  };

  webContents.on('did-finish-load', injectPatch);
  injectPatch();

  webContents.on('context-menu', function onContextMenu(_event, params) {
    // 页面自己的菜单负责时不要叠加原生菜单
    if (uiConfig && uiConfig.customContextMenu !== false) return;
    try {
      const template = buildTemplate(params, {
        openExternal: function openExternal(url) {
          if (/^https?:\/\//i.test(url)) shell.openExternal(url);
        },
        reload: function reload() {
          if (!webContents.isDestroyed()) webContents.reload();
        },
        copyText: function copyText(text) {
          if (text) clipboard.writeText(text);
        },
        inspect: function inspect() {
          if (!webContents.isDestroyed()) webContents.inspectElement(params.x, params.y);
        },
      });
      Menu.buildFromTemplate(template).popup({ window: target });
    } catch (err) {
      logger.warn('弹出原生右键菜单失败：' + errText(err));
    }
  });
}

/* ------------------------------------------------------------------ */
/* 6. 窗口懒创建                                                       */
/* ------------------------------------------------------------------ */

function ensureWindow() {
  if (windowAlive()) return win;

  win = createWindow({
    BrowserWindow: BrowserWindow,
    shell: shell,
    session: session,
    screen: screen,
    nativeImage: nativeImage,
    iconPath: resolveIconPath(),
    bounds: settings.get('windowBounds'),
    wasMaximized: settings.get('wasMaximized') === true,
    settings: settings,
    baseUrl: cfg ? cfg.baseUrl : '',
    splashPath: splashPath,
    offlinePath: offlinePath,
    bgColor: theme.bg,
    onClose: null, // 关窗一律由 close-flow.attach(win) 接管
  });

  installContextMenu(win);

  // 用户可能在 WebUI 里切换明暗/强调色：窗口重新获得焦点时重新读一次（3 秒内去重）
  let lastAppearanceCheck = 0;
  win.on('focus', function onFocus() {
    const now = Date.now();
    if (now - lastAppearanceCheck < 3000) return;
    lastAppearanceCheck = now;
    if (!windowAlive()) return;
    refreshAppearance();
  });

  // 注意：显示时机由 window.js 的 ready-to-show 统一负责（避免重复注册出现「先显示再隐藏」）。
  win.on('closed', function onClosed() {
    win = null;
  });

  closeFlow.attach(win);
  return win;
}

/* ------------------------------------------------------------------ */
/* 7. 启动流程                                                         */
/* ------------------------------------------------------------------ */

/**
 * 载入控制台，并清掉导航历史里的启动页条目。
 *
 * 壳为了显示「正在检查服务状态」，会先 loadFile(splash.html) 再 loadURL(WebUI)，
 * 两者处在同一条历史链上。WebUI 自定义菜单里的「返回上一页」于是会退回 splash.html，
 * 页面永远卡在启动文案上 —— 这是壳引入的问题，不是 WebUI 的 bug。
 * clearHistory() 在用户开始操作前调用，不影响 WebUI 自己的路由前进/后退。
 */
async function loadConsole(target) {
  if (!isAlive(target)) return;
  await target.loadApp();
  if (!isAlive(target)) return;
  try {
    target.webContents.clearHistory();
  } catch (err) {
    logger.warn('清理导航历史失败：' + errText(err));
  }
}

async function runBoot() {
  const current = ensureWindow();
  if (!current) return;

  try {
    await current.loadSplash();
  } catch (err) {
    logger.warn('加载启动页失败：' + errText(err));
  }

  try {
    const result = await server.ensureStarted({ onProgress: onServerProgress });
    logger.info(
      '机器人就绪：' +
        (result && result.attached ? '附着已运行实例' : '由本程序启动') +
        '（监听 PID ' + ((result && result.listenerPid) || '未知') + '）'
    );
    if (isAlive(current)) await loadConsole(current);
    setTrayStatus(true);
  } catch (err) {
    logger.error('启动机器人失败', err);
    if (isAlive(current)) await current.showOffline(errText(err));
    setTrayStatus(false);
  }
}

function boot() {
  if (bootPromise) return bootPromise;
  bootPromise = runBoot().then(
    function done() {
      bootPromise = null;
      booted = true;
    },
    function failed(err) {
      bootPromise = null;
      // 刻意不置 booted：失败后用户再点托盘要能重试，而不是永远停在离线页
      booted = false;
      logger.error('启动流程异常终止', err);
    }
  );
  return bootPromise;
}

/* ------------------------------------------------------------------ */
/* 12. 托盘动作接线                                                     */
/* ------------------------------------------------------------------ */

function openConsole() {
  const hadWindow = windowAlive();
  const current = ensureWindow();
  if (!isAlive(current)) return;
  if (typeof current.isMinimized === 'function' && current.isMinimized()) current.restore();
  current.show();
  current.focus();

  if (!booted) {
    void boot();
    return;
  }
  // 窗口曾被销毁后重建：新窗口是空的，必须补一次加载，否则永远白屏
  if (!hadWindow) {
    void (async function reload() {
      try {
        await current.loadSplash();
        if (isAlive(current)) await loadConsole(current);
      } catch (err) {
        logger.warn('重建窗口后加载控制台失败：' + errText(err));
      }
    })();
  }
}

async function restartServer() {
  if (serverBusy) return;
  serverBusy = true;
  if (tray) tray.setStatus(STATUS_OFFLINE);

  const current = windowAlive() ? win : null;
  try {
    if (isAlive(current)) {
      await current.loadSplash();
      setSplashStatus('正在重启 SnowLuma…');
    }
    await server.restart({ onProgress: onServerProgress });
    if (isAlive(current)) await loadConsole(current);
    booted = true;
    setTrayStatus(true);
  } catch (err) {
    logger.error('重启机器人失败', err);
    if (isAlive(current)) await current.showOffline(errText(err));
    setTrayStatus(false);
  } finally {
    serverBusy = false;
    if (tray) tray.refresh();
  }
}

function trayActions() {
  return {
    showWindow: function showWindow() {
      try {
        openConsole();
      } catch (err) {
        logger.error('打开控制台失败', err);
      }
    },
    restartServer: function restartServerAction() {
      return restartServer();
    },
    openLogs: function openLogs() {
      try {
        const pending = shell.openPath(userDataDir);
        if (pending && typeof pending.catch === 'function') pending.catch(function ignore() {});
      } catch (err) {
        logger.error('打开日志目录失败', err);
      }
    },
    toggleAutostart: function toggleAutostart() {
      try {
        if (autostart.isEnabled()) {
          autostart.disable();
          logger.info('已关闭开机自启');
        } else {
          autostart.enable();
          logger.info('已开启开机自启');
        }
      } catch (err) {
        logger.error('切换开机自启失败', err);
      }
      if (tray) tray.refresh();
    },
    quit: function quit() {
      closeFlow.markQuitting();
      app.quit();
    },
  };
}

function trayState() {
  let status = { running: false, startedByUs: false, listenerPid: null };
  try {
    status = server.status();
  } catch (err) {
    logger.warn('读取服务状态失败：' + errText(err));
  }

  let autostartEnabled = false;
  try {
    autostartEnabled = autostart.isEnabled();
  } catch (err) {
    logger.warn('读取自启状态失败：' + errText(err));
  }

  return {
    autostartEnabled: autostartEnabled,
    serverRunning: status && status.running === true,
    serverBusy: serverBusy,
  };
}

/* ------------------------------------------------------------------ */
/* 13. 托盘在线状态轮询                                                 */
/* ------------------------------------------------------------------ */

function startStatusTimer() {
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(function tick() {
    if (!tray || serverBusy || bootPromise) return;
    Promise.resolve(probe.probePort(cfg.host, cfg.port, TIMING.probeMs))
      .then(function apply(open) {
        const online = open === true;
        if (!tray || lastOnline === online) return;
        lastOnline = online;
        tray.setStatus(online ? STATUS_ONLINE : STATUS_OFFLINE);
        tray.refresh();
      })
      .catch(function ignore() {});
  }, TIMING.statusIntervalMs);
}

/* ------------------------------------------------------------------ */
/* 10. 本地自签证书放行                                                 */
/* ------------------------------------------------------------------ */

function isLocalTlsTarget(url) {
  if (!cfg || cfg.tls !== true) return false;
  try {
    const parsed = new URL(url);
    const loopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (!loopback) return false;
    // 端口也必须一致，避免放行同机其它服务的坏证书
    const port = parsed.port === '' ? (parsed.protocol === 'https:' ? '443' : '80') : parsed.port;
    return port === String(cfg.port);
  } catch (err) {
    logger.warn('解析证书地址失败：' + errText(err));
    return false;
  }
}

function registerCertificateHandler() {
  app.on('certificate-error', function onCertificateError(event, webContents, url, error, certificate, callback) {
    if (isLocalTlsTarget(url)) {
      event.preventDefault();
      logger.warn('已放行本地自签证书：' + url);
      callback(true);
      return;
    }
    callback(false);
  });

  // net.fetch 不走 certificate-error 事件，需要单独给默认会话装验证钩子，
  // 否则开启 webuiTls 后 verifyServer 会误判「端口被其它程序占用」。
  try {
    session.defaultSession.setCertificateVerifyProc(function verify(request, callback) {
      const host = request.hostname;
      const port = String(request.port);
      if (cfg && cfg.tls === true && (host === '127.0.0.1' || host === 'localhost') && port === String(cfg.port)) {
        callback(0); // 0 = 无条件信任
        return;
      }
      callback(-3); // -3 = 使用 Chromium 默认校验结果
    });
  } catch (err) {
    logger.warn('安装自签证书验证钩子失败：' + errText(err));
  }
}

/* ------------------------------------------------------------------ */
/* 4. appRoot 解析 + 校验                                               */
/* ------------------------------------------------------------------ */

async function resolveAppRootPath() {
  // 优先「自动探测」：打包态下 exe 位于 <appRoot>\Desktop\，往上两级就是 SnowLuma 本体目录。
  // 这样整个文件夹改名 / 搬到别的电脑 / 拷到 U 盘都不会失效。
  if (app.isPackaged) {
    const detected = path.resolve(process.resourcesPath, '..', '..');
    const detectedVerdict = validateAppRoot(detected);
    if (detectedVerdict.ok) {
      if (settings.get('appRoot') !== detected) {
        settings.set('appRoot', detected);
        settings.save();
      }
      return detected;
    }
    logger.warn('自动探测的程序目录不可用：' + detectedVerdict.errors.join('；'));
  }

  const fromSettings = settings.get('appRoot');
  let candidate = typeof fromSettings === 'string' && fromSettings.trim() !== ''
    ? fromSettings.trim()
    : DEFAULT_APP_ROOT;
  candidate = path.resolve(candidate);

  let verdict = validateAppRoot(candidate);
  if (verdict.ok) return candidate;

  logger.warn('程序目录校验失败：' + verdict.errors.join('；'));

  const picked = await dialog.showOpenDialog({
    title: '选择 SnowLuma 程序目录',
    properties: ['openDirectory'],
  });

  if (!picked || picked.canceled !== false || !Array.isArray(picked.filePaths) || picked.filePaths.length === 0) {
    dialog.showErrorBox('无法启动 SnowLuma 桌面版', verdict.errors.join('\n'));
    app.exit(1);
    return null;
  }

  const chosen = path.resolve(picked.filePaths[0]);
  verdict = validateAppRoot(chosen);
  if (!verdict.ok) {
    dialog.showErrorBox('无法启动 SnowLuma 桌面版', verdict.errors.join('\n'));
    app.exit(1);
    return null;
  }

  settings.set('appRoot', chosen);
  settings.save();
  logger.info('已保存新的程序目录：' + chosen);
  return chosen;
}

/* ------------------------------------------------------------------ */
/* 4~5 / 11. 初始化                                                     */
/* ------------------------------------------------------------------ */

async function init() {
  const resolvedRoot = await resolveAppRootPath();
  if (!resolvedRoot) return; // app.exit(1) 已执行

  appRoot = resolvedRoot;
  const verdict = validateAppRoot(appRoot);
  if (verdict.warnings.length > 0) logger.warn('程序目录告警：' + verdict.warnings.join('；'));
  logger.info('程序目录：' + appRoot);

  cfg = readRuntimeConfig(appRoot);
  logger.info('运行时配置：' + cfg.baseUrl + '（来源 ' + cfg.source + '，TLS ' + (cfg.tls ? '开' : '关') + '）');

  // 外观：读 ui.json → 决定标题栏明暗、窗口底色、弹窗强调色
  refreshAppearance();
  watchUiConfig();
  logger.info(
    '外观：' +
      (theme.isDark ? '深色' : '浅色') +
      '（source=' +
      theme.themeSource +
      '，accent=' +
      theme.accent +
      '，自定义右键菜单=' +
      (uiConfig.customContextMenu ? '开' : '关') +
      '）'
  );

  probe = createProbe({
    fetchImpl: function fetchImpl(url, options) {
      return net.fetch(url, options);
    },
    execFile: execFile,
  });

  server = createServerManager({
    appRoot: appRoot,
    cfg: cfg,
    probe: probe,
    settings: settings,
    logger: logger,
  });

  // 自绘关窗确认框（风格与 WebUI 一致）；失败时 close-flow 会自动回退系统弹窗
  try {
    showCloseDialog = createCloseDialog({
      BrowserWindow: BrowserWindow,
      ipcMain: ipcMain,
      dialogPath: closeDialogPath,
      preloadPath: closeDialogPreloadPath,
      logger: logger,
    });
  } catch (err) {
    logger.error('初始化自绘关窗确认框失败，将使用系统弹窗', err);
    showCloseDialog = null;
  }

  closeFlow = createCloseFlow({
    dialog: dialog,
    settings: settings,
    showCloseDialog: function showCloseDialogBridge(options) {
      if (typeof showCloseDialog !== 'function') return Promise.reject(new Error('no custom dialog'));
      return showCloseDialog({
        parent: windowAlive() ? win : null,
        isDark: theme.isDark,
        accent: theme.accent,
        external: !!(options && options.external),
      });
    },
    getStatus: function getStatus() {
      try {
        return server.status();
      } catch (err) {
        logger.warn('读取服务状态失败：' + errText(err));
        return { running: false, startedByUs: true };
      }
    },
    stopServer: function stopServer() {
      return server.stop();
    },
    quitApp: function quitApp() {
      app.quit();
    },
    logger: logger,
  });

  autostart = createAutostart({ app: app, execPath: process.execPath });

  registerCertificateHandler();

  tray = createTray({
    Tray: Tray,
    Menu: Menu,
    nativeImage: nativeImage,
    iconPath: resolveIconPath(),
    actions: trayActions(),
    getState: trayState,
    logger: logger,
    onFatal: function onTrayFatal(err) {
      logger.error('托盘图标创建失败，已回退为窗口模式', err);
      try {
        openConsole();
      } catch (openErr) {
        logger.error('托盘失败后打开窗口也失败', openErr);
      }
      try {
        dialog.showErrorBox(
          '托盘图标创建失败',
          '未能创建系统托盘图标，程序已切换为窗口模式。\n请从窗口右上角关闭后重新打开，或重新登录 Windows。'
        );
      } catch (boxErr) {
        /* 弹框失败时忽略，窗口已可见即可 */
      }
    },
  });

  // 11. 首次运行：用户明确要求开机自启
  //     开发态（未打包）绝不能写自启项，否则会指向 electron.exe 而不是成品 exe。
  try {
    if (!app.isPackaged) {
      logger.info('开发模式：跳过开机自启配置');
    } else if (settings.get('autostartInitialized') !== true) {
      autostart.enable();
      settings.set('autostartInitialized', true);
      settings.save();
      logger.info('首次运行：已开启开机自启');
    } else {
      const healed = autostart.heal();
      if (healed && healed.healed) logger.info('自启项指向旧路径，已按当前 exe 自愈');
    }
  } catch (err) {
    logger.error('初始化开机自启失败', err);
  }

  lastOnline = false;
  setTrayStatus(false);
  startStatusTimer();

  // 8. 自启模式：不建窗口，只驻留托盘；点托盘才建窗并 boot
  if (isAutostartLaunch) {
    logger.info('自启模式启动：仅驻留托盘，窗口按需创建');
    return;
  }

  await boot();
}

/* ------------------------------------------------------------------ */
/* 9. 关窗即退出必须被禁用（否则托盘随窗口消失）                          */
/* ------------------------------------------------------------------ */

app.on('window-all-closed', function onWindowAllClosed() {});

/* ------------------------------------------------------------------ */
/* 2. 第二实例：聚焦已有窗口                                             */
/* ------------------------------------------------------------------ */

app.on('second-instance', function onSecondInstance(_event, argv) {
  let resolved = '';
  try {
    const args = Array.isArray(argv) ? argv.slice(1) : [];
    const candidate = args
      .filter(function isPathArg(value) {
        return typeof value === 'string' && value !== '' && value.indexOf('--') !== 0;
      })
      .pop();
    if (candidate) resolved = path.resolve(candidate);
  } catch (err) {
    logger.warn('解析第二实例参数失败：' + errText(err));
  }

  logger.info('收到第二实例启动请求' + (resolved ? '（参数 ' + resolved + '）' : ''));

  setTimeout(function focusExisting() {
    if (!app.isReady() || !closeFlow) return;
    try {
      openConsole();
    } catch (err) {
      logger.error('聚焦已有窗口失败', err);
    }
  }, TIMING.secondInstanceDelayMs);
});

/* ------------------------------------------------------------------ */
/* 13. 退出前清场                                                       */
/* ------------------------------------------------------------------ */

app.on('before-quit', function onBeforeQuit() {
  try {
    if (closeFlow) closeFlow.markQuitting();
  } catch (err) {
    logger.warn('标记退出状态失败：' + errText(err));
  }
  if (statusTimer) {
    clearInterval(statusTimer);
    statusTimer = null;
  }
  if (uiWatchTimer) {
    clearTimeout(uiWatchTimer);
    uiWatchTimer = null;
  }
  if (uiWatcher && typeof uiWatcher.close === 'function') {
    try { uiWatcher.close(); } catch (err) { /* 窗口已关闭，忽略 */ }
    uiWatcher = null;
  }
});

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

app.whenReady().then(function onReady() {
  return init();
}).catch(function onInitFailed(err) {
  logger.error('初始化失败', err);
  try {
    dialog.showErrorBox('SnowLuma 桌面版启动失败', errText(err));
  } catch (ignore) {
    /* 弹窗失败时只能依赖日志 */
  }
  app.exit(1);
});
