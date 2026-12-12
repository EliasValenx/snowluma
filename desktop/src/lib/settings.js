'use strict';

/**
 * JSON 配置持久化（纯 Node，不依赖 electron）。
 *
 * 契约：createSettings(filePath, defaults) -> {
 *   get(key), set(key, val), setMany(obj), all(), save(), reload(), path
 * }
 *
 * 行为：
 *  - 文件不存在 -> 用 defaults 建盘
 *  - JSON 解析失败 -> 坏文件改名 `<file>.corrupt`，再用 defaults 重建（绝不抛异常）
 *  - save() 原子写：先写 `<file>.tmp`，再 renameSync 覆盖
 *  - get/set 支持点路径 `'windowBounds.x'`；set 不自动落盘，但 set 后 get 立即可见
 *  - all() 返回深拷贝，调用方修改不会污染内部状态
 */

const fs = require('node:fs');
const path = require('node:path');

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.prototype.toString.call(value) === '[object Object]';
}

function deepClone(value) {
  if (Array.isArray(value)) {
    const arr = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) arr[i] = deepClone(value[i]);
    return arr;
  }
  if (isPlainObject(value)) {
    const obj = {};
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) obj[keys[i]] = deepClone(value[keys[i]]);
    return obj;
  }
  return value;
}

// defaults 为底，parsed 覆盖（对象递归合并）
function mergeDeep(base, over) {
  if (!isPlainObject(base)) return over === undefined ? deepClone(base) : deepClone(over);
  const out = {};
  const baseKeys = Object.keys(base);
  for (let i = 0; i < baseKeys.length; i += 1) {
    out[baseKeys[i]] = deepClone(base[baseKeys[i]]);
  }
  if (!isPlainObject(over)) return out;
  const overKeys = Object.keys(over);
  for (let i = 0; i < overKeys.length; i += 1) {
    const k = overKeys[i];
    if (isPlainObject(out[k]) && isPlainObject(over[k])) {
      out[k] = mergeDeep(out[k], over[k]);
    } else {
      out[k] = deepClone(over[k]);
    }
  }
  return out;
}

// 'a.b.c' -> ['a','b','c']，忽略空段
function splitKey(key) {
  const raw = String(key);
  const parts = raw.split('.');
  const segs = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] !== '') segs.push(parts[i]);
  }
  return segs;
}

// 防原型链污染：这些段一律拒绝
function isUnsafeSegment(seg) {
  return seg === '__proto__' || seg === 'constructor' || seg === 'prototype';
}

function hasUnsafeSegment(segs) {
  for (let i = 0; i < segs.length; i += 1) {
    if (isUnsafeSegment(segs[i])) return true;
  }
  return false;
}

function readPath(root, segs) {
  let cur = root;
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (cur === null || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function writePath(root, segs, value) {
  let cur = root;
  for (let i = 0; i < segs.length - 1; i += 1) {
    const seg = segs[i];
    const next = Object.prototype.hasOwnProperty.call(cur, seg) ? cur[seg] : undefined;
    if (!isPlainObject(next)) cur[seg] = {};
    cur = cur[seg];
  }
  const last = segs[segs.length - 1];
  Object.defineProperty(cur, last, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// 原子写：<file>.tmp -> rename 覆盖
function atomicWriteSync(file, text) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8' });
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_) {
      // 清理失败无所谓
    }
    throw err;
  }
}

/**
 * @param {string} filePath 配置文件绝对路径
 * @param {object} [defaults] 默认值（首次建盘 / 解析失败后用）
 */
function createSettings(filePath, defaults) {
  const target = String(filePath);
  const fallback = deepClone(isPlainObject(defaults) ? defaults : {});
  let state = deepClone(fallback);

  function persist() {
    try {
      atomicWriteSync(target, JSON.stringify(state, null, 2) + '\n');
      return true;
    } catch (_) {
      return false;
    }
  }

  function backUpCorrupt() {
    const bak = target + '.corrupt';
    try {
      fs.rmSync(bak, { force: true });
    } catch (_) {
      // 旧备份删不掉就让 rename 去失败，下面统一吞
    }
    try {
      fs.renameSync(target, bak);
    } catch (_) {
      // 备份失败不影响后续重建
    }
  }

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(target, 'utf8');
    } catch (err) {
      // 文件不存在 -> 用 defaults 建盘；其它读错误 -> 内存退回 defaults，不覆盖磁盘
      state = deepClone(fallback);
      if (err && err.code === 'ENOENT') persist();
      return;
    }

    let text = '';
    try {
      text = String(raw).replace(/^\uFEFF/, '').trim();
    } catch (_) {
      text = '';
    }

    // 空文件：按「无内容」处理，直接写 defaults，不算损坏
    if (text === '') {
      state = deepClone(fallback);
      persist();
      return;
    }

    let parsed;
    let parsedOk = false;
    try {
      parsed = JSON.parse(text);
      parsedOk = true;
    } catch (_) {
      parsedOk = false;
    }

    // 解析失败或顶层不是对象：备份坏文件，再用 defaults 重建
    if (!parsedOk || !isPlainObject(parsed)) {
      backUpCorrupt();
      state = deepClone(fallback);
      persist();
      return;
    }

    state = mergeDeep(fallback, parsed);
  }

  try {
    load();
  } catch (_) {
    // 兜底：构造期绝不抛异常
    state = deepClone(fallback);
  }

  return {
    get(key) {
      if (key === undefined || key === null || key === '') return deepClone(state);
      const segs = splitKey(key);
      if (segs.length === 0 || hasUnsafeSegment(segs)) return undefined;
      const value = readPath(state, segs);
      if (value === null || typeof value !== 'object') return value;
      return deepClone(value);
    },

    // 只改内存，不落盘；返回是否写入成功
    set(key, val) {
      const segs = splitKey(key);
      if (segs.length === 0 || hasUnsafeSegment(segs)) return false;
      writePath(state, segs, deepClone(val));
      return true;
    },

    // 批量 set（同样是内存操作），key 支持点路径
    setMany(obj) {
      if (!isPlainObject(obj)) return false;
      const keys = Object.keys(obj);
      for (let i = 0; i < keys.length; i += 1) {
        const segs = splitKey(keys[i]);
        if (segs.length === 0 || hasUnsafeSegment(segs)) continue;
        writePath(state, segs, deepClone(obj[keys[i]]));
      }
      return true;
    },

    all() {
      return deepClone(state);
    },

    save() {
      return persist();
    },

    reload() {
      try {
        load();
      } catch (_) {
        state = deepClone(fallback);
      }
      return deepClone(state);
    },

    path: target,
  };
}

module.exports = { createSettings };
