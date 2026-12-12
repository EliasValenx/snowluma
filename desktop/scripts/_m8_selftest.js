'use strict';

/**
 * M8 autostart.js 自检（纯 mock，不装 electron、不写真实注册表）。
 * 运行：node scripts/_m8_selftest.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAutostart } = require('../src/lib/autostart.js');

const AUTOSTART_PATH = path.join(__dirname, '..', 'src', 'lib', 'autostart.js');
const INJECTED_EXEC_PATH = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'Programs',
  'SnowLumaDesktop',
  'SnowLumaDesktop.exe'
);

// 禁止出现的命令名字面量：用字符拼装，避免本文件自身命中检查。
const FORBIDDEN = ['r', 'e', 'g', '.', 'e', 'x', 'e'].join('');

let passCount = 0;
let failCount = 0;

function check(label, condition, detail) {
  if (condition) {
    passCount += 1;
    console.log('  PASS  ' + label);
    return;
  }
  failCount += 1;
  console.log('  FAIL  ' + label + (detail ? '  -> ' + detail : ''));
}

function checkEqual(label, actual, expected) {
  check(label, actual === expected, '实际=' + JSON.stringify(actual) + ' 期望=' + JSON.stringify(expected));
}

function group(title) {
  console.log('\n[' + title + ']');
}

/** 模拟 Electron app 的登录项接口，只记录调用，不碰系统。 */
function createMockApp(initial) {
  const init = initial || {};
  const state = {
    openAtLogin: !!init.openAtLogin,
    executableWillLaunchAtLogin: !!init.executableWillLaunchAtLogin,
  };
  const calls = [];

  return {
    calls: calls,
    state: state,
    setLoginItemSettings: function (settings) {
      calls.push(settings);
      state.openAtLogin = !!settings.openAtLogin;
      state.executableWillLaunchAtLogin = !!settings.openAtLogin;
    },
    getLoginItemSettings: function () {
      return {
        openAtLogin: state.openAtLogin,
        executableWillLaunchAtLogin: state.executableWillLaunchAtLogin,
      };
    },
  };
}

function countCalls(mock, openAtLogin) {
  let n = 0;
  for (let i = 0; i < mock.calls.length; i += 1) {
    if (mock.calls[i].openAtLogin === openAtLogin) n += 1;
  }
  return n;
}

// ---------------------------------------------------------------- 用例 1
group('用例 1：初始未开启');
{
  const app = createMockApp({ openAtLogin: false, executableWillLaunchAtLogin: false });
  const auto = createAutostart({ app: app, execPath: INJECTED_EXEC_PATH });

  checkEqual('isEnabled() === false', auto.isEnabled(), false);
  checkEqual('isRegistered() === false', auto.isRegistered(), false);
  checkEqual('describe().enabled === false', auto.describe().enabled, false);
  checkEqual('describe().effective === false', auto.describe().effective, false);
  checkEqual('describe().text === 未开启', auto.describe().text, '未开启');
  checkEqual('未开启时不写登录项', app.calls.length, 0);
}

// ---------------------------------------------------------------- 用例 2
group('用例 2：enable 后状态变更');
{
  const app = createMockApp({ openAtLogin: false, executableWillLaunchAtLogin: false });
  const auto = createAutostart({ app: app, execPath: INJECTED_EXEC_PATH });

  checkEqual('enable() 返回 true', auto.enable(), true);
  checkEqual('setLoginItemSettings 被调用 1 次', app.calls.length, 1);

  const call = app.calls[0] || {};
  checkEqual('调用参数 openAtLogin === true', call.openAtLogin, true);
  checkEqual('调用参数 path === 注入的 execPath', call.path, INJECTED_EXEC_PATH);
  check(
    '调用参数 args === ["--autostart"]',
    Array.isArray(call.args) && call.args.length === 1 && call.args[0] === '--autostart',
    '实际 args=' + JSON.stringify(call.args)
  );

  checkEqual('isEnabled() === true', auto.isEnabled(), true);
  checkEqual('isRegistered() === true', auto.isRegistered(), true);
  check(
    'describe().text 含「已开启」',
    auto.describe().text.indexOf('已开启') !== -1,
    '实际 text=' + auto.describe().text
  );
  checkEqual('describe().text === 已开启（当前程序）', auto.describe().text, '已开启（当前程序）');

  checkEqual('disable() 返回 true', auto.disable(), true);
  checkEqual('disable 后 isEnabled() === false', auto.isEnabled(), false);
  checkEqual('disable 参数 openAtLogin === false', app.calls[app.calls.length - 1].openAtLogin, false);
}

