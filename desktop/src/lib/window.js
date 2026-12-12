'use strict';

/**
 * 主窗口工厂。
 *
 * 本模块禁止依赖 electron 模块：BrowserWindow / shell / screen 全部由 main.js 注入，
 * 保证该文件能在纯 Node 下被 smoke.mjs 直接 require。
 */

const { WINDOW, COLORS } = require('./constants.js');

const PERSIST_DEBOUNCE_MS = 400;
const WINDOW_TITLE = 'SnowLuma 控制台';
const FALLBACK_OFFLINE_REASON = '未知错误';

/* ------------------------------------------------------------------ */
/* 工具函数                                                            */
/* ------------------------------------------------------------------ */

function toPositiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.round(n);
}

function toInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(n);
}

/** 解析 URL；非法返回 null。 */
function parseUrl(urlString) {
  if (typeof urlString !== 'string' || urlString === '') return null;
  try {
    return new URL(urlString);
  } catch (e) {
    return null;
  }
}

/**
 * 只有 http(s) 才允许交给系统浏览器。
 * file:/ms-settings:/search-ms:/smb: 等协议一旦落到 shell.openExternal 就是原语泄漏。
 */
function isExternalHttpUrl(urlString) {
  const parsed = parseUrl(urlString);
  if (!parsed) return false;
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

/** loopback 的三种写法：内部跳转常在 127.0.0.1 / localhost / ::1 之间互换。 */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.indexOf(hostname) !== -1;
}

/**
 * 同一 scheme + 同一 port + 双方都是 loopback 别名时视为同源。
 * 端口不同（127.0.0.1:5099 vs 127.0.0.1:5100）仍算跨源。
 */
function isLoopbackSameOrigin(target, base) {
  if (target.protocol !== base.protocol) return false;
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
  if (!isLoopbackHost(target.hostname) || !isLoopbackHost(base.hostname)) return false;
  return target.port === base.port;
}

/** 统一路径写法：反斜杠转正斜杠、去掉 file: URL 的前导斜杠、折叠重复分隔符、小写。 */
function normalizeFsPath(value) {
  if (typeof value !== 'string' || value === '') return '';
  let normalized = value.replace(/\\/g, '/');
  normalized = normalized.replace(/^\/+/, '');
  normalized = normalized.replace(/\/{2,}/g, '/');
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, '');
  return normalized.toLowerCase();
}

/** 把 file: URL 归一成可比对的文件路径；非 file: 或解析失败返回 null。 */
function fileUrlToPath(urlString) {
  const parsed = parseUrl(urlString);
  if (!parsed || parsed.protocol !== 'file:') return null;
  let pathname = parsed.pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch (e) {
    /* 非法百分号转义保留原样，只会更不容易命中内部白名单，方向是安全的 */
  }
  return normalizeFsPath(pathname);
}

/**
 * file: 只在命中注入的 splash.html / offline.html 时算站内；
 * 其余 file:（例如 file:///C:/Windows/System32/calc.exe）一律外部，且不会 openExternal。
 */
function isInternalFileUrl(urlString, internalPaths) {
  const targetPath = fileUrlToPath(urlString);
  if (targetPath === '') return false;
  for (let i = 0; i < internalPaths.length; i += 1) {
    const candidate = normalizeFsPath(internalPaths[i]);
    if (candidate !== '' && candidate === targetPath) return true;
  }
  return false;
}

/**
 * 站内判定：
 *  - file: 仅 splash / offline 两个页面；
 *  - http(s) 先做 loopback 归一化，再退化为 origin 严格比较。
 */
function isInternalUrl(targetUrl, baseUrl, internalPaths) {
  const target = parseUrl(targetUrl);
  if (!target) return false;
  if (target.protocol === 'file:') return isInternalFileUrl(targetUrl, internalPaths);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;

  const base = parseUrl(baseUrl);
  if (!base) return false;
  if (isLoopbackSameOrigin(target, base)) return true;
  return target.origin === base.origin;
}

