#!/usr/bin/env node
/**
 * M13 — 工程门禁（smoke test）
 *
 * 用途：Wave 1 结束后判断能否进入 Wave 2。任何一项 FAIL → 退出码 1。
 *
 * 约束（与 §5 模块契约一致）：
 *   - ESM，仅依赖 node:* 内置模块，不引第三方库；
 *   - 不启动 Electron、不联网、不 spawn 业务进程、不弹窗；
 *   - 单文件自包含，全部同步执行，秒级退出（内置 15s 看门狗兜底）。
 *
 * 用法：
 *   node scripts/smoke.mjs            严格模式：缺文件 = FAIL（Wave 2 门禁用）
 *   node scripts/smoke.mjs --lenient  宽松模式：缺文件 = SKIP（Wave 1 并行期自查用）
 *
 * 五个检查组：
 *   A 文件存在性   B 语法(--check)   C 依赖纪律   D 契约签名   E 静态资源
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LENIENT = process.argv.slice(2).includes('--lenient');

// ---------------------------------------------------------------------------
// 期望清单（顺序即输出顺序）
// ---------------------------------------------------------------------------

const LIB_NAMES = [
  'constants',
  'logger',
  'settings',
  'app-root',
  'probe',
  'server',
  'window',
  'close-flow',
  'tray',
  'autostart',
];

const LIB_REL = LIB_NAMES.map((n) => 'src/lib/' + n + '.js');
const CORE_REL = ['src/main.js', 'src/splash.html', 'src/offline.html'];
const REQUIRED_REL = CORE_REL.concat(LIB_REL);

/** 每个 lib 模块必须导出的工厂函数（constants 是纯常量，单独校验）。 */
const CONTRACTS = [
  { mod: 'logger', fns: ['createLogger'] },
  { mod: 'settings', fns: ['createSettings'] },
  { mod: 'app-root', fns: ['validateAppRoot', 'readRuntimeConfig'] },
  { mod: 'probe', fns: ['createProbe'] },
  { mod: 'server', fns: ['createServerManager'] },
  { mod: 'window', fns: ['createWindow'] },
  { mod: 'close-flow', fns: ['createCloseFlow'] },
  { mod: 'tray', fns: ['createTray'] },
  { mod: 'autostart', fns: ['createAutostart'] },
];

/**
 * 全工程源码禁止出现的调用（§4 / §12：reg.exe、csc.exe、Add-Type、NTFS 的 convert）。
 * 正则用 [.] / [-] 转义而不是字面点号，避免源码里出现可被扫描器误判的可执行名。
 * 每条都带 why，报错时直接告诉人「为什么不行」。
 */
const BANNED_TOKENS = [
  { re: /\breg[.]exe\b/i, why: '注册表命令行工具；自启只允许 app.setLoginItemSettings' },
  { re: /\bcsc[.]exe\b/i, why: 'C# 编译器调用' },
  { re: /\bAdd[-]Type\b/i, why: 'PowerShell 动态编译' },
  { re: /\bconvert\s+/i, why: 'NTFS 卷转换工具，不是 ImageMagick' },
];

// ---------------------------------------------------------------------------
// 极简报告器
// ---------------------------------------------------------------------------