// ---------------------------------------------------------------- 用例 3
group('用例 3：开启但指向旧路径 -> heal 重写');
{
  const app = createMockApp({ openAtLogin: true, executableWillLaunchAtLogin: false });

  // 先模拟一次「历史遗留」的写入（旧路径），随后清空调用记录，验证 heal 会再次调用。
  app.setLoginItemSettings({
    openAtLogin: true,
    path: 'C:\\Old\\Location\\SnowLumaDesktop.exe',
    args: ['--autostart'],
  });
  app.state.openAtLogin = true;
  app.state.executableWillLaunchAtLogin = false;
  app.calls.length = 0;

  const auto = createAutostart({ app: app, execPath: INJECTED_EXEC_PATH });

  checkEqual('heal 前 isEnabled() === true', auto.isEnabled(), true);
  checkEqual('heal 前 isRegistered() === false', auto.isRegistered(), false);
  checkEqual('heal 前 text === 已开启但指向旧路径，将自动修复', auto.describe().text, '已开启但指向旧路径，将自动修复');

  const result = auto.heal();

  checkEqual('heal() healed === true', result.healed, true);
  checkEqual('heal() 无 error 字段', result.error, undefined);
  checkEqual('heal 再次调用了 setLoginItemSettings', app.calls.length, 1);
  checkEqual('heal 写入参数 path === 注入的 execPath', (app.calls[0] || {}).path, INJECTED_EXEC_PATH);
  checkEqual('heal 写入参数 openAtLogin === true', (app.calls[0] || {}).openAtLogin, true);
  checkEqual('heal 后 isRegistered() === true', auto.isRegistered(), true);
  checkEqual('heal 后 describe().text === 已开启（当前程序）', auto.describe().text, '已开启（当前程序）');

  const again = auto.heal();
  checkEqual('已生效时再 heal() healed === false', again.healed, false);
  checkEqual('已生效时不再写入登录项', app.calls.length, 1);
}

// ---------------------------------------------------------------- 用例 4
group('用例 4：未开启 -> heal 不动作');
{
  const app = createMockApp({ openAtLogin: false, executableWillLaunchAtLogin: false });
  const auto = createAutostart({ app: app, execPath: INJECTED_EXEC_PATH });

  const result = auto.heal();

  checkEqual('heal() healed === false', result.healed, false);
  checkEqual('heal() 不写 openAtLogin:true', countCalls(app, true), 0);
  checkEqual('heal() 完全不调用 setLoginItemSettings', app.calls.length, 0);
}

// ---------------------------------------------------------------- 用例 5
group('用例 5：源码静态检查（无禁用命令 / 无 electron 依赖）');
{
  const source = fs.readFileSync(AUTOSTART_PATH, 'utf8');
  const selfSource = fs.readFileSync(__filename, 'utf8');

  check('autostart.js 不含 ' + FORBIDDEN, source.indexOf(FORBIDDEN) === -1);
  check('_m8_selftest.js 不含 ' + FORBIDDEN, selfSource.indexOf(FORBIDDEN) === -1);
  check("autostart.js 不含 require('electron')", source.indexOf("require('electron')") === -1 && source.indexOf('require("electron")') === -1);
  check('autostart.js 首行为 use strict', source.split(/\r?\n/)[0].trim() === "'use strict';");

  const allowed = /require\(\s*['"](node:[^'"]+|\.\/constants\.js)['"]\s*\)/g;
  const allRequires = source.match(/require\([^)]*\)/g) || [];
  let illegal = 0;
  for (let i = 0; i < allRequires.length; i += 1) {
    if (!allowed.test(allRequires[i])) illegal += 1;
    allowed.lastIndex = 0;
  }
  checkEqual('autostart.js 只依赖 node:* / ./constants.js', illegal, 0);

  checkEqual('导出 createAutostart 为函数', typeof createAutostart, 'function');

  const app = createMockApp({});
  const auto = createAutostart({ app: app, execPath: INJECTED_EXEC_PATH });
  const keys = ['enable', 'disable', 'isEnabled', 'isRegistered', 'heal', 'describe'];
  for (let i = 0; i < keys.length; i += 1) {
    checkEqual('返回对象包含方法 ' + keys[i], typeof auto[keys[i]], 'function');
  }
}

// ---------------------------------------------------------------- 汇总
console.log('\n----------------------------------------');
console.log('PASS ' + passCount + ' / FAIL ' + failCount);
console.log('----------------------------------------');

if (failCount > 0) {
  process.exit(1);
}
