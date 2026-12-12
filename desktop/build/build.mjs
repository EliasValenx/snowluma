#!/usr/bin/env node
/**
 * SnowLuma Desktop — 打包脚本（计划 §6.3 M11）
 *
 * 用法：node build/build.mjs
 *
 * 只用 Node 内置模块 + @electron/packager 的 JS API（不走 CLI，避免引号地狱）。
 * 打包后会做产物瘦身，但**绝不**删除 vk_swiftshader / libEGL / libGLESv2 /
 * d3dcompiler_47 —— 远程桌面或无 GPU 环境缺这些会白屏。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import packagerDefault from '@electron/packager';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');

// —— 计划 §6.3 M11 固定参数 ——
const APP_NAME = 'SnowLuma Desktop';
const EXECUTABLE_NAME = 'SnowLumaDesktop';
const ELECTRON_VERSION = '45.1.0';
const APP_VERSION = '2.4.2';
const OUT_DIR = 'dist';
const ICON_REL = 'build/icon.ico';

// 产物目录名由 packager 生成：<name>-<platform>-<arch>
const PRODUCT_DIR_NAME = `${APP_NAME}-win32-x64`;
const PRODUCT_DIR = path.join(PROJECT_ROOT, OUT_DIR, PRODUCT_DIR_NAME);

// locales 白名单
const KEEP_LOCALES = new Set(['en-US.pak', 'zh-CN.pak']);

// 必须存在的图形层文件（只做存在性校验与提示，永不删除）
const MUST_KEEP_FILES = [
  'libEGL.dll',
  'libGLESv2.dll',
  'd3dcompiler_47.dll',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
];

const log = (msg) => console.log(`[build] ${msg}`);
const warn = (msg) => console.log(`[build][warn] ${msg}`);

function toMB(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 递归统计目录体积（跳过符号链接，容忍读不到的文件） */
function dirSizeBytes(root) {
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      let entries = [];
      try {
        entries = fs.readdirSync(current);
      } catch {
        continue;
      }
      for (const entry of entries) stack.push(path.join(current, entry));
    } else if (stat.isFile()) {
      total += stat.size;
    }
  }
  return total;
}

function fileSizeOrNull(target) {
  try {
    const stat = fs.statSync(target);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

/** 删除单个文件/目录（不存在则静默跳过） */
function removeIfExists(target) {
  if (!fs.existsSync(target)) {
    log(`跳过（不存在）: ${path.relative(PROJECT_ROOT, target)}`);
    return false;
  }
  try {
    fs.rmSync(target, { recursive: true, force: true });
    log(`已删除: ${path.relative(PROJECT_ROOT, target)}`);
    return true;
  } catch (err) {
    warn(`删除失败 ${path.relative(PROJECT_ROOT, target)}: ${err.message}`);
    return false;
  }
}

/**
 * 解析 packager 打包函数。
 * 首选默认导出（CJS 互操作后 module.exports 即函数）；
 * 兜底用命名导出 packager / 再兜底取 default.default。
 */
async function resolvePackager() {
  if (typeof packagerDefault === 'function') return packagerDefault;
  const mod = await import('@electron/packager');
  if (typeof mod.packager === 'function') return mod.packager;
  if (typeof mod.default === 'function') return mod.default;
  if (mod.default && typeof mod.default.default === 'function') return mod.default.default;
  throw new Error('无法从 @electron/packager 解析出打包函数（默认导出与命名导出均不可用）');
}

/** 产物瘦身：删多余文件、精简 locales，图形层文件一律保留 */
function postProcess(appDir) {
  log('— 产物后处理开始 —');

  // 1) 删除 packager 自带的空白应用壳
  removeIfExists(path.join(appDir, 'resources', 'default_app.asar'));

  // 2) 删除 Chromium 许可证全文（体积大头，非运行必需）
  removeIfExists(path.join(appDir, 'LICENSES.chromium.html'));
  removeIfExists(path.join(appDir, 'resources', 'LICENSES.chromium.html'));

  // 3) 精简 locales，只留 en-US / zh-CN
  const localesDir = path.join(appDir, 'locales');
  if (fs.existsSync(localesDir)) {
    let kept = 0;
    let removed = 0;
    for (const entry of fs.readdirSync(localesDir)) {
      if (KEEP_LOCALES.has(entry)) {
        kept += 1;
        continue;
      }
      try {
        fs.rmSync(path.join(localesDir, entry), { recursive: true, force: true });
        removed += 1;
      } catch (err) {
        warn(`locales/${entry} 删除失败: ${err.message}`);
      }
    }
    log(`locales 精简完成：保留 ${kept} 个，删除 ${removed} 个`);
  } else {
    log('跳过（无 locales 目录）: locales');
  }

  // 4) 图形层文件：只校验，不删除
  const missing = MUST_KEEP_FILES.filter((name) => !fs.existsSync(path.join(appDir, name)));
  if (missing.length > 0) {
    warn(`以下图形层文件缺失（RDP/无 GPU 环境可能白屏）: ${missing.join(', ')}`);
  } else {
    log(`图形层文件完整保留: ${MUST_KEEP_FILES.join(', ')}`);
  }

  log('— 产物后处理结束 —');
}

function report(appDir) {
  const exePath = path.join(appDir, `${EXECUTABLE_NAME}.exe`);
  const asarPath = path.join(appDir, 'resources', 'app.asar');
  const resourceIcon = path.join(appDir, 'resources', 'icon.ico');

  const exeExists = fs.existsSync(exePath);
  const asarSize = fileSizeOrNull(asarPath);
  const totalBytes = fs.existsSync(appDir) ? dirSizeBytes(appDir) : 0;

  console.log('');
  console.log('===== 打包结果 =====');
  console.log(`产物路径            : ${appDir}`);
  console.log(`${EXECUTABLE_NAME}.exe : ${exeExists ? '存在' : '缺失 ✗'}`);
  console.log(
    `resources/app.asar  : ${asarSize === null ? '缺失 ✗' : `${asarSize} 字节 (${toMB(asarSize)})`}`,
  );
  console.log(`resources/icon.ico  : ${fs.existsSync(resourceIcon) ? '存在' : '缺失 ✗'}`);
  console.log(`目录总体积          : ${toMB(totalBytes)}`);
  console.log('====================');
  console.log('');
}

/**
 * 找本机已缓存的 electron zip 所在目录（@electron/get 的 Cache/<hash>/ 下就放着完整的 zip）。
 * 找到时交给 packager 的 electronZipDir，可完全跳过联网下载 —— 国内网络下这能救命。
 * 也支持用 ELECTRON_ZIP_DIR 显式指定。
 */
function resolveLocalZipDir(version) {
  const explicit = process.env.ELECTRON_ZIP_DIR;
  if (explicit && fs.existsSync(explicit)) return explicit;

  const cacheRoot = path.join(process.env.LOCALAPPDATA || '', 'electron', 'Cache');
  if (!cacheRoot || !fs.existsSync(cacheRoot)) return null;

  const zipName = `electron-v${version}-win32-x64.zip`;
  let entries = [];
  try {
    entries = fs.readdirSync(cacheRoot);
  } catch (err) {
    return null;
  }
  for (const name of entries) {
    const dir = path.join(cacheRoot, name);
    try {
      if (fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, zipName))) return dir;
    } catch (err) {
      /* 单个缓存目录不可读时忽略 */
    }
  }
  return null;
}

