'use strict';

/**
 * 主题解析（纯函数，可被纯 Node 直接单测）。
 *
 * 目的：让 Electron 的原生窗口装饰（标题栏、窗口背景、关闭确认框）与 WebUI 自身
 * 的 appearance 设置保持一致 —— 页面是深色时标题栏不能还是白的。
 *
 * 规则与 client/index.html 的预渲染脚本保持一致：
 *   1. 非默认调色板直接决定明暗（有三个浅色调色板是例外）；
 *   2. 否则看 appearance.mode（light / dark / system）；
 *   3. system 时以调用方传入的系统实际明暗为准。
 */

const LIGHT_PALETTES = ['catppuccin-latte', 'rose-pine-dawn', 'everforest-light'];

/** 与 client/index.html 里 <meta name="theme-color"> 的取值一致 */
const BG = { light: '#f4f7fb', dark: '#0a0f1a' };

/** 强调色预设。未收录的预设一律回退到 SnowLuma 默认的薰衣草紫 */
const ACCENT_PRESETS = {
  lavender: '#8561bd',
};

const DEFAULT_ACCENT = '#8561bd';

/** 从 appearance 里取强调色（支持 #rgb / #rrggbb，不合法则回退） */
function resolveAccent(appearance) {
  const a = appearance || {};
  if (a.accentMode === 'custom' && typeof a.accentCustom === 'string') {
    const hex = a.accentCustom.trim();
    if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return normalizeHex(hex);
  }
  const key = typeof a.accentPreset === 'string' ? a.accentPreset : '';
  return ACCENT_PRESETS[key] || DEFAULT_ACCENT;
}

function normalizeHex(hex) {
  const h = hex.toLowerCase();
  if (h.length === 4) return '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
  return h;
}

/**
 * @param {{appearance?: object, systemDark?: boolean}} input
 * @returns {{isDark: boolean, themeSource: 'light'|'dark'|'system', bg: string, accent: string, palette: string}}
 */
function resolveTheme(input) {
  const appearance = (input && input.appearance) || {};
  const systemDark = !!(input && input.systemDark);
  const palette = typeof appearance.palette === 'string' ? appearance.palette : 'default';
  const mode = typeof appearance.mode === 'string' ? appearance.mode : 'system';

  let isDark;
  if (palette && palette !== 'default') {
    isDark = LIGHT_PALETTES.indexOf(palette) === -1;
  } else if (mode === 'dark') {
    isDark = true;
  } else if (mode === 'light') {
    isDark = false;
  } else {
    isDark = systemDark;
  }

  // themeSource 用「页面实际明暗」而不是原样转发 mode：
  // 页面被调色板强制成深色时，标题栏也必须跟着深色。
  const themeSource = palette && palette !== 'default' ? (isDark ? 'dark' : 'light') : mode === 'system' ? 'system' : mode;

  return {
    isDark: isDark,
    themeSource: themeSource === 'dark' || themeSource === 'light' ? themeSource : 'system',
    bg: isDark ? BG.dark : BG.light,
    accent: resolveAccent(appearance),
    palette: palette,
  };
}

module.exports = { resolveTheme, resolveAccent, LIGHT_PALETTES, BG, DEFAULT_ACCENT };
