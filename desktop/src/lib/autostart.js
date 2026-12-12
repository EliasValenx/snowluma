'use strict';

/**
 * 开机自启管理。
 *
 * 设计约束：
 *  1. 本文件不加载 electron 模块，app 对象通过 createAutostart 参数注入；
 *  2. 只使用 app.setLoginItemSettings / app.getLoginItemSettings，绝不调用任何外部
 *     注册表命令行工具（本机安全策略禁止，且不可跨环境移植）；
 *  3. 除上述两个 API 调用外不产生副作用，可在纯 Node 下用 mock app 单测。
 */

/** 开机自启时附加的命令行参数，main.js 用它走「只建托盘、懒建窗」分支。 */
const AUTOSTART_ARG = '--autostart';

/**
 * @param {{ app: object, execPath?: string }} options
 *   app      Electron 的 app 对象（只用到登录项相关的两个方法）
 *   execPath 自定义 exe 路径，缺省回退 process.execPath（便于单测断言）
 * @returns {{ enable: Function, disable: Function, isEnabled: Function,
 *             isRegistered: Function, heal: Function, describe: Function }}
 */
function createAutostart(options) {
  const opts = options || {};
  const app = opts.app;
  const injectedExecPath = opts.execPath;

  if (
    !app ||
    typeof app.setLoginItemSettings !== 'function' ||
    typeof app.getLoginItemSettings !== 'function'
  ) {
    throw new TypeError('createAutostart 需要注入包含 setLoginItemSettings/getLoginItemSettings 的 app 对象');
  }

  /** 当前应写入自启项的 exe 路径。 */
  function resolveExecPath() {
    return injectedExecPath || process.execPath;
  }

  /** 读取登录项状态，兼容返回 undefined 的异常实现。 */
  function readState() {
    const s = app.getLoginItemSettings();
    return s && typeof s === 'object' ? s : {};
  }

  function writeLoginItem(openAtLogin) {
    app.setLoginItemSettings({
      openAtLogin: openAtLogin,
      path: resolveExecPath(),
      args: [AUTOSTART_ARG],
    });
    return true;
  }

  /** 开启开机自启。 */
  function enable() {
    return writeLoginItem(true);
  }

  /** 关闭开机自启。 */
  function disable() {
    return writeLoginItem(false);
  }

  /** 自启项是否存在（不论指向哪个 exe）。 */
  function isEnabled() {
    return !!readState().openAtLogin;
  }

  /**
   * 自启项是否真的会在开机时拉起「当前这个 exe」。
   * executableWillLaunchAtLogin 由 Electron 校验注册表中的路径是否等于当前可执行文件，
   * 因此 exe 被移动 / 改名后该字段会变 false，天然可作失效检测。
   */
  function isRegistered() {
    return !!readState().executableWillLaunchAtLogin;
  }

  /**
   * 自愈：开着自启但指向旧路径时，用当前 exe 路径重写一次。
   * @returns {{ healed: boolean, error?: Error }}
   */
  function heal() {
    try {
      if (isEnabled() && !isRegistered()) {
        enable();
        return { healed: true };
      }
      return { healed: false };
    } catch (error) {
      return { healed: false, error: error };
    }
  }

  /**
   * 中文可读状态，供托盘菜单文案与日志使用。
   * @returns {{ enabled: boolean, effective: boolean, text: string }}
   */
  function describe() {
    const enabled = isEnabled();
    const effective = isRegistered();

    let text;
    if (!enabled) {
      text = '未开启';
    } else if (!effective) {
      text = '已开启但指向旧路径，将自动修复';
    } else {
      text = '已开启（当前程序）';
    }

    return { enabled: enabled, effective: effective, text: text };
  }

  return {
    enable: enable,
    disable: disable,
    isEnabled: isEnabled,
    isRegistered: isRegistered,
    heal: heal,
    describe: describe,
  };
}

module.exports = { createAutostart: createAutostart };
