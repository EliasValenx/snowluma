'use strict';

/**
 * build/make-icon.mjs —— 从 SnowLuma 的 logo.png 生成多尺寸 build/icon.ico
 *
 * 依赖：仅 node:* 与 node:child_process；外部仅用本机 PATH 上的 ffmpeg 与 python3(标准库)。
 * 源图只读：任何情况下都不会写回 SnowLuma 目录。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ICO_OUT = path.join(HERE, 'icon.ico');
const PNG_OUT = path.join(HERE, 'icon-256.png');

// 源图：只读，绝不修改。
// 优先级：SNOWLUMA_LOGO 环境变量 > SNOWLUMA_ROOT\client\logo.png > 本机默认路径
const DEFAULT_ROOT = path.join(os.homedir(), 'Desktop', 'SnowLuma-v2.4.2-win-x64');
const SRC =
  process.env.SNOWLUMA_LOGO ||
  path.join(process.env.SNOWLUMA_ROOT || DEFAULT_ROOT, 'client', 'logo.png');

// ICO 内包含的尺寸（升序）
const SIZES = [16, 24, 32, 48, 64, 128, 256];

function fail(msg) {
  console.error('[make-icon] 失败：' + msg);
  process.exit(1);
}

function run(exe, args, opts) {
  const r = spawnSync(exe, args, Object.assign({ encoding: 'utf8', windowsHide: true }, opts || {}));
  if (r.error) {
    if (r.error.code === 'ENOENT') return { ok: false, enoent: true, stdout: '', stderr: '' };
    return { ok: false, enoent: false, stdout: '', stderr: String(r.error.message) };
  }
  return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function resolveExe(name) {
  for (const candidate of [name, name + '.exe']) {
    const r = run(candidate, ['-version']);
    if (!r.enoent) return { exe: candidate };
  }
  return null;
}

/** ffmpeg 存在性检查：不在 PATH 时给出明确中文提示 */
function requireFfmpeg() {
  const found = resolveExe('ffmpeg');
  if (!found) {
    fail('未找到 ffmpeg，请确认已安装并已加入 PATH（本脚本不带缩放实现，无法降级）。');
  }
  return found.exe;
}

function requirePython() {
  for (const candidate of ['python', 'python3', 'python.exe']) {
    const r = run(candidate, ['-c', 'import sys;sys.stdout.write(sys.version.split()[0])']);
    if (!r.enoent && r.ok) return { exe: candidate, version: r.stdout.trim() };
  }
  fail('未找到可用的 python（需要 Python 3，且仅使用标准库）。');
  return null;
}

function ffmpegScale(ffmpegExe, src, size, outFile) {
  const r = run(ffmpegExe, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', src,
    '-vf', 'scale=' + size + ':' + size + ':flags=lanczos',
    '-f', 'rawvideo', '-pix_fmt', 'rgba',
    outFile,
  ]);
  if (!r.ok) {
    fail('ffmpeg 缩放 ' + size + 'x' + size + ' 失败：\n' + (r.stderr || '（无 stderr 输出）'));
  }
  const expect = size * size * 4;
  const stat = fs.statSync(outFile);
  if (stat.size !== expect) {
    fail('rawvideo 尺寸不符：' + size + 'x' + size + ' 期望 ' + expect + ' 字节，实际 ' + stat.size);
  }
  return stat.size;
}

function ffmpegPng(ffmpegExe, src, outFile) {
  const r = run(ffmpegExe, [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', src,
    '-vf', 'scale=256:256:flags=lanczos',
    outFile,
  ]);
  if (!r.ok) fail('生成 icon-256.png 失败：\n' + (r.stderr || '（无 stderr 输出）'));
  return fs.statSync(outFile).size;
}

/* ------------------------------------------------------------------ *
 * 内嵌 Python（仅 stdlib：struct / sys / zlib / os）
 * 1) 16/24/32/40/48 加圆角 alpha 蒙版（radius = size*0.22，3x3 超采样抗锯齿）
 * 2) 拼 32bpp BMP DIB + 1bpp AND mask 的多尺寸 ICO
 * 通过 base64 传递源码，彻底避免命令行引号转义问题。
 * ------------------------------------------------------------------ */
