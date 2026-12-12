'use strict';

/**
 * 右键菜单支持（纯函数 + 一段注入脚本，不含 electron 依赖）。
 *
 * 背景：WebUI 自带一套自定义右键菜单，但它只在
 *   matchMedia('(hover: hover) and (pointer: fine) and (not (any-pointer: coarse))')
 * 成立时才启用。带触摸屏的机器上 any-pointer: coarse 为真 → 菜单被关掉。
 * 浏览器里此时会退回 Chromium 的原生菜单，用户仍有反应；Electron 没有原生菜单，
 * 于是「右键完全没反应」。
 *
 * 解决：
 *   1. 默认放行该媒体查询（注入脚本），让 WebUI 自己的菜单出现 —— 风格天然一致；
 *   2. 若用户在 WebUI 里关掉了自定义菜单，则由壳提供一份原生菜单兜底。
 */

/** 只改写含 any-pointer: coarse 的查询，其它（配色/动效偏好）原样透传 */
function buildPatchScript() {
  return [
    '(() => {',
    '  if (window.__snowlumaCtxPatched) return "already";',
    '  window.__snowlumaCtxPatched = true;',
    '  try {',
    '    const orig = window.matchMedia.bind(window);',
    '    window.matchMedia = function (q) {',
    '      try {',
    '        if (typeof q === "string" && q.indexOf("any-pointer: coarse") !== -1) {',
    '          const m = orig(q);',
    '          try { Object.defineProperty(m, "matches", { get: function () { return true; }, configurable: true }); } catch (e) {}',
    '          return m;',
    '        }',
    '      } catch (e) {}',
    '      return orig(q);',
    '    };',
    '  } catch (e) {}',
    '  return "patched";',
    '})();',
  ].join('\n');
}

/**
 * 原生右键菜单模板（仅当 WebUI 自定义菜单被用户关闭时使用）。
 * 只返回普通对象，由调用方交给 Menu.buildFromTemplate。
 *
 * @param {{isEditable:boolean, selectionText:string, linkURL:string, mediaType:string, pageURL:string}} params
 * @param {{openExternal?:(url:string)=>void, reload?:()=>void, copyText?:(t:string)=>void, inspect?:()=>void}} actions
 */
function buildTemplate(params, actions) {
  const p = params || {};
  const a = actions || {};
  const items = [];

  const editable = p.isEditable === true;
  const hasSelection = typeof p.selectionText === 'string' && p.selectionText.trim() !== '';

  if (editable) {
    items.push({ role: 'undo', label: '撤销' });
    items.push({ role: 'redo', label: '重做' });
    items.push({ type: 'separator' });
    items.push({ role: 'cut', label: '剪切' });
  }

  if (editable || hasSelection) {
    items.push({ role: 'copy', label: '复制' });
  }

  if (editable) {
    items.push({ role: 'paste', label: '粘贴' });
    items.push({ type: 'separator' });
    items.push({ role: 'selectAll', label: '全选' });
  }

  if (typeof p.linkURL === 'string' && p.linkURL !== '') {
    if (items.length > 0) items.push({ type: 'separator' });
    items.push({
      label: '在浏览器中打开链接',
      click: function onClick() {
        if (typeof a.openExternal === 'function') a.openExternal(p.linkURL);
      },
    });
    items.push({
      label: '复制链接地址',
      click: function onCopyLink() {
        if (typeof a.copyText === 'function') a.copyText(p.linkURL);
      },
    });
  }

  if (p.mediaType === 'image' && typeof p.srcURL === 'string' && p.srcURL !== '') {
    if (items.length > 0) items.push({ type: 'separator' });
    items.push({ role: 'copyImage', label: '复制图片' });
    items.push({
      label: '复制图片地址',
      click: function onCopyImageUrl() {
        if (typeof a.copyText === 'function') a.copyText(p.srcURL);
      },
    });
  }

  if (items.length > 0) items.push({ type: 'separator' });
  items.push({
    label: '刷新页面',
    click: function onReload() {
      if (typeof a.reload === 'function') a.reload();
    },
  });
  items.push({
    label: '复制页面地址',
    click: function onCopyPageUrl() {
      if (typeof a.copyText === 'function') a.copyText(p.pageURL || '');
    },
  });
  items.push({
    label: '检查元素',
    click: function onInspect() {
      if (typeof a.inspect === 'function') a.inspect();
    },
  });

  return items;
}

module.exports = { buildPatchScript, buildTemplate };
