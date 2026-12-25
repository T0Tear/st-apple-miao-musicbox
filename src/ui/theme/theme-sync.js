/**
 * @module src/ui/theme/theme-sync
 * @layer UI Presentation (Layer 5)
 * @responsibility 同步应用主题 Design Tokens（支持自动采样 SillyTavern 美化 CSS 变量与对比度修正、15 款琉璃八音盒内置配色及日夜模式）
 * @dependencies ./palettes.js
 * @publicExports parseCssColorRgba, syncThemeVariablesOnUiRoot, createSillyTavernThemeWatcher
 */

import { THEME_PALETTES } from './palettes.js?v=1.2.15';

export function parseCssColorRgba(raw, docOpt = null, winOpt = null) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s || s === 'transparent' || s === 'none' || s === 'initial' || s === 'inherit') return null;

  const hexM = s.match(/^#([0-9a-fA-F]{3,8})$/);
  if (hexM) {
    const h = hexM[1];
    if (h.length === 3 || h.length === 4) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
        a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1
      };
    }
    if (h.length === 6 || h.length === 8) {
      return {
        r: parseInt(h.slice(0, 2), 16),
        g: parseInt(h.slice(2, 4), 16),
        b: parseInt(h.slice(4, 6), 16),
        a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
      };
    }
  }

  const rgbM = s.match(/^rgba?\(\s*([0-9.]+)\s*[, ]\s*([0-9.]+)\s*[, ]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.%]+))?\s*\)$/i);
  if (rgbM) {
    let aVal = 1;
    if (rgbM[4] !== undefined) {
      aVal = rgbM[4].includes('%') ? parseFloat(rgbM[4]) / 100 : parseFloat(rgbM[4]);
    }
    return {
      r: Math.max(0, Math.min(255, Math.round(Number(rgbM[1])))),
      g: Math.max(0, Math.min(255, Math.round(Number(rgbM[2])))),
      b: Math.max(0, Math.min(255, Math.round(Number(rgbM[3])))),
      a: Number.isFinite(aVal) ? Math.max(0, Math.min(1, aVal)) : 1
    };
  }

  try {
    const doc = docOpt || (typeof globalThis.document !== 'undefined' ? globalThis.document : null);
    const win = winOpt || (typeof globalThis.window !== 'undefined' ? globalThis.window : null);
    if (doc && doc.body && win && typeof win.getComputedStyle === 'function') {
      const probe = doc.createElement('span');
      probe.style.position = 'fixed';
      probe.style.display = 'none';
      probe.style.color = s;
      doc.body.appendChild(probe);
      const comp = win.getComputedStyle(probe).color;
      probe.remove();
      if (comp && comp !== s) return parseCssColorRgba(comp, null, null);
    }
  } catch (_) {}
  return null;
}

