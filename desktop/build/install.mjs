#!/usr/bin/env node
/**
 * SnowLuma Desktop — 本地安装脚本
 *
 * 便携式安装：把打包产物装进 SnowLuma 本体目录下的 Desktop\，
 * 使「SnowLuma-v2.4.2-win-x64」这一个文件夹就是完整程序（机器人 + 桌面 GUI），
 * 整个文件夹可以随意搬移 / 改名 / 拷到别的电脑。
 *
 * 用法：
 *   node build/install.mjs --dry-run   只打印计划动作，不落盘、不杀进程
 *   node build/install.mjs             真跑：结束旧进程 → 复制产物 → 建 3 个快捷方式 → 旧目录改名备份
 *
 * 只调用 taskkill 与 powershell.exe（WScript.Shell COM 建 .lnk）。
 * 不写注册表：开机自启由应用自身调用 Electron API 完成。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');

const DRY_RUN = process.argv.includes('--dry-run');

const SRC_DIR = path.join(PROJECT_ROOT, 'dist', 'SnowLuma Desktop-win32-x64');
const EXE_NAME = 'SnowLumaDesktop.exe';
const PROCESS_NAME = 'SnowLumaDesktop.exe';

const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const ROAMING_APP_DATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const USER_PROFILE = process.env.USERPROFILE || os.homedir();

/** SnowLuma 本体目录 —— 这就是「安装目录的父级」，可用 SNOWLUMA_ROOT 覆盖 */
const APP_ROOT =
  process.env.SNOWLUMA_ROOT || path.join(USER_PROFILE, 'Desktop', 'SnowLuma-v2.4.2-win-x64');

/** 壳装进本体目录下的 Desktop\，与 node.exe / index.mjs 平级 */
const INSTALL_DIR = path.join(APP_ROOT, 'Desktop');
const EXE_PATH = path.join(INSTALL_DIR, EXE_NAME);

/** 旧的「Programs」安装位置（上一版遗留），安装成功后改名备份，不直接删 */
const LEGACY_INSTALL_DIR = path.join(LOCAL_APP_DATA, 'Programs', 'SnowLumaDesktop');
const LEGACY_BACKUP_DIR = path.join(LOCAL_APP_DATA, 'Programs', 'SnowLumaDesktop.bak');

