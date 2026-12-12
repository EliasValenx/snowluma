'use strict';

/**
 * 文件日志器（纯 Node，不依赖 electron）。
 *
 * 契约：createLogger(filePath) -> { info(msg), warn(msg), error(msg, err?), path }
 *
 * 行为：
 *  - 每次写入一行：`[YYYY-MM-DD HH:mm:ss] LEVEL msg`
 *  - 单文件超过 1MB 时，改名为同名 `.1.log`（如 desktop.log -> desktop.1.log）后重开
 *  - 任何 IO 失败一律静默吞掉：日志绝不能把主流程带崩
 */

const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 1024 * 1024;
const LEVEL_INFO = 'INFO';
const LEVEL_WARN = 'WARN';
const LEVEL_ERROR = 'ERROR';

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

// 本地时区的 YYYY-MM-DD HH:mm:ss
function stamp(date) {
  return (
    date.getFullYear() +
    '-' + pad2(date.getMonth() + 1) +
    '-' + pad2(date.getDate()) +
    ' ' + pad2(date.getHours()) +
    ':' + pad2(date.getMinutes()) +
    ':' + pad2(date.getSeconds())
  );
}

// desktop.log -> desktop.1.log；其它扩展名则直接追加 `.1.log`
function rotatedName(file) {
  const ext = path.extname(file);
  if (ext.toLowerCase() === '.log') {
    return file.slice(0, file.length - ext.length) + '.1' + ext;
  }
  return file + '.1.log';
}

function toText(value) {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  if (value === null) return 'null';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch (_) {
      return String(value);
    }
  }
  return String(value);
}

// err.stack 优先，其次 String(err)
function errorDetail(err) {
  if (err === undefined || err === null) return '';
  if (typeof err === 'object' && typeof err.stack === 'string' && err.stack) {
    return err.stack;
  }
  return String(err);
}

/**
 * @param {string} filePath 日志文件绝对路径
 * @returns {{ info: Function, warn: Function, error: Function, path: string }}
 */
function createLogger(filePath) {
  const target = String(filePath);
  let dirReady = false;

  function ensureDir() {
    if (dirReady) return;
    dirReady = true;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
    } catch (_) {
      // 建目录失败也没关系，后续 append 会失败并被吞掉
    }
  }

  function rotateIfNeeded() {
    try {
      const st = fs.statSync(target);
      if (!st.isFile() || st.size <= MAX_BYTES) return;
      const bak = rotatedName(target);
      try {
        fs.rmSync(bak, { force: true });
      } catch (_) {
        // 旧备份删不掉就让 rename 去失败，下面统一吞
      }
      fs.renameSync(target, bak);
    } catch (_) {
      // 文件还不存在 / 被占用：本轮不轮转即可
    }
  }

  function write(level, msg, err) {
    // 组装整行文本（含任何异常，也绝不外抛）
    let line;
    try {
      let text = toText(msg);
      if (err !== undefined) {
        const detail = errorDetail(err);
        if (detail) text = text ? text + ' ' + detail : detail;
      }
      // 折叠换行：一条日志一行，便于按行统计与解析（err.stack 也在同一行）
      text = text.replace(/\r\n|\r|\n/g, ' | ');
      line = '[' + stamp(new Date()) + '] ' + level + ' ' + text + '\n';
    } catch (_) {
      return;
    }

    try {
      ensureDir();
      rotateIfNeeded();
      fs.appendFileSync(target, line, { encoding: 'utf8' });
    } catch (_) {
      // 静默：日志失败不影响主流程
    }
  }

  return {
    info(msg) {
      write(LEVEL_INFO, msg);
    },
    warn(msg) {
      write(LEVEL_WARN, msg);
    },
    error(msg, err) {
      write(LEVEL_ERROR, msg, err);
    },
    path: target,
  };
}

module.exports = { createLogger };
