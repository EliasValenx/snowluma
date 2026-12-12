'use strict';

/**
 * M2 自检：src/lib/app-root.js
 *
 * 覆盖：
 *  ① 真实目录（USERPROFILE\Desktop\SnowLuma-v2.4.2-win-x64）的 validate / readRuntimeConfig
 *  ② os.tmpdir 三个假目录：缺 runtime.json / 带 BOM 的正常文件 / webuiPort 非法值 70000
 *     额外：坏 JSON 降级、缺 node.exe 的 warning、目录不存在
 *  ③ 函数执行后原文件 mtime / 内容未变（真实目录 + 三个假目录）
 *
 * 运行：node scripts/_m2_selftest.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { validateAppRoot, readRuntimeConfig } = require('../src/lib/app-root.js');
const { DEFAULT_APP_ROOT, DEFAULT_HOST, DEFAULT_PORT } = require('../src/lib/constants.js');

const REAL_APP_ROOT = process.env.USERPROFILE
  ? process.env.USERPROFILE + '\\Desktop\\SnowLuma-v2.4.2-win-x64'
  : '';

// 契约要求 readRuntimeConfig 只返回这 5 个键，多一个少一个都算违约
const CONTRACT_KEYS = ['port', 'host', 'tls', 'baseUrl', 'source'];

let pass = 0;
let fail = 0;

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function eq(actual, expected, label) {
  assert(
    actual === expected,
    label + ' 期望 ' + JSON.stringify(expected) + '，实得 ' + JSON.stringify(actual)
  );
}

function check(name, fn) {
  try {
    fn();
    pass++;
    console.log('  PASS  ' + name);
  } catch (err) {
    fail++;
    console.log('  FAIL  ' + name + '  ->  ' + err.message);
  }
}

function section(title) {
  console.log('\n' + title);
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

// 造一个「看起来像 SnowLuma 根目录」的临时目录
function makeFakeRoot(options) {
  const opts = options || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snowluma-m2-'));

  if (opts.withNode !== false) fs.writeFileSync(path.join(dir, 'node.exe'), '', 'utf8');
  if (opts.withEntry !== false) fs.writeFileSync(path.join(dir, 'index.mjs'), '// fake\n', 'utf8');

  if (opts.configDir !== false) {
    const configDir = path.join(dir, 'config');
    fs.mkdirSync(configDir, { recursive: true });
    if (typeof opts.runtimeBuffer === 'string') {
      fs.writeFileSync(path.join(configDir, 'runtime.json'), opts.runtimeBuffer, 'utf8');
    } else if (Buffer.isBuffer(opts.runtimeBuffer)) {
      fs.writeFileSync(path.join(configDir, 'runtime.json'), opts.runtimeBuffer);
    }
  }

  return dir;
}

function withBom(jsonText) {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(jsonText, 'utf8')]);
}

function snapshot(filePath) {
  const stat = fs.statSync(filePath);
  return {
    content: fs.readFileSync(filePath),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

function assertUnchanged(label, filePath, before) {
  const after = snapshot(filePath);
  eq(after.mtimeMs, before.mtimeMs, label + ' mtime 不应变化');
  eq(after.size, before.size, label + ' 文件大小不应变化');
  assert(before.content.equals(after.content), label + ' 内容不应变化');
}

function assertContractShape(cfg, label) {
  const keys = Object.keys(cfg).sort();
  eq(keys.join(','), CONTRACT_KEYS.slice().sort().join(','), label + ' 返回键集合');
  eq(typeof cfg.port, 'number', label + ' port 类型');
  eq(typeof cfg.host, 'string', label + ' host 类型');
  eq(typeof cfg.tls, 'boolean', label + ' tls 类型');
  eq(typeof cfg.baseUrl, 'string', label + ' baseUrl 类型');
  assert(cfg.source === 'file' || cfg.source === 'default', label + ' source 只能是 file|default');
}

const tmpDirs = [];

function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------
// ① 真实目录
// ---------------------------------------------------------------------------
console.log('M2 selftest — app-root.js');
console.log('真实目录：' + REAL_APP_ROOT);

const realRuntimePath = path.join(REAL_APP_ROOT, 'config', 'runtime.json');
const realBefore = snapshot(realRuntimePath);

section('① 真实目录（SnowLuma-v2.4.2-win-x64）');

check('validateAppRoot 返回 ok === true 且无 errors', () => {
  const res = validateAppRoot(REAL_APP_ROOT);
  assert(Array.isArray(res.errors), 'errors 必须是数组');
  assert(Array.isArray(res.warnings), 'warnings 必须是数组');
  eq(res.errors.length, 0, 'errors 应为空，实得：' + res.errors.join(' / '));
  eq(res.ok, true, 'ok');
});

check('readRuntimeConfig 读到 port 5099 / host 127.0.0.1 / tls false / source file', () => {
  const cfg = readRuntimeConfig(REAL_APP_ROOT);
  assertContractShape(cfg, '真实目录');
  eq(cfg.port, 5099, 'port');
  eq(cfg.host, '127.0.0.1', 'host');
  eq(cfg.tls, false, 'tls');
  eq(cfg.source, 'file', 'source');
  eq(cfg.baseUrl, 'http://127.0.0.1:5099', 'baseUrl');
});

check('DEFAULT_APP_ROOT 与真实目录一致（常量未漂移）', () => {
  eq(DEFAULT_APP_ROOT, REAL_APP_ROOT, 'DEFAULT_APP_ROOT');
  eq(DEFAULT_PORT, 5099, 'DEFAULT_PORT');
  eq(DEFAULT_HOST, '127.0.0.1', 'DEFAULT_HOST');
});

// ---------------------------------------------------------------------------
// ② 三个假目录
// ---------------------------------------------------------------------------
section('② 假目录 A：缺 runtime.json（应整体降级为 default）');

const dirA = trackTmp(makeFakeRoot({}));

check('A/validateAppRoot ok === true（结构齐全）', () => {
  const res = validateAppRoot(dirA);
  eq(res.ok, true, 'ok');
  eq(res.errors.length, 0, 'errors 应为空');
});

check('A/readRuntimeConfig 降级为默认值且 source === default', () => {
  const cfg = readRuntimeConfig(dirA);
  assertContractShape(cfg, '假目录A');
  eq(cfg.port, DEFAULT_PORT, 'port');
  eq(cfg.host, DEFAULT_HOST, 'host');
  eq(cfg.tls, false, 'tls');
  eq(cfg.source, 'default', 'source');
  eq(cfg.baseUrl, 'http://127.0.0.1:5099', 'baseUrl');
});

section('② 假目录 B：带 UTF-8 BOM 的正常文件（5100 / 0.0.0.0 / tls true）');

const dirB = trackTmp(
  makeFakeRoot({
    runtimeBuffer: withBom(
      JSON.stringify(
        { webuiPort: 5100, webuiHost: '0.0.0.0', webuiTls: { enabled: true } },
        null,
        2
      )
    ),
  })
);

check('B/BOM 被正确剥离，字段全量生效', () => {
  const cfg = readRuntimeConfig(dirB);
  assertContractShape(cfg, '假目录B');
  eq(cfg.port, 5100, 'port');
  eq(cfg.host, '0.0.0.0', 'host');
  eq(cfg.tls, true, 'tls');
  eq(cfg.source, 'file', 'source');
  eq(cfg.baseUrl, 'https://0.0.0.0:5100', 'baseUrl（tls 为 true 时 scheme 必须是 https）');
});

check('B/原文件首字节仍是 BOM（证明未写回）', () => {
  const buf = fs.readFileSync(path.join(dirB, 'config', 'runtime.json'));
  eq(buf[0], 0xef, '首字节');
  eq(buf[1], 0xbb, '次字节');
  eq(buf[2], 0xbf, '第三字节');
});

section('② 假目录 C：webuiPort 非法值 70000（应回退 5099）');

const dirC = trackTmp(
  makeFakeRoot({
    runtimeBuffer: JSON.stringify({
      webuiPort: 70000,
      webuiHost: '127.0.0.1',
      webuiTls: { enabled: false },
    }),
  })
);

check('C/端口越界回退 DEFAULT_PORT，source 仍为 file', () => {
  const cfg = readRuntimeConfig(dirC);
  assertContractShape(cfg, '假目录C');
  eq(cfg.port, DEFAULT_PORT, 'port（70000 应回退）');
  eq(cfg.port, 5099, 'port 具体值');
  eq(cfg.host, '127.0.0.1', 'host');
  eq(cfg.tls, false, 'tls');
  eq(cfg.source, 'file', 'source（文件本身读到了）');
  eq(cfg.baseUrl, 'http://127.0.0.1:5099', 'baseUrl');
});

section('② 附加：坏 JSON / 缺 node.exe / 目录不存在（降级不抛错）');

const dirD = trackTmp(makeFakeRoot({ runtimeBuffer: '{ "webuiPort": 5100, ' }));

check('D/坏 JSON 不抛错，降级 default', () => {
  const cfg = readRuntimeConfig(dirD);
  eq(cfg.port, DEFAULT_PORT, 'port');
  eq(cfg.source, 'default', 'source');
});

const dirE = trackTmp(makeFakeRoot({ withNode: false }));

check('E/缺 node.exe：ok false + 1 条中文 error + 1 条版本 warning', () => {
  const res = validateAppRoot(dirE);
  eq(res.ok, false, 'ok');
  eq(res.errors.length, 1, 'errors 条数');
  assert(res.errors[0].indexOf('node.exe') !== -1, 'error 应指明缺 node.exe，实得：' + res.errors[0]);
  eq(res.warnings.length, 1, 'warnings 条数');
  assert(
    res.warnings[0].indexOf('24.22.1') !== -1,
    'warning 应提示系统 node 版本下限 24.22.1，实得：' + res.warnings[0]
  );
  assert(
    res.warnings[0].indexOf('系统 node') !== -1,
    'warning 应提示可改用系统 node，实得：' + res.warnings[0]
  );
});

const dirF = trackTmp(makeFakeRoot({ withEntry: false }));

check('F/缺 index.mjs：ok false 且 error 指明入口文件', () => {
  const res = validateAppRoot(dirF);
  eq(res.ok, false, 'ok');
  assert(
    res.errors.some((e) => e.indexOf('index.mjs') !== -1),
    'error 应指明 index.mjs，实得：' + res.errors.join(' / ')
  );
});

const dirG = trackTmp(makeFakeRoot({ configDir: false }));

check('G/缺 config 目录：ok false 且 error 指明 config', () => {
  const res = validateAppRoot(dirG);
  eq(res.ok, false, 'ok');
  assert(
    res.errors.some((e) => e.indexOf('config') !== -1),
    'error 应指明 config 目录，实得：' + res.errors.join(' / ')
  );
});

check('H/目录不存在：ok false，errors 非空，不抛错', () => {
  const ghost = path.join(os.tmpdir(), 'snowluma-m2-not-exist-' + Date.now());
  const res = validateAppRoot(ghost);
  eq(res.ok, false, 'ok');
  assert(res.errors.length > 0, 'errors 不应为空');
});

check('I/空字符串 / undefined 入参不抛错，ok === false', () => {
  eq(validateAppRoot('').ok, false, "validateAppRoot('')");
  eq(validateAppRoot(undefined).ok, false, 'validateAppRoot(undefined)');
  const cfg = readRuntimeConfig('');
  eq(cfg.port, DEFAULT_PORT, 'readRuntimeConfig("") port');
  eq(cfg.source, 'default', 'readRuntimeConfig("") source');
});

// ---------------------------------------------------------------------------
// ③ 只读断言：真实文件 + 三个假目录
// ---------------------------------------------------------------------------
section('③ 只读断言（mtime / size / 内容逐字节不变）');

check('真实目录 config/runtime.json 执行后未变', () => {
  assertUnchanged('真实 runtime.json', realRuntimePath, realBefore);
});

const tempTargets = [
  ['假目录A', dirA],
  ['假目录B', dirB],
  ['假目录C', dirC],
];

for (const item of tempTargets) {
  const label = item[0];
  const dir = item[1];
  const filePath = path.join(dir, 'config', 'runtime.json');
  if (!fs.existsSync(filePath)) {
    check(label + ' 未生成 runtime.json（无文件可写，符合预期）', () => {
      assert(!fs.existsSync(filePath), label + ' 不应凭空创建 runtime.json');
    });
    continue;
  }
  const before = snapshot(filePath);
  readRuntimeConfig(dir);
  validateAppRoot(dir);
  check(label + ' runtime.json 执行后未变', () => {
    assertUnchanged(label + ' runtime.json', filePath, before);
  });
}

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------
for (const dir of tmpDirs) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    // 清理失败不影响结论
  }
}

console.log('\nPASS ' + pass + ' / FAIL ' + fail);
process.exit(fail === 0 ? 0 : 1);