async function main() {
  // packager 的 icon / extraResource 相对 cwd 解析，统一切到工程根
  process.chdir(PROJECT_ROOT);

  if (!fs.existsSync(path.join(PROJECT_ROOT, ICON_REL))) {
    warn(`未找到 ${ICON_REL}，请先执行 node build/make-icon.mjs（否则 rcedit 可能失败）`);
  }

  const packager = await resolvePackager();

  log(`开始打包 ${APP_NAME} v${APP_VERSION} (electron ${ELECTRON_VERSION}, win32-x64)`);

  // 离线优先：本机 @electron/get 缓存里已有对应 zip 时直接用，避免因 GitHub 不可达导致打包失败
  const zipDir = resolveLocalZipDir(ELECTRON_VERSION);
  if (zipDir) {
    log(`使用本地 electron 包：${zipDir}（跳过下载）`);
  } else {
    log('未找到本地 electron 包，回退到在线下载');
  }

  let appPaths;
  try {
    appPaths = await packager({
      dir: '.',
      out: OUT_DIR,
      electronZipDir: zipDir || undefined,
      overwrite: true,
      platform: 'win32',
      arch: 'x64',
      electronVersion: ELECTRON_VERSION,
      name: APP_NAME,
      executableName: EXECUTABLE_NAME,
      appVersion: APP_VERSION,
      asar: true,
      prune: true,
      icon: ICON_REL,
      extraResource: [ICON_REL, 'build/launch-hidden.vbs'],
      ignore: [/^\/dist/, /^\/build/, /^\/scripts/],
      win32metadata: {
        CompanyName: 'SnowLuma',
        FileDescription: 'SnowLuma 桌面版',
        ProductName: 'SnowLuma Desktop',
      },
    });
  } catch (err) {
    console.error('');
    console.error('[build] 打包失败:', err && err.message ? err.message : err);
    if (err && err.stack) console.error(err.stack);
    console.error('');
    console.error('[build] 排查顺序（计划 §9.1 / §9.3）：');
    console.error('  1) Electron 下载失败 → 设 ELECTRON_MIRROR 或换 npmmirror 镜像后重试');
    console.error('  2) rcedit 被安全软件拦截 → 降级为不嵌 exe 图标（窗口图标 + 快捷方式图标兜底）');
    console.error('  3) npm 完全不可用 → §9.3 手工解压 electron 缓存 zip，放 resources/app/ 免 asar');
    process.exit(1);
  }

  const appDir = Array.isArray(appPaths) && appPaths.length > 0 ? appPaths[0] : PRODUCT_DIR;
  log(`packager 输出: ${appDir}`);

  if (!fs.existsSync(appDir)) {
    console.error(`[build] 产物目录不存在: ${appDir}`);
    process.exit(1);
  }

  postProcess(appDir);
  report(appDir);

  const exeOk = fs.existsSync(path.join(appDir, `${EXECUTABLE_NAME}.exe`));
  process.exit(exeOk ? 0 : 1);
}

// 直接执行（node build/build.mjs）时才真正打包；被 import 时只暴露纯函数便于自检
const INVOKED_DIRECTLY =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (INVOKED_DIRECTLY) {
  main().catch((err) => {
    console.error('[build] 未捕获错误:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

export { postProcess, report, dirSizeBytes };
