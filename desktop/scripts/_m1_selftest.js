'use strict';

/**
 * M1 自检：logger.js + settings.js
 * 运行：node scripts/_m1_selftest.js
 *
 * 覆盖 5 个用例：
 *  ① 首次加载自动建盘
 *  ② 坏 JSON 触发 .corrupt 备份并可读回 defaults
 *  ③ 点路径 get/set
 *  ④ 连续两次 save 后内容正确且无 .tmp 残留
 *  ⑤ 日志写 3 条后文件行数 === 3
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createLogger } = require(path.join(__dirname, '..', 'src', 'lib', 'logger.js'));
const { createSettings } = require(path.join(__dirname, '..', 'src', 'lib', 'settings.js'));

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, label) {
  if (cond) {
    pass += 1;
    console.log('  [PASS] ' + label);
  } else {
    fail += 1;
    failures.push(label);
    console.log('  [FAIL] ' + label);
  }
}

function eq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, label + (a === e ? '' : ' -> 期望 ' + e + '，实际 ' + a));
}

function runCase(no, title, fn) {
  console.log('\n[用例 ' + no + '] ' + title);
  try {
    fn();
  } catch (err) {
    fail += 1;
    const msg = err && err.message ? err.message : String(err);
    failures.push(title + ' 抛出异常: ' + msg);
    console.log('  [FAIL] 用例抛出异常: ' + msg);
  }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'snowluma-m1-'));

function freshFile(name) {
  const p = path.join(TMP, name, 'config.json');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return p;
}

// ① 首次加载自动建盘
runCase(1, '首次加载自动建盘（文件不存在时用 defaults 写入）', function () {
  const p = freshFile('c1-empty');
  ok(!fs.existsSync(p), '前置条件：目标文件不存在');

  const s = createSettings(p, { port: 5099, host: '127.0.0.1', nested: { x: 2 } });

  ok(fs.existsSync(p), '加载后文件已被自动创建');
  eq(JSON.parse(fs.readFileSync(p, 'utf8')), { port: 5099, host: '127.0.0.1', nested: { x: 2 } }, '磁盘内容 === defaults');
  eq(s.get('nested.x'), 2, '内存中可读到 defaults');
  eq(s.path, p, 'path 属性指向配置文件');
});

// ② 坏 JSON -> .corrupt 备份 + 重建
runCase(2, '坏 JSON 触发 .corrupt 备份，并可读回 defaults', function () {
  const p = freshFile('c2-corrupt');
  const bad = '{ this is not json ]';
  fs.writeFileSync(p, bad, 'utf8');

  const s = createSettings(p, { port: 5099, host: '127.0.0.1' });

  ok(fs.existsSync(p + '.corrupt'), '.corrupt 备份文件已生成');
  eq(fs.existsSync(p + '.corrupt') ? fs.readFileSync(p + '.corrupt', 'utf8') : null, bad, '备份内容 === 原始坏文本');
  eq(s.get('port'), 5099, '内存可读回 defaults.port');
  eq(JSON.parse(fs.readFileSync(p, 'utf8')).port, 5099, '磁盘已用 defaults 重建');
  ok(!fs.existsSync(p + '.tmp'), '重建过程未残留 .tmp');
});

// ③ 点路径 get/set
runCase(3, '点路径 get/set（set 不落盘、立即可见、all 返回深拷贝）', function () {
  const p = freshFile('c3-dotpath');
  const s = createSettings(p, { windowBounds: { x: 10, y: 20, width: 1360 } });

  eq(s.get('windowBounds.x'), 10, 'set 前 get 到 10');
  eq(s.get('no.such.key'), undefined, '不存在的路径返回 undefined');

  const diskBefore = fs.readFileSync(p, 'utf8');

  s.set('windowBounds.x', 999);
  eq(s.get('windowBounds.x'), 999, 'set 后 get 立即可见');
  eq(s.get('windowBounds.y'), 20, '兄弟字段未受影响');

  s.set('deep.new.branch', 'v');
  eq(s.get('deep.new.branch'), 'v', 'set 自动创建中间节点');

  eq(fs.readFileSync(p, 'utf8'), diskBefore, 'set 不自动落盘（磁盘内容未变）');

  const snapshot = s.all();
  snapshot.windowBounds.x = -1;
  snapshot.injected = true;
  eq(s.get('windowBounds.x'), 999, 'all() 是深拷贝，外部改嵌套字段不影响内部');
  eq(s.get('injected'), undefined, 'all() 外部新增字段不污染内部');
});

// ④ 连续两次 save
runCase(4, '连续两次 save 后内容正确且无 .tmp 残留', function () {
  const p = freshFile('c4-save');
  const s = createSettings(p, { count: 0, list: [1, 2] });

  s.setMany({ count: 1, list: [1, 2, 3] });
  ok(s.save() === true, '第一次 save 返回 true');

  s.set('count', 2);
  ok(s.save() === true, '第二次 save 返回 true');

  const disk = JSON.parse(fs.readFileSync(p, 'utf8'));
  eq(disk.count, 2, '磁盘 count === 2（以最后一次为准）');
  eq(disk.list, [1, 2, 3], '磁盘 list 正确');

  ok(!fs.existsSync(p + '.tmp'), '无 .tmp 残留');
  const names = fs.readdirSync(path.dirname(p)).sort();
  eq(names, ['config.json'], '目录内只有 config.json');
});

// ⑤ 日志 3 条 -> 3 行
runCase(5, '日志写 3 条后文件行数 === 3', function () {
  const lp = path.join(TMP, 'c5-log', 'desktop.log');
  const log = createLogger(lp);

  log.info('hello');
  log.warn('careful');
  log.error('boom', new Error('炸了'));

  ok(fs.existsSync(lp), '日志文件已创建');
  eq(log.path, lp, 'logger.path 正确');

  const lines = fs
    .readFileSync(lp, 'utf8')
    .split(/\r?\n/)
    .filter(function (l) {
      return l.length > 0;
    });

  eq(lines.length, 3, '日志行数 === 3');
  ok(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] INFO hello$/.test(lines[0]), 'INFO 行格式正确: ' + lines[0]);
  ok(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] WARN careful$/.test(lines[1]), 'WARN 行格式正确: ' + lines[1]);
  ok(
    /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] ERROR boom /.test(lines[2]) && lines[2].indexOf('Error: 炸了') !== -1,
    'ERROR 行含 msg + err.stack（单行）: ' + lines[2].slice(0, 90) + '...'
  );

  // IO 失败必须静默：把目录当文件写，不允许抛
  let threw = false;
  try {
    const broken = createLogger(path.join(TMP, 'c5-log'));
    broken.info('写到目录上');
    broken.error('写到目录上', new Error('x'));
  } catch (_) {
    threw = true;
  }
  ok(threw === false, 'IO 失败被静默吞掉（不抛异常）');
});

try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch (_) {
  // 清理失败不影响结论
}

console.log('\n' + '-'.repeat(52));
console.log('PASS ' + pass + ' / FAIL ' + fail);
if (fail > 0) {
  console.log('失败项：');
  failures.forEach(function (f) {
    console.log('  - ' + f);
  });
  process.exit(1);
}