function openExternalSafe(shell, urlString) {
  if (!shell || typeof shell.openExternal !== 'function') return;
  try {
    const result = shell.openExternal(urlString);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (e) {
    /* 打开外部浏览器失败不影响窗口本身 */
  }
}

/** 把窗口矩形夹进 workArea：宽高不超过工作区，x/y 落在工作区内。 */
function clampToWorkArea(rect, workArea) {
  if (!workArea) return rect;
  const width = Math.min(rect.width, workArea.width);
  const height = Math.min(rect.height, workArea.height);
  const maxX = workArea.x + workArea.width - width;
  const maxY = workArea.y + workArea.height - height;
  return {
    x: Math.min(Math.max(rect.x, workArea.x), maxX),
    y: Math.min(Math.max(rect.y, workArea.y), maxY),
    width,
    height,
  };
}

/**
 * 依据持久化的 bounds 计算初始矩形；bounds 为空时退回 WINDOW 默认尺寸且不带坐标。
 */
function resolveInitialRect(bounds, screen) {
  const usable = bounds && typeof bounds === 'object'
    && Number.isFinite(Number(bounds.width)) && Number(bounds.width) > 0
    && Number.isFinite(Number(bounds.height)) && Number(bounds.height) > 0;

  if (!usable) {
    return {
      x: null,
      y: null,
      width: WINDOW.width,
      height: WINDOW.height,
      hasPosition: false,
    };
  }

  const rect = {
    x: toInt(bounds.x, 0),
    y: toInt(bounds.y, 0),
    width: toPositiveInt(bounds.width, WINDOW.width),
    height: toPositiveInt(bounds.height, WINDOW.height),
  };

  let finalRect = rect;
  if (screen && typeof screen.getDisplayMatching === 'function') {
    try {
      const display = screen.getDisplayMatching(rect);
      if (display && display.workArea) finalRect = clampToWorkArea(rect, display.workArea);
    } catch (e) {
      /* 屏幕信息不可用时保留原矩形，总比窗口不出现强 */
    }
  }

  return {
    x: finalRect.x,
    y: finalRect.y,
    width: finalRect.width,
    height: finalRect.height,
    hasPosition: true,
  };
}

function buildReasonScript(reason) {
  const raw = reason === undefined || reason === null ? '' : String(reason);
  const text = raw === '' ? FALLBACK_OFFLINE_REASON : raw;
  // JSON.stringify 负责转义引号/换行/反斜杠，杜绝把外部文本拼进脚本造成注入
  return '(function () {\n'
    + '  var el = document.getElementById("reason");\n'
    + '  if (el) { el.textContent = ' + JSON.stringify(text) + '; }\n'
    + '})();';
}

/* ------------------------------------------------------------------ */
/* 窗口行为装配                                                        */
/* ------------------------------------------------------------------ */

function attachNavigationPolicy(win, shell, baseUrl, internalPaths) {
  const webContents = win.webContents;
  if (!webContents || typeof webContents.on !== 'function') return;

  const allowedInternal = Array.isArray(internalPaths) ? internalPaths : [];

  const guard = function guardNavigation(event, url) {
    const target = typeof url === 'string' ? url : (event && event.url);
    if (typeof target !== 'string' || target === '') return;
    if (isInternalUrl(target, baseUrl, allowedInternal)) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    // 跨源一律拦下；只有 http(s) 才交给系统浏览器，其余协议直接丢弃
    if (isExternalHttpUrl(target)) {
      openExternalSafe(shell, target);
    } else {
      console.warn('[window] 已拦截非 http(s) 导航：' + target);
    }
  };

  webContents.on('will-navigate', guard);
  webContents.on('will-redirect', guard);

  if (typeof webContents.setWindowOpenHandler === 'function') {
    webContents.setWindowOpenHandler(function handleWindowOpen(details) {
      const target = details && details.url;
      if (typeof target === 'string' && isExternalHttpUrl(target)) {
        openExternalSafe(shell, target);
      }
      return { action: 'deny' };
    });
  }

  webContents.on('will-attach-webview', function blockWebview(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
  });
}

function attachStatePersistence(win, settings) {
  if (!settings || typeof settings.set !== 'function') return;

  const persist = function persist() {
    if (win.isDestroyed()) return;
    try {
      // getNormalBounds：还原态尺寸，不会把最大化尺寸写进去
      const rect = win.getNormalBounds();
      if (!rect) return;
      settings.set('windowBounds', {
        x: toInt(rect.x, 0),
        y: toInt(rect.y, 0),
        width: toPositiveInt(rect.width, WINDOW.width),
        height: toPositiveInt(rect.height, WINDOW.height),
      });
      if (typeof settings.save === 'function') settings.save();
    } catch (e) {
      /* 持久化失败不能影响窗口 */
    }
  };

  let timer = null;
  const schedule = function schedulePersist() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function onPersistTick() {
      timer = null;
      persist();
    }, PERSIST_DEBOUNCE_MS);
  };

  win.on('resize', schedule);
  win.on('move', schedule);

  const persistMaximized = function persistMaximized(value) {
    if (win.isDestroyed()) return;
    try {
      settings.set('wasMaximized', value);
      if (typeof settings.save === 'function') settings.save();
    } catch (e) {
      /* 同上 */
    }
  };

  win.on('maximize', function onMaximize() { persistMaximized(true); });
  win.on('unmaximize', function onUnmaximize() { persistMaximized(false); });

  // 只清防抖定时器；close 事件由 close-flow.js 全权负责，这里绝不介入
  win.on('closed', function onClosed() {
    if (timer) clearTimeout(timer);
    timer = null;
  });
}