const SHORTCUT_NAME = 'SnowLuma 桌面版.lnk';
const SHORTCUT_DESCRIPTION = 'SnowLuma 桌面版';
const DESKTOP_LNK = path.join(USER_PROFILE, 'Desktop', SHORTCUT_NAME);
const START_MENU_LNK = path.join(ROAMING_APP_DATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', SHORTCUT_NAME);
/** 本体目录根下的入口，方便「打开这个文件夹就能看到启动器」 */
const ROOT_LNK = path.join(APP_ROOT, '打开桌面版.lnk');

/** exe 体积下限：Electron 45 的 exe 约 238MB，低于 200MB 说明产物不完整 */
const MIN_EXE_BYTES = 200 * 1024 * 1024;

const log = (msg) => console.log(`[install] ${msg}`);
const warn = (msg) => console.log(`[install][warn] ${msg}`);

function fail(message) {
  console.error(`[install][error] ${message}`);
  process.exit(1);
}

/** PowerShell 双引号字符串转义：反引号、双引号、美元符号 */
function psEscape(value) {
  return String(value).replace(/`/g, '``').replace(/"/g, '`"').replace(/\$/g, '`$');
}

/** 生成 PowerShell 双引号包裹的路径字面量 */
function psString(value) {
  return `"${psEscape(value)}"`;
}

/** 组一条 WScript.Shell 建快捷方式的 PowerShell 脚本（分号连接，单行传入 -Command） */
function buildShortcutScript(lnkPath, targetPath, workingDir, iconLocation, description) {
  return [
    "$ErrorActionPreference = 'Stop'",
    'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }',
    '$W = New-Object -ComObject WScript.Shell',
    `$s = $W.CreateShortcut(${psString(lnkPath)})`,
    `$s.TargetPath = ${psString(targetPath)}`,
    `$s.WorkingDirectory = ${psString(workingDir)}`,
    `$s.IconLocation = ${psString(iconLocation)}`,
    `$s.Description = ${psString(description)}`,
    '$s.Save()',
  ].join('; ');
}

function runPowerShell(script) {
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
}

/** 结束旧进程；任何错误一律吞掉（没在跑、无权限、taskkill 不存在都无所谓） */
function killExistingProcess() {
  try {
    execFileSync('taskkill', ['/IM', PROCESS_NAME, '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    log(`已结束旧进程: ${PROCESS_NAME}`);
  } catch {
    log(`旧进程未在运行（或无法结束），继续: ${PROCESS_NAME}`);
  }
}

function createShortcut(lnkPath, label) {
  fs.mkdirSync(path.dirname(lnkPath), { recursive: true });
  const script = (target) =>
    buildShortcutScript(target, EXE_PATH, INSTALL_DIR, `${EXE_PATH},0`, SHORTCUT_DESCRIPTION);

  try {
    runPowerShell(script(lnkPath));
    log(`已创建${label}: ${lnkPath}`);
    return true;
  } catch (err) {
    // 已存在的 .lnk 可能被系统/安全策略禁止就地覆盖：先建临时文件，再替换过去
    const tmpPath = lnkPath.replace(/\.lnk$/i, `-${Date.now()}.tmp.lnk`);
    try {
      runPowerShell(script(tmpPath));
    } catch (err2) {
      console.error('');
      console.error(`[install][error] 创建${label}失败: ${lnkPath}`);
      if (err2 && err2.stderr) {
        console.error('[install][error] powershell stderr:');
        console.error(String(err2.stderr).trim());
      }
      process.exit(1);
    }

    try {
      fs.rmSync(lnkPath, { force: true });
    } catch {
      /* 删不掉就尝试直接改名覆盖，Windows 上会失败，后面统一提示 */
    }
    try {
      fs.renameSync(tmpPath, lnkPath);
      log(`已重建${label}: ${lnkPath}`);
      return true;
    } catch (err3) {
      warn(`无法覆盖已有快捷方式（${lnkPath}），已在同目录生成替代文件：${tmpPath}`);
      warn(`请手动删除旧文件后把「${path.basename(tmpPath)}」改名为「${path.basename(lnkPath)}」`);
      return false;
    }
  }
}

function printPlan() {
  console.log('');
  console.log('===== 安装计划（dry-run，未落盘）=====');
  console.log(`源目录        : ${SRC_DIR}`);
  console.log(`SnowLuma 本体 : ${APP_ROOT}`);
  console.log(`壳安装目录    : ${INSTALL_DIR}`);
  console.log(`可执行文件    : ${EXE_PATH}`);
  console.log(`用户数据目录  : ${path.join(INSTALL_DIR, 'data')}（便携，随文件夹走）`);
  console.log('');
  console.log('[1] 结束旧进程: taskkill /IM SnowLumaDesktop.exe /F（忽略所有错误）');
  console.log(`[2] fs.cp 递归复制: ${SRC_DIR}${path.sep}* → ${INSTALL_DIR}${path.sep}（overwrite:true）`);
  console.log(`[3] 校验 ${EXE_NAME} 体积 > 200MB（否则视为产物不完整并中止）`);
  console.log('[4] powershell.exe -NoProfile -NonInteractive -Command <WScript.Shell COM> 建 3 个快捷方式');
  console.log(`      桌面            : ${DESKTOP_LNK}`);
  console.log(`      开始菜单        : ${START_MENU_LNK}`);
  console.log(`      本体目录入口    : ${ROOT_LNK}`);
  console.log(`      TargetPath      = ${EXE_PATH}`);
  console.log(`      WorkingDirectory= ${INSTALL_DIR}`);
  console.log(`      IconLocation    = ${EXE_PATH},0`);
  console.log(`[5] 旧安装目录 ${LEGACY_INSTALL_DIR}`);
  console.log(`      → 若存在则改名为 ${LEGACY_BACKUP_DIR}（不直接删除，确认无误后可手动删）`);
  console.log('[6] 不写注册表（自启由应用自身调 Electron API）');
  console.log('======================================');
  console.log('');
}

function printResult() {
  const desktopExists = fs.existsSync(DESKTOP_LNK);
  const startMenuExists = fs.existsSync(START_MENU_LNK);
  const rootLnkExists = fs.existsSync(ROOT_LNK);
  const exeExists = fs.existsSync(EXE_PATH);
  const legacyExists = fs.existsSync(LEGACY_INSTALL_DIR);

  console.log('');
  console.log('===== 安装结果 =====');
  console.log(`SnowLuma 本体   : ${APP_ROOT}`);
  console.log(`壳安装目录      : ${INSTALL_DIR}`);
  console.log(`exe 路径        : ${EXE_PATH} (${exeExists ? '存在' : '缺失 ✗'})`);
  console.log(`桌面快捷方式    : ${DESKTOP_LNK} (${desktopExists ? '存在' : '缺失 ✗'})`);
  console.log(`开始菜单快捷方式: ${START_MENU_LNK} (${startMenuExists ? '存在' : '缺失 ✗'})`);
  console.log(`本体目录入口    : ${ROOT_LNK} (${rootLnkExists ? '存在' : '缺失 ✗'})`);
  console.log(`旧目录残留      : ${legacyExists ? LEGACY_INSTALL_DIR + '（仍存在）' : LEGACY_BACKUP_DIR + '（已改名备份）'}`);
  console.log('====================');
  console.log('');

  if (!exeExists || !desktopExists || !startMenuExists || !rootLnkExists) process.exit(1);
}

/** 旧的 Programs 安装目录：改名备份而不是直接删，便于立刻回滚 */
async function retireLegacyInstall() {
  if (path.resolve(LEGACY_INSTALL_DIR) === path.resolve(INSTALL_DIR)) return;
  if (!fs.existsSync(LEGACY_INSTALL_DIR)) {
    log('旧安装目录不存在，无需处理');
    return;
  }
  try {
    if (fs.existsSync(LEGACY_BACKUP_DIR)) {
      await fsp.rm(LEGACY_BACKUP_DIR, { recursive: true, force: true });
    }
    await fsp.rename(LEGACY_INSTALL_DIR, LEGACY_BACKUP_DIR);
    log(`旧安装目录已改名为备份: ${LEGACY_BACKUP_DIR}`);
    log('确认新版运行正常后，可手动删除该备份以回收约 308MB');
  } catch (err) {
    warn(`旧安装目录改名失败（可稍后手动处理）: ${err && err.message ? err.message : err}`);
  }
}

async function main() {
  log(DRY_RUN ? '模式: --dry-run（只打印计划，不落盘）' : '模式: 真跑安装');

  const srcExists = fs.existsSync(SRC_DIR);
  if (!srcExists) {
    const msg = `未找到打包产物目录: ${SRC_DIR}（先执行 node build/build.mjs）`;
    if (DRY_RUN) {
      warn(msg);
    } else {
      fail(msg);
    }
  } else if (!fs.existsSync(path.join(SRC_DIR, EXE_NAME))) {
    const msg = `产物目录缺少 ${EXE_NAME}: ${SRC_DIR}`;
    if (DRY_RUN) {
      warn(msg);
    } else {
      fail(msg);
    }
  }

  if (DRY_RUN) {
    printPlan();
    return;
  }

  if (!fs.existsSync(APP_ROOT)) {
    fail(`SnowLuma 本体目录不存在: ${APP_ROOT}（请确认路径，或用 SNOWLUMA_ROOT 指定）`);
  }

  // 1) 结束旧进程
  killExistingProcess();

  // 2) 复制产物到 <APP_ROOT>\Desktop\
  await fsp.mkdir(INSTALL_DIR, { recursive: true });
  log(`复制 ${SRC_DIR} → ${INSTALL_DIR}`);
  await fsp.cp(SRC_DIR, INSTALL_DIR, { recursive: true, force: true, overwrite: true });
  log('复制完成');

  // 3) 校验 exe 完整性
  const exeSize = fs.existsSync(EXE_PATH) ? fs.statSync(EXE_PATH).size : 0;
  if (exeSize < MIN_EXE_BYTES) {
    fail(`${EXE_NAME} 体积异常（${(exeSize / 1048576).toFixed(1)} MB < 200 MB），产物可能不完整，已中止`);
  }
  log(`exe 校验通过：${(exeSize / 1048576).toFixed(1)} MB`);

  // 4) 三个快捷方式
  createShortcut(DESKTOP_LNK, '桌面快捷方式');
  createShortcut(START_MENU_LNK, '开始菜单快捷方式');
  createShortcut(ROOT_LNK, '本体目录入口');

  // 5) 旧安装目录改名备份
  await retireLegacyInstall();

  // 6) 汇总
  printResult();
}

// 直接执行（node build/install.mjs）时才安装；被 import 时只暴露纯函数便于自检
const INVOKED_DIRECTLY =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (INVOKED_DIRECTLY) {
  main().catch((err) => {
    console.error('[install] 未捕获错误:', err && err.stack ? err.stack : err);
    process.exit(1);
  });
}

export { buildShortcutScript, runPowerShell, psString };