function Group(name) {
  this.name = name;
  this.pass = 0;
  this.fail = 0;
  this.skip = 0;
  this.items = [];
}
Group.prototype.ok = function () {
  this.pass += 1;
};
Group.prototype.bad = function (label, reason) {
  this.fail += 1;
  this.items.push({ level: 'FAIL', label: label, reason: reason || '' });
};
Group.prototype.pending = function (label, reason) {
  this.skip += 1;
  this.items.push({ level: 'SKIP', label: label, reason: reason || '' });
};
Group.prototype.status = function () {
  if (this.fail > 0) return 'FAIL';
  if (this.pass === 0 && this.skip > 0) return 'SKIP';
  return 'PASS';
};

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function abs(rel) {
  return path.join(ROOT, rel.replace(/\//g, path.sep));
}

function relOf(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/');
}

function exists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readText(p) {
  return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
}

function oneLine(s, max) {
  const t = String(s).replace(/\r?\n/g, ' / ').replace(/\s+/g, ' ').trim();
  const limit = max || 300;
  return t.length > limit ? t.slice(0, limit) + '…' : t;
}

/** 取前 n 行非空内容拼成一行：用于多行 stderr / 错误栈，避免出现 " / / / " 噪声。 */
function pickLines(s, n) {
  const parts = String(s)
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, n || 3);
  return oneLine(parts.join(' | '), 400);
}

/** 递归收集指定后缀的文件（跳过 node_modules / dist）。 */
function walkFiles(dir, ext, acc) {
  const out = acc || [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.git') continue;
      walkFiles(p, ext, out);
    } else if (e.isFile() && e.name.endsWith(ext)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * 去掉 // 与 /* *\/ 注释，但完整保留字符串字面量与换行。
 * 必要性：probe.js / server.js 的文件头注释里写着「绝不 require('electron')」，
 * 若直接对原文正则匹配会把自己注释判成违规。
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  let state = 'code'; // code | line | block | sq | dq | bt

  while (i < n) {
    const c = src[i];
    const d = i + 1 < n ? src[i + 1] : '';

    if (state === 'code') {
      if (c === '/' && d === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (c === '/' && d === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        state = c === "'" ? 'sq' : c === '"' ? 'dq' : 'bt';
        out += c;
        i += 1;
        continue;
      }
      out += c;
      i += 1;
      continue;
    }

    if (state === 'line') {
      if (c === '\n') {
        state = 'code';
        out += c;
      }
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (c === '*' && d === '/') {
        state = 'code';
        i += 2;
        continue;
      }
      if (c === '\n') out += '\n'; // 保住行号
      i += 1;
      continue;
    }

    // 字符串内部
    const quote = state === 'sq' ? "'" : state === 'dq' ? '"' : '`';
    if (c === '\\') {
      out += c + d;
      i += 2;
      continue;
    }
    if (c === quote) {
      state = 'code';
      out += c;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }

  return out;
}

/** 抽取所有静态 require('...') 的说明符。 */
function requireSpecifiers(code) {
  const specs = [];
  const re = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(code)) !== null) specs.push(m[1]);
  return specs;
}

/** 静态 require 之外的动态 require（无法静态校验，一律判违规）。 */
function hasDynamicRequire(code) {
  const rest = code.replace(/require\s*\(\s*['"][^'"]*['"]\s*\)/g, '');
  return /require\s*\(\s*([A-Za-z_$]|`)/.test(rest);
}

function isLibSpecOk(spec) {
  return (
    spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../')
  );
}

function isMainSpecOk(spec) {
  return (
    spec === 'electron' ||
    spec.startsWith('node:') ||
    spec.startsWith('./lib/')
  );
}

/** 扫描 HTML 里的外部链接，排除 SVG 命名空间（www.w3.org）。 */
function scanExternalUrls(text) {
  const hits = [];
  const re = /https?:\/\/[^\s"'<>)]+/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const url = m[0];
    let host = '';
    try {
      host = new URL(url).host.toLowerCase();
    } catch {
      host = '';
    }
    if (host === 'www.w3.org') continue; // xmlns="http://www.w3.org/2000/svg"
    const line = text.slice(0, m.index).split('\n').length;
    hits.push({ url: url, line: line });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// A. 文件存在性
// ---------------------------------------------------------------------------

function checkFiles() {
  const g = new Group('A 文件存在性');

  for (const rel of REQUIRED_REL) {
    const p = abs(rel);
    if (!exists(p)) {
      if (LENIENT) g.pending(rel, '文件不存在（lenient 模式记为 SKIP）');
      else g.bad(rel, '文件不存在');
      continue;
    }
    let size = 0;
    try {
      size = fs.statSync(p).size;
    } catch (err) {
      g.bad(rel, '无法读取文件信息：' + oneLine(err.message));
      continue;
    }
    if (size === 0) {
      g.bad(rel, '文件为空（0 字节）');
      continue;
    }
    g.ok();
  }

  return g;
}

// ---------------------------------------------------------------------------
// B. 语法：node --check
// ---------------------------------------------------------------------------

function checkSyntax() {
  const g = new Group('B 语法 node --check');
  const files = walkFiles(abs('src'), '.js').sort();

  if (files.length === 0) {
    g.bad('src/', '未找到任何 .js 源文件，无法做语法检查');
    return g;
  }

  for (const file of files) {
    const rel = relOf(file);
    const r = spawnSync(process.execPath, ['--check', file], {
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    });

    if (r.error) {
      g.bad(rel, '执行 node --check 失败：' + oneLine(r.error.message));
      continue;
    }
    if (r.signal) {
      g.bad(rel, 'node --check 被信号中断：' + r.signal);
      continue;
    }
    if (r.status !== 0) {
      const err = r.stderr || r.stdout || '(无输出)';
      g.bad(rel, '语法错误（退出码 ' + r.status + '）：' + pickLines(err, 4));
      continue;
    }
    g.ok();
  }

  return g;
}

// ---------------------------------------------------------------------------
// C. 依赖纪律
// ---------------------------------------------------------------------------

function checkDeps() {
  const g = new Group('C 依赖纪律');
  const files = walkFiles(abs('src'), '.js').sort();

  if (files.length === 0) {
    g.bad('src/', '未找到任何 .js 源文件，无法做依赖检查');
    return g;
  }

  for (const file of files) {
    const rel = relOf(file);
    const isLib = rel.startsWith('src/lib/');
    const isMain = rel === 'src/main.js';

    let raw;
    try {
      raw = readText(file);
    } catch (err) {
      g.bad(rel, '读取失败：' + oneLine(err.message));
      continue;
    }

    const code = stripComments(raw);
    const before = g.fail;

    // C1. 全工程禁用调用（按代码判断，注释里提到不算）
    for (const token of BANNED_TOKENS) {
      const m = code.match(token.re);
      if (m) {
        g.bad(rel, '出现禁用调用「' + m[0].trim() + '」（' + token.why + '）');
      }
    }

    const specs = requireSpecifiers(code);

    if (isLib) {
      // C2. lib 层一律不得 require('electron')
      if (/require\s*\(\s*['"]electron(\/[^'"]*)?['"]\s*\)/.test(code)) {
        g.bad(rel, "lib 层不得 require('electron')，必须由 main.js 依赖注入");
      }
      // C3. lib 层 require 路径只允许 node:* / ./ / ../
      for (const spec of specs) {
        if (!isLibSpecOk(spec)) {
          g.bad(rel, "require('" + spec + "') 不合规：只允许 node:* 或以 ./ ../ 开头");
        }
      }
    }

    if (isMain) {
      // C4. main.js 只允许 electron / node:* / ./lib/*
      for (const spec of specs) {
        if (!isMainSpecOk(spec)) {
          g.bad(
            rel,
            "require('" + spec + "') 不合规：只允许 electron / node:* / ./lib/*"
          );
        }
      }
      // main.js 必须真的是 electron 消费者，否则契约被架空
      if (!specs.includes('electron')) {
        g.pending(rel, "未发现 require('electron')，可能还没写完");
      }
    }

    // C5. 动态 require 无法静态校验
    if (hasDynamicRequire(code)) {
      g.bad(rel, '存在非常量参数的 require()，依赖无法静态校验');
    }

    if (g.fail === before) g.ok();
  }

  return g;
}

// ---------------------------------------------------------------------------
// D. 契约签名（纯 Node require，不加载 electron）
// ---------------------------------------------------------------------------

function checkContracts() {
  const g = new Group('D 契约签名');
  const req = createRequire(import.meta.url);

  const load = (modName) => {
    const rel = 'src/lib/' + modName + '.js';
    const p = abs(rel);
    if (!exists(p)) {
      if (LENIENT) {
        g.pending(rel, '文件不存在，跳过签名校验（lenient）');
        return null;
      }
      g.bad(rel, '文件不存在，无法加载模块');
      return null;
    }
    try {
      return req(p);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      g.bad(rel, '模块加载失败：' + pickLines(msg, 2));
      return null;
    }
  };

  // D1. constants：纯常量，无 require
  const constants = load('constants');
  if (constants) {
    const expect = [
      ['APP_ID', 'string'],
      ['DEFAULT_PORT', 'number'],
      ['DEFAULT_HOST', 'string'],
      ['WINDOW', 'object'],
      ['TIMING', 'object'],
      ['CLOSE_ACTION', 'object'],
    ];
    let okAll = true;
    for (const [key, type] of expect) {
      const val = constants[key];
      if (val === undefined) {
        g.bad('src/lib/constants.js', '缺少导出 ' + key);
        okAll = false;
      } else if (typeof val !== type) {
        g.bad(
          'src/lib/constants.js',
          '导出 ' + key + ' 类型应为 ' + type + '，实际 ' + typeof val
        );
        okAll = false;
      }
    }
    if (okAll) g.ok();
  }

  // D2. 工厂函数签名
  for (const item of CONTRACTS) {
    const rel = 'src/lib/' + item.mod + '.js';
    const mod = load(item.mod);
    if (!mod) continue;

    const before = g.fail;
    for (const fn of item.fns) {
      if (!(fn in mod)) {
        g.bad(rel, '缺少导出 ' + fn);
        continue;
      }
      if (typeof mod[fn] !== 'function') {
        g.bad(rel, '导出 ' + fn + ' 不是函数（实际 ' + typeof mod[fn] + '）');
      }
    }
    if (g.fail === before) g.ok();
  }

  return g;
}

// ---------------------------------------------------------------------------
// E. 静态资源
// ---------------------------------------------------------------------------

function checkAssets() {
  const g = new Group('E 静态资源');

  const pages = [
    { rel: 'src/splash.html', need: 'splash' },
    { rel: 'src/offline.html', need: 'offline' },
  ];

  for (const page of pages) {
    const p = abs(page.rel);
    if (!exists(p)) {
      if (LENIENT) g.pending(page.rel, '文件不存在，跳过资源校验（lenient）');
      else g.bad(page.rel, '文件不存在，无法校验');
      continue;
    }

    let text;
    try {
      text = readText(p);
    } catch (err) {
      g.bad(page.rel, '读取失败：' + oneLine(err.message));
      continue;
    }

    const before = g.fail;

    // E1. 零外部资源（SVG 命名空间除外）
    const urls = scanExternalUrls(text);
    for (const hit of urls) {
      g.bad(page.rel, '第 ' + hit.line + ' 行存在外部链接 ' + hit.url);
    }

    if (page.need === 'splash') {
      // E2. splash 必须提供 __setStatus 供 executeJavaScript 更新进度
      if (!/__setStatus/.test(text)) {
        g.bad(page.rel, '未找到 __setStatus 钩子（main.js 无法推送启动进度）');
      }
    } else {
      // E3. offline 必须有 #reason 占位
      if (!/id\s*=\s*["']reason["']/i.test(text)) {
        g.bad(page.rel, '未找到 id="reason" 占位元素');
      }
    }

    if (g.fail === before) g.ok();
  }

  // E4. build/icon.ico：存在才校验（M10 与 M13 并行，缺失不算失败）
  const icoRel = 'build/icon.ico';
  const icoPath = abs(icoRel);
  if (!exists(icoPath)) {
    g.pending(icoRel, '尚未生成，跳过 ICO 头校验');
  } else {
    let buf;
    try {
      buf = fs.readFileSync(icoPath);
    } catch (err) {
      g.bad(icoRel, '读取失败：' + oneLine(err.message));
      return g;
    }
    if (buf.length < 6) {
      g.bad(icoRel, '文件过短（' + buf.length + ' 字节），不是合法 ICO');
      return g;
    }
    const reserved = buf.readUInt16LE(0);
    const type = buf.readUInt16LE(2);
    const count = buf.readUInt16LE(4);

    const before = g.fail;
    if (reserved !== 0) g.bad(icoRel, '头 reserved 应为 0，实际 ' + reserved);
    if (type !== 1) g.bad(icoRel, '头 type 应为 1（ICON），实际 ' + type);
    if (count < 1) g.bad(icoRel, '头 count 应 ≥ 1，实际 ' + count);
    if (g.fail === before) g.ok();
  }

  return g;
}

// ---------------------------------------------------------------------------
// 执行 + 汇总
// ---------------------------------------------------------------------------

function main() {
  const startedAt = Date.now();
  const lines = [];

  lines.push('SnowLuma Desktop — 工程门禁 smoke');
  lines.push('根目录 : ' + ROOT);
  lines.push('Node   : ' + process.version + '  (' + process.execPath + ')');
  lines.push('模式   : ' + (LENIENT ? 'lenient（缺文件记 SKIP）' : 'strict（缺文件记 FAIL）'));
  lines.push('');

  const plan = [
    ['A 文件存在性', checkFiles],
    ['B 语法 node --check', checkSyntax],
    ['C 依赖纪律', checkDeps],
    ['D 契约签名', checkContracts],
    ['E 静态资源', checkAssets],
  ];

  const groups = [];
  for (const [name, fn] of plan) {
    let g;
    try {
      g = fn();
    } catch (err) {
      g = new Group(name);
      g.bad('<检查组自身异常>', pickLines(err && err.stack ? err.stack : err, 3));
    }
    groups.push(g);
  }

  let totalPass = 0;
  let totalFail = 0;
  let totalSkip = 0;
  let failedGroups = 0;

  for (const g of groups) {
    totalPass += g.pass;
    totalFail += g.fail;
    totalSkip += g.skip;
    const st = g.status();
    if (st === 'FAIL') failedGroups += 1;

    lines.push(
      '[' + g.name + '] ' + st +
      '   (PASS ' + g.pass + ' / FAIL ' + g.fail + ' / SKIP ' + g.skip + ')'
    );
    for (const it of g.items) {
      lines.push('    ' + it.level + '  ' + it.label + (it.reason ? ' —— ' + it.reason : ''));
    }
  }

  const code = failedGroups > 0 ? 1 : 0;
  const secs = ((Date.now() - startedAt) / 1000).toFixed(1);

  lines.push('');
  lines.push('------------------------------------------------------------');
  lines.push(
    '总计: ' +
    groups.length + ' 组 → PASS ' + (groups.length - failedGroups) +
    ' 组 / FAIL ' + failedGroups + ' 组'
  );
  lines.push('明细: PASS ' + totalPass + ' / FAIL ' + totalFail + ' / SKIP ' + totalSkip);
  lines.push('耗时: ' + secs + 's');
  lines.push('退出码: ' + code + (code === 0 ? '（门禁通过）' : '（门禁未通过）'));

  return { text: lines.join('\n') + '\n', code: code };
}

// 15s 看门狗：正常情况下脚本同步跑完毫秒级退出，此处只兜底「被别的句柄拖住」的场景。
const watchdog = setTimeout(() => {
  fs.writeSync(1, '\n[看门狗] 脚本超过 15s 未退出，强制中止（exit 2）\n');
  process.exit(2);
}, 15000);
watchdog.unref();

let result;
try {
  result = main();
} catch (err) {
  const msg =
    'smoke.mjs 自身异常：\n' + (err && err.stack ? err.stack : String(err)) + '\n';
  fs.writeSync(2, msg);
  process.exit(2);
}

clearTimeout(watchdog);

// 用 writeSync 直写 fd 1：避免 process.exit 时管道未 flush 导致输出被截断。
fs.writeSync(1, result.text);
process.exit(result.code);