function attachReadyToShow(win, shouldMaximize) {
  win.once('ready-to-show', function onReadyToShow() {
    if (win.isDestroyed()) return;
    if (shouldMaximize) win.maximize();
    win.show();
  });
}

function attachMethods(win, deps) {
  const baseUrl = deps.baseUrl;
  const splashPath = deps.splashPath;
  const offlinePath = deps.offlinePath;

  win.loadSplash = function loadSplash() {
    if (win.isDestroyed()) return Promise.resolve();
    try {
      return Promise.resolve(win.loadFile(splashPath)).catch(function ignore() {});
    } catch (e) {
      return Promise.resolve();
    }
  };

  win.loadApp = function loadApp() {
    if (win.isDestroyed()) return Promise.resolve();
    try {
      return Promise.resolve(win.loadURL(baseUrl)).catch(function ignore() {});
    } catch (e) {
      return Promise.resolve();
    }
  };

  win.showOffline = function showOffline(reason) {
    if (win.isDestroyed()) return Promise.resolve(false);
    const webContents = win.webContents;
    if (!webContents || webContents.isDestroyed()) return Promise.resolve(false);

    const script = buildReasonScript(reason);
    let settle = null;

    const applied = new Promise(function executor(resolve) {
      let done = false;
      const finish = function finish(value) {
        if (done) return;
        done = true;
        webContents.removeListener('did-finish-load', onFinish);
        resolve(value);
      };
      const onFinish = function onFinish() {
        if (win.isDestroyed() || webContents.isDestroyed()) {
          finish(false);
          return;
        }
        try {
          Promise.resolve(webContents.executeJavaScript(script, true)).then(
            function ok() { finish(true); },
            function failed() { finish(false); }
          );
        } catch (e) {
          finish(false);
        }
      };
      settle = finish;
      webContents.once('did-finish-load', onFinish);
    });

    let loaded;
    try {
      loaded = Promise.resolve(win.loadFile(offlinePath));
    } catch (e) {
      loaded = Promise.reject(e);
    }
    loaded.catch(function onLoadFailed() {
      if (settle) settle(false);
    });

    return applied;
  };
}

/* ------------------------------------------------------------------ */
/* 工厂                                                                */
/* ------------------------------------------------------------------ */

/**
 * @param {object} deps
 * @param {Function} deps.BrowserWindow  Electron BrowserWindow 构造器
 * @param {object} deps.shell            Electron shell
 * @param {object} deps.screen           Electron screen
 * @param {string} deps.iconPath         图标路径
 * @param {object|null} deps.bounds      持久化窗口矩形 {x,y,width,height}
 * @param {boolean} deps.wasMaximized    上次退出时是否最大化
 * @param {object} deps.settings         createSettings() 返回值
 * @param {string} deps.baseUrl          机器人 WebUI 地址
 * @param {string} deps.splashPath       splash.html 绝对路径
 * @param {string} deps.offlinePath      offline.html 绝对路径
 * @returns {object} BrowserWindow 实例（额外挂载 loadApp/showOffline/loadSplash）
 */
function createWindow(deps) {
  const options = deps || {};
  const BrowserWindow = options.BrowserWindow;

  if (typeof BrowserWindow !== 'function') {
    throw new TypeError('createWindow: deps.BrowserWindow 必须是 BrowserWindow 构造器');
  }

  const rect = resolveInitialRect(options.bounds, options.screen);

  const windowOptions = {
    width: rect.width,
    height: rect.height,
    minWidth: WINDOW.minWidth,
    minHeight: WINDOW.minHeight,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: typeof options.bgColor === 'string' && options.bgColor ? options.bgColor : COLORS.bg,
    title: WINDOW_TITLE,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  };

  if (options.iconPath) windowOptions.icon = options.iconPath;
  if (rect.hasPosition) {
    windowOptions.x = rect.x;
    windowOptions.y = rect.y;
  }

  const win = new BrowserWindow(windowOptions);

  attachNavigationPolicy(win, options.shell, options.baseUrl, [options.splashPath, options.offlinePath]);
  attachStatePersistence(win, options.settings);
  attachReadyToShow(win, options.wasMaximized === true);
  attachMethods(win, options);

  return win;
}

module.exports = { createWindow };
