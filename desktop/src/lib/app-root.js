'use strict';

/**
 * SnowLuma 程序目录校验 + 运行时配置读取。
 *
 * 铁律：
 *  - 不引入 Electron 模块（仅 main.js 消费），可被纯 Node 直接 require；
 *  - 只依赖 node:* 与 ./constants.js；
 *  - 全程只读，绝不写回 SnowLuma 目录下任何文件（含 config/runtime.json）。
 */

const fs = require('node:fs');
const path = require('node:path');

const { DEFAULT_HOST, DEFAULT_PORT } = require('./constants.js');

const NODE_EXE_NAME = 'node.exe';
const ENTRY_NAME = 'index.mjs';
const CONFIG_DIR_NAME = 'config';
const RUNTIME_FILE_NAME = 'runtime.json';
const MIN_PORT = 1;
const MAX_PORT = 65535;

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch (err) {
    return false;
  }
}

function isFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch (err) {
    return false;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// webuiPort 必须是 1-65535 的整数，否则返回 null 交由调用方回退默认值
function normalizePort(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < MIN_PORT || value > MAX_PORT) return null;
  return value;
}

function normalizeHost(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim();
  return host === '' ? null : host;
}

// 剥掉 UTF-8 BOM（Node 以 utf8 解码后表现为首字符 \uFEFF）
function stripBom(text) {
  if (text.length > 0 && text.charCodeAt(0) === 0xfeff) return text.slice(1);
  return text;
}

function buildResult(port, host, tls, source) {
  const scheme = tls ? 'https' : 'http';
  return {
    port: port,
    host: host,
    tls: tls,
    baseUrl: scheme + '://' + host + ':' + port,
    source: source,
  };
}

// 读取并解析 config/runtime.json；任何异常（不存在/不可读/坏 JSON/非对象）一律返回 null，不抛错
function readRuntimeFile(appRoot) {
  if (typeof appRoot !== 'string' || appRoot.trim() === '') return null;

  const filePath = path.join(path.resolve(appRoot.trim()), CONFIG_DIR_NAME, RUNTIME_FILE_NAME);

  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (err) {
    return null;
  }

  return isPlainObject(parsed) ? parsed : null;
}

/**
 * 校验 SnowLuma 程序目录是否可被本壳拉起。
 * @param {string} appRoot 程序根目录（含 node.exe / index.mjs / config）
 * @returns {{ ok: boolean, errors: string[], warnings: string[] }}
 */
function validateAppRoot(appRoot) {
  const errors = [];
  const warnings = [];

  if (typeof appRoot !== 'string' || appRoot.trim() === '') {
    errors.push('未指定 SnowLuma 程序目录');
    return { ok: false, errors: errors, warnings: warnings };
  }

  const root = path.resolve(appRoot.trim());

  if (!isDirectory(root)) {
    errors.push('程序目录不存在：' + root);
    return { ok: false, errors: errors, warnings: warnings };
  }

  const nodeExePath = path.join(root, NODE_EXE_NAME);
  if (isFile(nodeExePath)) {
    // 有内置运行时：与 SnowLuma 官方发布版完全一致，无需版本校验
  } else {
    errors.push('未找到 node.exe（应为 ' + nodeExePath + '）');
    warnings.push('未找到内置 node.exe，可改用系统 node 启动，但版本需 ≥24.22.1');
  }

  const entryPath = path.join(root, ENTRY_NAME);
  if (!isFile(entryPath)) {
    errors.push('未找到入口文件 index.mjs（应为 ' + entryPath + '）');
  }

  const configDir = path.join(root, CONFIG_DIR_NAME);
  if (!isDirectory(configDir)) {
    errors.push('未找到 config 目录，SnowLuma 无法保存配置');
  } else {
    try {
      fs.accessSync(configDir, fs.constants.W_OK);
    } catch (err) {
      errors.push('config 目录不可写，SnowLuma 无法保存配置');
    }
  }

  return { ok: errors.length === 0, errors: errors, warnings: warnings };
}

/**
 * 读取 runtime.json 推导 baseUrl。字段缺失/非法/文件损坏均降级不抛错，且绝不写回原文件。
 * @param {string} appRoot 程序根目录
 * @returns {{ port: number, host: string, tls: boolean, baseUrl: string, source: 'file'|'default' }}
 */
function readRuntimeConfig(appRoot) {
  const config = readRuntimeFile(appRoot);
  if (config === null) {
    return buildResult(DEFAULT_PORT, DEFAULT_HOST, false, 'default');
  }

  const port = normalizePort(config.webuiPort);
  const host = normalizeHost(config.webuiHost);
  const tls = isPlainObject(config.webuiTls) && config.webuiTls.enabled === true;

  return buildResult(
    port === null ? DEFAULT_PORT : port,
    host === null ? DEFAULT_HOST : host,
    tls,
    'file'
  );
}

/**
 * 读取 config/ui.json 里的外观设置（只读，失败一律回退默认值）。
 *
 * 壳需要它做两件事：让原生标题栏跟随页面明暗、决定是否放行 WebUI 的自定义右键菜单。
 * 注意：ui.json 由 WebUI 自己维护，字段可能缺失或类型不对，这里必须全部降级。
 *
 * @param {string} appRoot
 * @returns {{ appearance: object, customContextMenu: boolean, source: 'file'|'default' }}
 */
function readUiConfig(appRoot) {
  const defaults = { appearance: {}, customContextMenu: true, source: 'default' };
  try {
    const file = path.join(appRoot || '', 'config', 'ui.json');
    if (!fs.existsSync(file)) return defaults;
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) return defaults;

    const appearance = isPlainObject(parsed.appearance) ? parsed.appearance : {};
    // 缺省视为开启：与 client 里 customContextMenu 默认 true 一致
    const customContextMenu = appearance.customContextMenu !== false;
    return { appearance: appearance, customContextMenu: customContextMenu, source: 'file' };
  } catch (err) {
    return defaults;
  }
}

module.exports = {
  validateAppRoot: validateAppRoot,
  readRuntimeConfig: readRuntimeConfig,
  readUiConfig: readUiConfig,
};
