'use strict';

/**
 * 全局常量。本文件不得 require 任何模块（含 electron），保证可被纯 Node 直接加载。
 */
module.exports = {
  APP_ID: 'com.snowluma.desktop',
  DEFAULT_PORT: 5099,
  DEFAULT_HOST: '127.0.0.1',
  // 不写死本机用户名：优先 SNOWLUMA_ROOT，否则按 USERPROFILE 推导（Windows 默认安装位置）
  DEFAULT_APP_ROOT:
    process.env.SNOWLUMA_ROOT ||
    (process.env.USERPROFILE
      ? process.env.USERPROFILE + '\\Desktop\\SnowLuma-v2.4.2-win-x64'
      : ''),

  WINDOW: {
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 600,
  },

  TIMING: {
    probeMs: 800,
    pollMs: 300,
    readyTimeoutMs: 60000,
    stopTimeoutMs: 10000,
    trayRetryMs: 500,
    secondInstanceDelayMs: 120,
    statusIntervalMs: 5000,
  },

  CLOSE_ACTION: {
    ASK: 'ask',
    HIDE: 'hide',
    STOP: 'stop',
  },

  COLORS: {
    bg: '#1b1c2c',
    accent: '#a083c4',
  },
};