const PY_SOURCE = [
  'import os',
  'import struct',
  'import sys',
  '',
  'MASK_SIZES = (16, 24, 32, 40, 48)',
  'SIZES = (16, 24, 32, 48, 64, 128, 256)',
  '',
  'tmpdir = sys.argv[1]',
  'out_path = sys.argv[2]',
  '',
  '',
  'def inside_rounded(x, y, size, r):',
  '    if x < 0.0 or y < 0.0 or x > float(size) or y > float(size):',
  '        return False',
  '    cx = r if x < r else (float(size) - r if x > float(size) - r else x)',
  '    cy = r if y < r else (float(size) - r if y > float(size) - r else y)',
  '    dx = x - cx',
  '    dy = y - cy',
  '    if dx == 0.0 and dy == 0.0:',
  '        return True',
  '    return dx * dx + dy * dy <= r * r',
  '',
  '',
  'def apply_round_mask(buf, size):',
  '    if size not in MASK_SIZES:',
  '        return buf',
  '    r = float(size) * 0.22',
  '    out = bytearray(buf)',
  '    step = 1.0 / 3.0',
  '    for py in range(size):',
  '        base = py * size * 4',
  '        for px in range(size):',
  '            hit = 0',
  '            for sy in range(3):',
  '                y = py + (sy + 0.5) * step',
  '                for sx in range(3):',
  '                    x = px + (sx + 0.5) * step',
  '                    if inside_rounded(x, y, size, r):',
  '                        hit += 1',
  '            cov = (hit * 255 + 4) // 9',
  '            i = base + px * 4 + 3',
  '            if cov >= 255:',
  '                out[i] = 255',
  '            elif cov <= 0:',
  '                out[i] = 0',
  '            else:',
  '                out[i] = (buf[i] * cov + 127) // 255',
  '    return bytes(out)',
  '',
  '',
  'def build_dib(buf, size):',
  '    header = struct.pack("<IiiHHIIiiII", 40, size, size * 2, 1, 32, 0, size * size * 4, 0, 0, 0, 0)',
  '    rowbytes = size * 4',
  '    pad = (-rowbytes) % 4',
  '    rows = bytearray()',
  '    for py in range(size - 1, -1, -1):',
  '        off = py * rowbytes',
  '        for px in range(size):',
  '            i = off + px * 4',
  '            rows += bytes((buf[i + 2], buf[i + 1], buf[i], buf[i + 3]))',
  '        if pad:',
  '            rows += b"\\x00" * pad',
  '    mask_rowbytes = ((size + 31) // 32) * 4',
  '    mask = b"\\x00" * (mask_rowbytes * size)',
  '    return header + bytes(rows) + mask',
  '',
  '',
  'blobs = []',
  'total_px = 0',
  'for size in SIZES:',
  '    fp = os.path.join(tmpdir, str(size) + ".rgba")',
  '    with open(fp, "rb") as f:',
  '        raw = f.read()',
  '    if len(raw) != size * size * 4:',
  '        raise SystemExit("rgba size mismatch at " + str(size))',
  '    masked = apply_round_mask(raw, size)',
  '    dib = build_dib(masked, size)',
  '    blobs.append((size, dib))',
  '    total_px += size * size',
  '    print("  %3dx%-3d  %8d bytes  (mask=%s)" % (size, size, len(dib), "yes" if size in MASK_SIZES else "no"))',
  '',
  'count = len(blobs)',
  'offset = 6 + 16 * count',
  'entries = bytearray()',
  'body = bytearray()',
  'for size, dib in blobs:',
  '    w = 0 if size >= 256 else size',
  '    h = 0 if size >= 256 else size',
  '    entries += struct.pack("<BBBBHHII", w, h, 0, 0, 1, 32, len(dib), offset)',
  '    body += dib',
  '    offset += len(dib)',
  '',
  'ico = struct.pack("<HHH", 0, 1, count) + bytes(entries) + bytes(body)',
  'with open(out_path, "wb") as f:',
  '    f.write(ico)',
  'print("sizes        : " + ", ".join(str(s) for s in SIZES))',
  'print("pixels total : " + str(total_px))',
  'print("ico bytes    : " + str(len(ico)))',
].join('\n');

function runPython(pyExe, tmpDir) {
  const b64 = Buffer.from(PY_SOURCE, 'utf8').toString('base64');
  // argv[1] 是 base64 源码本身，解码后从 argv 中移除，让内嵌脚本仍按 argv[1]=tmpdir / argv[2]=输出路径取参
  const bootstrap =
    'import base64,sys;src=base64.b64decode(sys.argv[1]).decode("utf-8");del sys.argv[1];' +
    'exec(compile(src,"<make-icon>","exec"))';
  const r = spawnSync(pyExe, ['-c', bootstrap, b64, tmpDir, ICO_OUT], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error) fail('调用 python 失败：' + r.error.message);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0) {
    fail('python 后处理失败（退出码 ' + r.status + '）：\n' + (r.stderr || ''));
  }
}

function main() {
  console.log('[make-icon] 源图（只读）: ' + SRC);
  if (!fs.existsSync(SRC)) fail('源图不存在：' + SRC);

  const ffmpegExe = requireFfmpeg();
  const py = requirePython();
  console.log('[make-icon] ffmpeg: ' + ffmpegExe + ' / python: ' + py.exe + ' ' + py.version);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snowluma-icon-'));
  const cleanup = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响产物 */
    }
  };

  try {
    console.log('[make-icon] 生成 RGBA 原始数据:');
    for (const size of SIZES) {
      const file = path.join(tmpDir, size + '.rgba');
      const bytes = ffmpegScale(ffmpegExe, SRC, size, file);
      console.log('  ' + String(size).padStart(3) + 'x' + String(size).padEnd(3) + '  ' + bytes + ' rgba bytes');
    }

    const pngBytes = ffmpegPng(ffmpegExe, SRC, PNG_OUT);
    console.log('[make-icon] icon-256.png: ' + pngBytes + ' bytes -> ' + PNG_OUT);

    console.log('[make-icon] python 拼装 ICO:');
    runPython(py.exe, tmpDir);

    const icoBytes = fs.statSync(ICO_OUT).size;
    console.log('[make-icon] ICO 总大小: ' + icoBytes + ' bytes -> ' + ICO_OUT);
    console.log('[make-icon] 完成。');
  } finally {
    cleanup();
  }
}

main();