function getLuminance(c) {
  if (!c) return 0;
  return (0.299 * c.r + 0.587 * c.g + 0.114 * c.b) / 255;
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function shiftRgb(c, delta) {
  return { r: clampByte(c.r + delta), g: clampByte(c.g + delta), b: clampByte(c.b + delta), a: 1 };
}

function mixRgb(c1, c2, w1) {
  const w2 = 1 - w1;
  return {
    r: clampByte(c1.r * w1 + c2.r * w2),
    g: clampByte(c1.g * w1 + c2.g * w2),
    b: clampByte(c1.b * w1 + c2.b * w2),
    a: 1
  };
}

function toRgbCss(c) {
  return `rgb(${clampByte(c.r)}, ${clampByte(c.g)}, ${clampByte(c.b)})`;
}

function toRgbaCss(c, alpha) {
  return `rgba(${clampByte(c.r)}, ${clampByte(c.g)}, ${clampByte(c.b)}, ${Number(alpha).toFixed(3)})`;
}

function setTokenPair(uiRoot, shortVar, amVar, value) {
  uiRoot.style.setProperty(shortVar, value);
  uiRoot.style.setProperty(amVar, value);
}

function applyBuiltinPaletteVariables(uiRoot, settings, isLightMode, accentOnly = false) {
  if (!uiRoot) return;
  const pal = THEME_PALETTES[settings && settings.colorPalette] || THEME_PALETTES.purple;
  const scheme = isLightMode ? pal.light : pal.dark;

  if (!accentOnly) {
    setTokenPair(uiRoot, '--bg', '--am-bg', scheme.bg);
    setTokenPair(uiRoot, '--bg2', '--am-bg-elevated', scheme.bg2);
    setTokenPair(uiRoot, '--card', '--am-surface-card', scheme.card);
    setTokenPair(uiRoot, '--border', '--am-border', scheme.border);
    setTokenPair(uiRoot, '--fg', '--am-fg', isLightMode ? '#241f2e' : '#f5f4f9');
    setTokenPair(uiRoot, '--muted', '--am-fg-muted', isLightMode ? '#685f78' : '#a8a2b8');
    setTokenPair(uiRoot, '--inp-bg', '--am-surface-input', isLightMode ? 'rgba(255,255,255,0.92)' : 'rgba(9,10,16,0.52)');
    setTokenPair(uiRoot, '--slider-track', '--am-slider-track', isLightMode ? 'rgba(100,116,139,0.22)' : 'rgba(255,255,255,0.15)');
    setTokenPair(uiRoot, '--backdrop', '--am-backdrop', isLightMode ? 'rgba(15,23,42,0.36)' : 'rgba(7,6,12,0.56)');
    uiRoot.style.setProperty('--btn-bg', isLightMode ? 'rgba(90,68,115,0.065)' : 'rgba(255,255,255,0.068)');
    uiRoot.style.setProperty('--btn-bg-hover', isLightMode ? 'rgba(90,68,115,0.125)' : 'rgba(255,255,255,0.13)');
    uiRoot.style.setProperty('--card-hover', isLightMode ? 'rgba(255,255,255,0.96)' : 'rgba(255,255,255,0.082)');
  }

  setTokenPair(uiRoot, '--card-active', '--am-surface-card-active', scheme.cardActive);
  setTokenPair(uiRoot, '--accent', '--am-accent', scheme.accent);
  setTokenPair(uiRoot, '--accent2', '--am-accent-2', scheme.accent2);
  setTokenPair(uiRoot, '--accent-grad', '--am-accent-grad', scheme.accentGrad || 'linear-gradient(135deg, var(--accent), var(--accent2))');
  setTokenPair(uiRoot, '--accent-soft', '--am-accent-soft', scheme.accentSoft);
  setTokenPair(uiRoot, '--accent-fg', '--am-accent-fg', scheme.accentFg);
  setTokenPair(uiRoot, '--player-bg', '--am-player-bg', scheme.playerBg || scheme.cardActive);
  setTokenPair(uiRoot, '--player-border', '--am-player-border', scheme.playerBorder || scheme.border);

  const accParsed = parseCssColorRgba(scheme.accent);
  const orbBorderCss = accParsed
    ? toRgbaCss(accParsed, isLightMode ? 0.36 : 0.42)
    : scheme.playerBorder || scheme.border;
  uiRoot.style.setProperty('--orb-border', orbBorderCss);
  uiRoot.style.setProperty('--orb-ring', pal.orbRing || pal.dark.accent || scheme.accent);
  uiRoot.style.setProperty('--orb-accent', pal.orbAccent || pal.dark.accent || scheme.accent);
  uiRoot.style.setProperty('--orb-ic-fill', pal.orbFill || pal.dark.accentSoft || scheme.accentSoft);
  uiRoot.style.setProperty('--orb-auto-fg', !isLightMode && pal.orbAccent ? pal.orbAccent : scheme.accent);
  // 选中态琉璃胶囊高亮文字色（明亮主题色直接用饱和主色，深暗酒红/墨绿/水墨在深色下自动提亮保证清晰度）
  uiRoot.style.setProperty('--active-pill-fg', !isLightMode && pal.orbAccent ? pal.orbAccent : scheme.accent);
}

export function syncThemeVariablesOnUiRoot(uiRoot, settings = {}, forceHostResample = false) {
  if (!uiRoot) return;
  const scalePct = Math.max(70, Math.min(140, Number(settings.uiScalePct) || 100));
  const mode = settings.theme || 'auto';
  const animMode = ['auto', 'on', 'off'].includes(settings.uiAnimationMode) ? settings.uiAnimationMode : 'auto';
  if (uiRoot.classList) {
    uiRoot.classList.toggle('am-anim-on', animMode === 'on');
    uiRoot.classList.toggle('am-anim-off', animMode === 'off');
  }
  const themeSig = `${mode}|${scalePct}|${settings.colorPalette || ''}|${settings.overrideAutoAccent ? 1 : 0}|${animMode}`;
  if (!forceHostResample && uiRoot.__amThemeSig === themeSig) {
    return;
  }

  uiRoot.style.setProperty('--am-scale', String((scalePct / 100).toFixed(3)));

  if (mode !== 'auto') {
    const isLightMode = mode === 'light';
    uiRoot.classList.toggle('theme-light', isLightMode);
    applyBuiltinPaletteVariables(uiRoot, settings, isLightMode, false);
    uiRoot.__amThemeSig = themeSig;
    return;
  }

  try {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const getCS = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null;
    if (!getCS || !doc || !doc.documentElement) {
      uiRoot.classList.remove('theme-light');
      applyBuiltinPaletteVariables(uiRoot, settings, false, false);
      uiRoot.__amThemeSig = themeSig;
      return;
    }

    const rootCS = getCS(doc.documentElement);
    const bodyCS = doc.body ? getCS(doc.body) : rootCS;

    const readVar = (name) => {
      const v = (rootCS.getPropertyValue(name) || '').trim() || (bodyCS.getPropertyValue(name) || '').trim();
      return parseCssColorRgba(v, doc, win);
    };
    const readElColor = (sel, prop) => {
      try {
        const el = doc.querySelector(sel);
        if (!el) return null;
        return parseCssColorRgba(getCS(el)[prop], doc, win);
      } catch (_) {
        return null;
      }
    };

    let fgCand =
      readElColor('#chat .mes_text', 'color') ||
      readElColor('#send_textarea', 'color') ||
      readVar('--SmartThemeBodyColor') ||
      parseCssColorRgba(bodyCS.color, doc, win) ||
      { r: 243, g: 244, b: 248, a: 1 };

    const fgLooksDark = getLuminance(fgCand) < 0.46;
    let baseBackdrop = parseCssColorRgba(bodyCS.backgroundColor, doc, win);
    if (!baseBackdrop || baseBackdrop.a < 0.15) {
      const htmlBg = parseCssColorRgba(rootCS.backgroundColor, doc, win);
      baseBackdrop =
        htmlBg && htmlBg.a >= 0.15
          ? htmlBg
          : fgLooksDark
          ? { r: 246, g: 247, b: 251, a: 1 }
          : { r: 21, g: 23, b: 32, a: 1 };
    }

    const bgCandidates = [
      readElColor('.drawer-content', 'backgroundColor'),
      readElColor('#left-nav-panel', 'backgroundColor'),
      readElColor('#right-nav-panel', 'backgroundColor'),
      readElColor('#form_sheld', 'backgroundColor'),
      readElColor('#send_form', 'backgroundColor'),
      readVar('--SmartThemeBlurTintColor'),
      readElColor('#sheld', 'backgroundColor'),
      readElColor('#chat', 'backgroundColor'),
      readVar('--SmartThemeChatTintColor'),
      baseBackdrop
    ];

    let rawBg = null;
    for (let i = 0; i < bgCandidates.length; i++) {
      if (bgCandidates[i] && bgCandidates[i].a > 0.08) {
        rawBg = bgCandidates[i];
        break;
      }
    }
    if (!rawBg) rawBg = baseBackdrop;

    const blendWeight = rawBg.a >= 0.92 ? 1 : Math.max(0.76, rawBg.a);
    const bgRgb = mixRgb(rawBg, baseBackdrop, blendWeight);
    const bgLum = getLuminance(bgRgb);
    const isLight = bgLum > 0.53;

    uiRoot.classList.toggle('theme-light', isLight);

    if (Math.abs(getLuminance(fgCand) - bgLum) < 0.36) {
      fgCand = isLight ? { r: 30, g: 41, b: 59, a: 1 } : { r: 243, g: 244, b: 248, a: 1 };
    }

    let mutedCand = readVar('--SmartThemeEmColor') || readElColor('#chat .mes_text em', 'color');
    if (!mutedCand || Math.abs(getLuminance(mutedCand) - bgLum) < 0.22) {
      mutedCand = mixRgb(fgCand, bgRgb, 0.62);
    }

    const accCandidates = [
      readVar('--ac-style-color-main'),
      readVar('--theme-accent'),
      readVar('--primary-color'),
      readVar('--accent-color'),
      readVar('--SmartThemeQuoteColor'),
      readElColor('#send_but', 'color'),
      readElColor('.menu_button', 'backgroundColor'),
      readElColor('#top-bar', 'borderBottomColor')
    ];

    let accRgb = null;
    for (let i = 0; i < accCandidates.length; i++) {
      const c = accCandidates[i];
      if (!c || c.a < 0.15) continue;
      const sat = Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);
      const lumDiff = Math.abs(getLuminance(c) - bgLum);
      if (sat >= 24 || (sat >= 10 && lumDiff >= 0.25)) {
        accRgb = { r: c.r, g: c.g, b: c.b, a: 1 };
        break;
      }
    }

    if (!accRgb) {
      accRgb = isLight
        ? mixRgb({ r: 91, g: 103, b: 138, a: 1 }, fgCand, 0.72)
        : mixRgb({ r: 132, g: 142, b: 178, a: 1 }, fgCand, 0.68);
    }

    const accLum = getLuminance(accRgb);
    let btnAccRgb = accRgb;
    if (accLum > 0.62) {
      btnAccRgb = shiftRgb(accRgb, -Math.round((accLum - 0.52) * 180));
    } else if (accLum < 0.14) {
      btnAccRgb = shiftRgb(accRgb, 42);
    }

    const bg2Rgb = isLight ? shiftRgb(bgRgb, -9) : shiftRgb(bgRgb, -8);
    const cardRgb = isLight
      ? mixRgb({ r: 255, g: 255, b: 255, a: 1 }, bgRgb, 0.72)
      : mixRgb({ r: 255, g: 255, b: 255, a: 1 }, bgRgb, 0.055);
    const cardHoverRgb = isLight
      ? mixRgb({ r: 255, g: 255, b: 255, a: 1 }, bgRgb, 0.92)
      : mixRgb({ r: 255, g: 255, b: 255, a: 1 }, bgRgb, 0.09);
    const inpRgb = isLight
      ? mixRgb({ r: 255, g: 255, b: 255, a: 1 }, bgRgb, 0.90)
      : shiftRgb(bgRgb, -11);

    const stBorder = readVar('--SmartThemeBorderColor') || readElColor('.drawer-content', 'borderColor');
    const borderCss =
      stBorder && stBorder.a > 0.05
        ? toRgbaCss(stBorder, Math.max(0.16, Math.min(0.38, stBorder.a)))
        : isLight
        ? toRgbaCss(btnAccRgb, 0.2)
        : 'rgba(255, 255, 255, 0.13)';

    const accFg = isLight ? shiftRgb(btnAccRgb, -42) : shiftRgb(btnAccRgb, 62);
    const acc2Rgb = shiftRgb(btnAccRgb, -18);
    const playerGradCss = `linear-gradient(135deg, ${toRgbaCss(btnAccRgb, isLight ? 0.14 : 0.17)}, ${toRgbaCss(acc2Rgb, isLight ? 0.07 : 0.08)})`;

    setTokenPair(uiRoot, '--bg', '--am-bg', toRgbCss(bgRgb));
    setTokenPair(uiRoot, '--bg2', '--am-bg-elevated', toRgbCss(bg2Rgb));
    setTokenPair(uiRoot, '--card', '--am-surface-card', toRgbCss(cardRgb));
    setTokenPair(uiRoot, '--card-active', '--am-surface-card-active', toRgbaCss(btnAccRgb, isLight ? 0.12 : 0.18));
    setTokenPair(uiRoot, '--border', '--am-border', borderCss);
    setTokenPair(uiRoot, '--fg', '--am-fg', toRgbCss(fgCand));
    setTokenPair(uiRoot, '--muted', '--am-fg-muted', toRgbCss(mutedCand));
    setTokenPair(uiRoot, '--accent', '--am-accent', toRgbCss(btnAccRgb));
    setTokenPair(uiRoot, '--accent2', '--am-accent-2', toRgbCss(acc2Rgb));
    setTokenPair(uiRoot, '--accent-grad', '--am-accent-grad', 'linear-gradient(135deg, var(--accent), var(--accent2))');
    setTokenPair(uiRoot, '--accent-soft', '--am-accent-soft', toRgbaCss(btnAccRgb, isLight ? 0.14 : 0.23));
    setTokenPair(uiRoot, '--accent-fg', '--am-accent-fg', toRgbCss(accFg));
    setTokenPair(uiRoot, '--inp-bg', '--am-surface-input', toRgbCss(inpRgb));
    setTokenPair(uiRoot, '--slider-track', '--am-slider-track', isLight ? 'rgba(100, 116, 139, 0.22)' : 'rgba(255, 255, 255, 0.16)');
    setTokenPair(uiRoot, '--backdrop', '--am-backdrop', isLight ? 'rgba(15, 23, 42, 0.34)' : 'rgba(7, 6, 12, 0.56)');
    setTokenPair(uiRoot, '--player-bg', '--am-player-bg', playerGradCss);
    setTokenPair(uiRoot, '--player-border', '--am-player-border', toRgbaCss(btnAccRgb, isLight ? 0.28 : 0.36));

    uiRoot.style.setProperty('--btn-bg', isLight ? toRgbaCss(btnAccRgb, 0.065) : 'rgba(255, 255, 255, 0.068)');
    uiRoot.style.setProperty('--btn-bg-hover', isLight ? toRgbaCss(btnAccRgb, 0.125) : 'rgba(255, 255, 255, 0.13)');
    uiRoot.style.setProperty('--card-hover', toRgbCss(cardHoverRgb));
    uiRoot.style.setProperty('--orb-border', toRgbaCss(btnAccRgb, isLight ? 0.36 : 0.44));

    let orbAutoFgRgb = btnAccRgb;
    if (Math.abs(getLuminance(orbAutoFgRgb) - bgLum) < 0.24) {
      orbAutoFgRgb = mixRgb(fgCand, btnAccRgb, 0.65);
    }
    uiRoot.style.setProperty('--orb-auto-fg', toRgbCss(orbAutoFgRgb));

    const orbDarkVisRgb = getLuminance(btnAccRgb) < 0.28 ? shiftRgb(btnAccRgb, 85) : btnAccRgb;
    uiRoot.style.setProperty('--orb-ring', toRgbCss(orbDarkVisRgb));
    uiRoot.style.setProperty('--orb-accent', toRgbCss(orbDarkVisRgb));
    uiRoot.style.setProperty('--orb-ic-fill', toRgbaCss(orbDarkVisRgb, 0.24));
    uiRoot.style.setProperty('--active-pill-fg', isLight ? toRgbCss(btnAccRgb) : toRgbCss(orbDarkVisRgb));

    if (settings.overrideAutoAccent) {
      applyBuiltinPaletteVariables(uiRoot, settings, isLight, true);
    }
    uiRoot.__amThemeSig = themeSig;
  } catch (_) {}
}

export function createSillyTavernThemeWatcher({ store, getUiRoot, onThemeResynced }) {
  let observer = null;
  let syncTimer = null;
  let bootTimers = [];
  let unhookVis = null;
  let pendingResampleOnOpen = false;

  function runSync() {
    pendingResampleOnOpen = false;
    const root = getUiRoot();
    if (root) {
      syncThemeVariablesOnUiRoot(root, store.getState().settings, true);
      if (typeof onThemeResynced === 'function') {
        try { onThemeResynced(); } catch (_) {}
      }
    }
  }

  function mount() {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    runSync();

    bootTimers = [350, 1200].map((ms) =>
      setTimeout(() => {
        runSync();
      }, ms)
    );

    if (!win || typeof win.MutationObserver !== 'function' || !doc) return;

    const onVisChange = () => {
      if (!doc.hidden && pendingResampleOnOpen && store.getState().modalOpen) {
        runSync();
      }
    };
    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisChange);
      unhookVis = () => doc.removeEventListener('visibilitychange', onVisChange);
    }

    const scheduleResync = (records) => {
      const st = store.getState();
      if (st.settings && st.settings.theme !== 'auto') return;
      if (doc.hidden) {
        pendingResampleOnOpen = true;
        return;
      }
      // 当音乐盒主窗口处于收起状态时，若仅是 <head> 内酒馆前端卡/正则脚本动态刷 <style>，延迟到下次打开面板时再重采样，避免聊天期间强制同步回流
      if (!st.modalOpen && Array.isArray(records) && records.length > 0) {
        const onlyHeadMutations = records.every((r) => {
          const tg = r && r.target;
          return tg === doc.head || (doc.head && tg && typeof doc.head.contains === 'function' && doc.head.contains(tg));
        });
        if (onlyHeadMutations) {
          pendingResampleOnOpen = true;
          return;
        }
      }
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(() => {
        syncTimer = null;
        runSync();
      }, 220);
    };

    observer = new win.MutationObserver(scheduleResync);
    try {
      if (doc.documentElement) {
        observer.observe(doc.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
      }
      if (doc.body) {
        observer.observe(doc.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
      }
      if (doc.head) {
        observer.observe(doc.head, { childList: true, subtree: true });
      }
    } catch (_) {}
  }

  function destroy() {
    if (unhookVis) {
      unhookVis();
      unhookVis = null;
    }
    bootTimers.forEach((tid) => clearTimeout(tid));
    bootTimers = [];
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    if (observer) {
      try { observer.disconnect(); } catch (_) {}
      observer = null;
    }
  }

  return {
    mount,
    destroy,
    flushIfPending: () => {
      if (pendingResampleOnOpen) runSync();
    },
    resyncNow: () => {
      runSync();
    }
  };
}
