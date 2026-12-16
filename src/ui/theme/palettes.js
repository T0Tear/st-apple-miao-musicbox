/**
 * @module src/ui/theme/palettes
 * @layer UI Presentation (Layer 5)
 * @responsibility 完整定义 15 款琉璃八音盒高定主题调色板、16 款应用 SVG 图标预设及 31 个界面控件 SVG 图标常量
 * @dependencies None (纯静态受信视觉常量)
 * @publicExports THEME_PALETTES, APP_ICON_PRESETS, UI_ICONS, getUserAppIconSvg
 */

export const UI_ICONS = Object.freeze({
  back: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></svg>',
  mini: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M12 4v6m0 0l-3-3m3 3l3-3"/></svg>',
  fullscreen: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>',
  exitFs: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>',
  drawer: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  sun: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41"/></svg>',
  moon: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  play: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
  pause: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  prev: '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="4.5" y="5" width="2.5" height="14" rx="1"/><polygon points="19 4 9 12 19 20 19 4"/></svg>',
  next: '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 4 15 12 5 20 5 4"/><rect x="17" y="5" width="2.5" height="14" rx="1"/></svg>',
  volOn: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
  volOff: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>',
  search: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  chevUp: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>',
  chevDown: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
  palette: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1.01-.23-.26-.38-.61-.38-.99 0-.83.67-1.5 1.5-1.5H16c3.31 0 6-2.69 6-6 0-4.96-4.49-9-10-9z"/></svg>',
  loopList: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
  loopSingle: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/><path d="M11 10.5l1.5-1v5"/></svg>',
  loopShuffle: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg>',
  loopFolder: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><path d="M9.5 13.5h5m0 0l-1.8-1.8m1.8 1.8l-1.8 1.8"/></svg>',
  starOutline: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  starFilled: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
  editPen: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  folderMove: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  heartOutline: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>',
  heartFilled: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>',
  download: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  trash: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  tag: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>',
  close: '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
});

export const APP_ICON_PRESETS = Object.freeze([
  {
    id: 'apple',
    label: '苹果(默认)',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 6.5C11.9 4.5 13 3.1 14.5 2.7" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><path d="M12.4 5.7C13.9 3.9 16.7 3.8 17.8 5.2C16.5 6.8 14.1 6.9 12.4 5.7Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 7.2C9.8 6.1 6.5 6.8 5.2 9.5C3.8 12.4 4.7 16.8 7.4 19.3C8.8 20.6 10.5 20.7 12 19.7C13.5 20.7 15.2 20.6 16.6 19.3C19.3 16.8 20.2 12.4 18.8 9.5C17.5 6.8 14.2 6.1 12 7.2Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M7.8 10.3A4.3 4.3 0 0 0 7.3 13.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" opacity="0.85"/></svg>'
  },
  {
    id: 'kitty',
    label: '喵喵',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M4.6 10.6L3.8 4.2L9.2 7.3A8.8 8.8 0 0 1 14.8 7.3L20.2 4.2L19.4 10.6C20.2 12 20.4 13.7 19.9 15.4C18.9 18.6 15.8 20.4 12 20.4C8.2 20.4 5.1 18.6 4.1 15.4C3.6 13.7 3.8 12 4.6 10.6Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="8.8" cy="13" r="1.15" fill="currentColor"/><circle cx="15.2" cy="13" r="1.15" fill="currentColor"/><path d="M10.4 15.5Q11.2 16.5 12 15.6Q12.8 16.5 13.6 15.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M2.2 13.2L5.2 13.6M2.4 15.6L5.3 15.2M21.8 13.2L18.8 13.6M21.6 15.6L18.7 15.2" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/></svg>'
  },
  {
    id: 'candy',
    label: '糖果',
    svg: '<svg viewBox="0 0 54 44" fill="none"><path d="M11.6 18.2L3 11.8C1.6 16 4 19.2 1.6 22C4 24.8 1.6 28 3 32.2L11.6 25.8Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="2.8" stroke-linejoin="round"/><path d="M42.4 18.2L51 11.8C52.4 16 50 19.2 52.4 22C50 24.8 52.4 28 51 32.2L42.4 25.8Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="2.8" stroke-linejoin="round"/><circle cx="27" cy="22" r="15.2" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="2.9"/><path d="M18.8 15.2A10.2 10.2 0 0 1 26.8 11.2" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" opacity="0.85"/></svg>'
  },
  {
    id: 'peach',
    label: '桃子',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 3.5C14.9 5.2 19.2 8.4 19.2 13.1C19.2 17 16.1 19.4 12.8 19.2C12.3 19.2 12 18.9 12 18.9C12 18.9 11.7 19.2 11.2 19.2C7.9 19.4 4.8 17 4.8 13.1C4.8 8.4 9.1 5.2 12 3.5Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M12 4.3C10.3 7.7 9.9 11.5 10.8 15.1" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" opacity="0.85"/><path d="M12 18.9C10.1 18.2 7.2 18.9 6.4 20.6C8.5 21.2 10.8 20.5 12 18.9Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><path d="M12 18.9C13.9 18.2 16.8 18.9 17.6 20.6C15.5 21.2 13.2 20.5 12 18.9Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/></svg>'
  },
  {
    id: 'bird',
    label: '小鸟',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M18.4 9.6C18.2 6.9 15.9 5 13.3 5.2C11.3 5.3 9.8 6.6 9.2 8.4C7.1 9.1 5.3 10.4 3.2 9.4L4.7 12.6C3.6 13.2 3 13.9 2.6 14.7C4.8 15.3 6.8 15.6 8.8 17.1C10.6 18.4 13.3 18.6 15.4 17.4C17.6 16.1 18.7 13.5 18.4 9.6Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M18.3 8.8L21.2 9.8L18.4 11" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M8.8 12.1C10.8 11.2 13.3 12 14.2 14.1C12.1 15.1 9.8 14.4 8.8 12.1Z" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round"/><circle cx="14.8" cy="8.6" r="1.1" fill="currentColor"/><path d="M11.4 18.2L10.8 20.6M14.2 18L14.6 20.5" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/></svg>'
  },
  {
    id: 'bunny',
    label: '小兔头',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M8.6 10.8C7.1 6.8 6.8 2.6 8.9 2.3C10.7 2.1 11.2 6.5 11.1 10.3" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><path d="M15.4 10.8C16.9 6.8 17.2 2.6 15.1 2.3C13.3 2.1 12.8 6.5 12.9 10.3" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><ellipse cx="12" cy="15.3" rx="6.8" ry="5.5" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8"/><circle cx="9.2" cy="14.6" r="1.1" fill="currentColor"/><circle cx="14.8" cy="14.6" r="1.1" fill="currentColor"/><path d="M11.1 16.5L12 17.3L12.9 16.5M12 17.3V18.3" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  },
  {
    id: 'bear',
    label: '小熊头',
    svg: '<svg viewBox="0 0 24 24" fill="none"><circle cx="6.2" cy="6.8" r="2.7" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.75"/><circle cx="17.8" cy="6.8" r="2.7" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.75"/><circle cx="12" cy="13.3" r="7.1" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8"/><circle cx="9.2" cy="12.2" r="1.1" fill="currentColor"/><circle cx="14.8" cy="12.2" r="1.1" fill="currentColor"/><ellipse cx="12" cy="15.5" rx="2.7" ry="2.1" stroke="currentColor" stroke-width="1.45"/><circle cx="12" cy="14.9" r="0.85" fill="currentColor"/></svg>'
  },
  {
    id: 'paw',
    label: '猫爪肉垫',
    svg: '<svg viewBox="0 0 24 24" fill="none"><ellipse cx="5.4" cy="10.4" rx="1.9" ry="2.4" transform="rotate(-18 5.4 10.4)" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.7"/><ellipse cx="9.6" cy="6.8" rx="1.9" ry="2.5" transform="rotate(-6 9.6 6.8)" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.7"/><ellipse cx="14.4" cy="6.8" rx="1.9" ry="2.5" transform="rotate(6 14.4 6.8)" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.7"/><ellipse cx="18.6" cy="10.4" rx="1.9" ry="2.4" transform="rotate(18 18.6 10.4)" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.7"/><path d="M12 11.5C9.4 11.5 6.8 13.9 7.1 16.7C7.3 18.6 9.1 19.5 10.8 18.9C11.5 18.7 12.5 18.7 13.2 18.9C14.9 19.5 16.7 18.6 16.9 16.7C17.2 13.9 14.6 11.5 12 11.5Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8"/></svg>'
  },
  {
    id: 'fish',
    label: '小鱼',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M17.2 12C19.2 9.5 21.4 8.4 21.8 8.8C22.1 10.6 21.3 11.5 20.6 12C21.3 12.5 22.1 13.4 21.8 15.2C21.4 15.6 19.2 14.5 17.2 12Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/><path d="M9.5 7.2C10.8 5.1 13.3 5 14.3 7.1" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.4 12C4.2 8.2 7.8 6.8 11.4 6.8C14.6 6.8 16.8 8.8 17.5 12C16.8 15.2 14.6 17.2 11.4 17.2C7.8 17.2 4.2 15.8 2.4 12Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="6.8" cy="11.1" r="1.15" fill="currentColor"/><path d="M10.2 9.4C11.3 10.8 11.3 13.2 10.2 14.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
  },
  {
    id: 'bone',
    label: '骨头',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M7.4 10.3A2.35 2.35 0 1 0 4.8 12A2.35 2.35 0 1 0 7.4 13.7L16.6 13.7A2.35 2.35 0 1 0 19.2 12A2.35 2.35 0 1 0 16.6 10.3Z" transform="rotate(-32 12 12)" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>'
  },
  {
    id: 'ghost',
    label: '小幽灵',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M6 11C6 6.8 8.6 4 12 4C15.4 4 18 6.8 18 11V19.3L15.9 17.5L13.9 19.3L12 17.6L10.1 19.3L8.1 17.5L6 19.3V11Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M6 12.1C4.3 11.9 3.5 13.1 4.2 14.3C4.7 15 5.4 15 6 14.7M18 12.1C19.7 11.9 20.5 13.1 19.8 14.3C19.3 15 18.6 15 18 14.7" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/><circle cx="9.7" cy="10.8" r="1.15" fill="currentColor"/><circle cx="14.3" cy="10.8" r="1.15" fill="currentColor"/><ellipse cx="12" cy="13.5" rx="1.05" ry="1.2" fill="currentColor"/></svg>'
  },
  {
    id: 'strawberry',
    label: '甜心草莓',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M12 3.2V5.6M8.2 5.4L12 6.8L15.8 5.4M6.8 7.5L12 6.8L17.2 7.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/><path d="M6.2 9.4C5.4 13.8 8.3 19.8 12 20.6C15.7 19.8 18.6 13.8 17.8 9.4C17.3 7.4 14.8 6.8 12 6.8C9.2 6.8 6.7 7.4 6.2 9.4Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><circle cx="9.8" cy="11.6" r="0.8" fill="currentColor"/><circle cx="14.2" cy="11.6" r="0.8" fill="currentColor"/><circle cx="12" cy="14.4" r="0.8" fill="currentColor"/><circle cx="10.2" cy="16.8" r="0.75" fill="currentColor"/><circle cx="13.8" cy="16.8" r="0.75" fill="currentColor"/></svg>'
  },
  {
    id: 'starmoon',
    label: '星月童话',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M15.8 18.8A7.6 7.6 0 0 1 9.6 4.1A7.8 7.8 0 1 0 19.6 15.4A6.4 6.4 0 0 1 15.8 18.8Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M16.8 4.2L17.6 6.3L19.8 7.1L17.6 7.9L16.8 10L16 7.9L13.8 7.1L16 6.3Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>'
  },
  {
    id: 'angelheart',
    label: '天使甜心',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M6.6 10.6C4.1 9.2 2.2 10.1 2.4 12.1C2.6 13.6 4.2 14.2 5.8 13.8C4.4 14.9 4.8 16.5 6.8 16.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M17.4 10.6C19.9 9.2 21.8 10.1 21.6 12.1C21.4 13.6 19.8 14.2 18.2 13.8C19.6 14.9 19.2 16.5 17.2 16.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M12 18.8C12 18.8 6.4 15.2 6.4 10.9C6.4 8.9 8 7.5 9.8 7.5C10.9 7.5 11.6 8.1 12 8.8C12.4 8.1 13.1 7.5 14.2 7.5C16 7.5 17.6 8.9 17.6 10.9C17.6 15.2 12 18.8 12 18.8Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>'
  },
  {
    id: 'fox',
    label: '小狐狸',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M4.5 11.2L3.6 3.8L9.6 7.4A9.2 9.2 0 0 1 14.4 7.4L20.4 3.8L19.5 11.2L21.2 13.2C20.2 17.5 16.4 20.2 12 20.6C7.6 20.2 3.8 17.5 2.8 13.2Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M5.4 6.2L6.1 9.5M18.6 6.2L17.9 9.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M4.2 14.4C7.4 14.2 9.8 16.4 12 19.6C14.2 16.4 16.6 14.2 19.8 14.4" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8.7" cy="12.3" r="1.1" fill="currentColor"/><circle cx="15.3" cy="12.3" r="1.1" fill="currentColor"/><polygon points="12,17.2 10.8,15.7 13.2,15.7" fill="currentColor"/></svg>'
  },
  {
    id: 'ribbon',
    label: '蝴蝶结',
    svg: '<svg viewBox="0 0 24 24" fill="none"><path d="M9.8 12.6L6.6 19.6L9.1 18.5L10.7 20.4L12 14.2" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M14.2 12.6L17.4 19.6L14.9 18.5L13.3 20.4L12 14.2" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M10.2 10.6C7.8 6.8 3.2 6.2 2.8 10.2C2.4 14.2 7.4 15 10.3 12.4Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M13.8 10.6C16.2 6.8 20.8 6.2 21.2 10.2C21.6 14.2 16.6 15 13.7 12.4Z" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M6.2 10.4L8.8 11.1M17.8 10.4L15.2 11.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><rect x="9.7" y="9.1" width="4.6" height="4.6" rx="1.8" fill="var(--ic-fill, var(--accent-soft))" stroke="currentColor" stroke-width="1.8"/></svg>'
  }
]);

export const THEME_PALETTES = Object.freeze({
  purple: {
    id: 'purple',
    label: '梦幻紫色',
    swatch: '#8b5cf6',
    dark: {
      bg: '#161826', bg2: '#0f111c', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(139,92,246,0.17)', border: 'rgba(255,255,255,0.12)',
      accent: '#8b5cf6', accent2: '#6366f1', accentSoft: 'rgba(139,92,246,0.22)', accentFg: '#ddd6fe',
      playerBg: 'linear-gradient(135deg, rgba(139,92,246,0.16), rgba(99,102,241,0.08))', playerBorder: 'rgba(139,92,246,0.34)'
    },
    light: {
      bg: '#ffffff', bg2: '#f8f9fc', card: '#ffffff',
      cardActive: '#f3f0ff', border: 'rgba(100,116,139,0.22)',
      accent: '#7c3aed', accent2: '#4f46e5', accentSoft: 'rgba(124,58,237,0.14)', accentFg: '#5b21b6',
      playerBg: 'linear-gradient(135deg, #f5f3ff, #eef2ff)', playerBorder: 'rgba(124,58,237,0.26)'
    }
  },
  mistpurple: {
    id: 'mistpurple',
    label: '浅雾紫色',
    swatch: '#a594c7',
    orbRing: '#b6a7d4',
    orbAccent: '#cbbfe3',
    orbFill: 'rgba(182,167,212,0.24)',
    dark: {
      bg: '#17161e', bg2: '#100f16', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(165,148,199,0.17)', border: 'rgba(182,167,212,0.19)',
      accent: '#9b89bf', accent2: '#78669e', accentSoft: 'rgba(165,148,199,0.23)', accentFg: '#e4ddf2',
      playerBg: 'linear-gradient(135deg, rgba(165,148,199,0.16), rgba(120,102,158,0.08))', playerBorder: 'rgba(182,167,212,0.33)'
    },
    light: {
      bg: '#ffffff', bg2: '#f9f8fc', card: '#ffffff',
      cardActive: '#f5f3fa', border: 'rgba(100,116,139,0.22)',
      accent: '#8472ab', accent2: '#68568f', accentSoft: 'rgba(132,114,171,0.15)', accentFg: '#503f75',
      playerBg: 'linear-gradient(135deg, #f6f4fb, #f0edf8)', playerBorder: 'rgba(132,114,171,0.26)'
    }
  },
  sweetpink: {
    id: 'sweetpink',
    label: '甜心粉色',
    swatch: '#ec4899',
    orbRing: '#f472b6',
    orbAccent: '#f9a8d4',
    orbFill: 'rgba(244,114,182,0.23)',
    dark: {
      bg: '#1c141b', bg2: '#130e13', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(244,114,182,0.17)', border: 'rgba(244,114,182,0.18)',
      accent: '#f472b6', accent2: '#db2777', accentSoft: 'rgba(244,114,182,0.23)', accentFg: '#fbcfe8',
      playerBg: 'linear-gradient(135deg, rgba(244,114,182,0.16), rgba(219,39,119,0.08))', playerBorder: 'rgba(244,114,182,0.34)'
    },
    light: {
      bg: '#ffffff', bg2: '#fdf8fb', card: '#ffffff',
      cardActive: '#fce7f3', border: 'rgba(100,116,139,0.22)',
      accent: '#ec4899', accent2: '#db2777', accentSoft: 'rgba(236,72,153,0.15)', accentFg: '#9d174d',
      playerBg: 'linear-gradient(135deg, #fdf2f8, #fce7f3)', playerBorder: 'rgba(236,72,153,0.26)'
    }
  },
  pink: {
    id: 'pink',
    label: '柔雾粉色',
    swatch: '#c88a99',
    orbRing: '#d49aa8',
    orbAccent: '#e2b1bd',
    orbFill: 'rgba(200,138,153,0.22)',
    dark: {
      bg: '#191417', bg2: '#120e10', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(200,138,153,0.17)', border: 'rgba(200,138,153,0.19)',
      accent: '#c28292', accent2: '#9e6272', accentSoft: 'rgba(200,138,153,0.23)', accentFg: '#ecd2d9',
      playerBg: 'linear-gradient(135deg, rgba(200,138,153,0.16), rgba(158,98,114,0.09))', playerBorder: 'rgba(200,138,153,0.33)'
    },
    light: {
      bg: '#ffffff', bg2: '#fcf9fa', card: '#ffffff',
      cardActive: '#faf3f5', border: 'rgba(100,116,139,0.22)',
      accent: '#ad6b7c', accent2: '#8c5060', accentSoft: 'rgba(173,107,124,0.15)', accentFg: '#703b4a',
      playerBg: 'linear-gradient(135deg, #fbf4f6, #f6eaee)', playerBorder: 'rgba(173,107,124,0.26)'
    }
  },
  crimson: {
    id: 'crimson',
    label: '樱桃绯红',
    swatch: '#ec4141',
    dark: {
      bg: '#1b1416', bg2: '#130d0f', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(236,65,65,0.17)', border: 'rgba(236,65,65,0.17)',
      accent: '#ec4141', accent2: '#c92a2a', accentSoft: 'rgba(236,65,65,0.23)', accentFg: '#fecaca',
      playerBg: 'linear-gradient(135deg, rgba(236,65,65,0.16), rgba(201,42,42,0.08))', playerBorder: 'rgba(236,65,65,0.34)'
    },
    light: {
      bg: '#ffffff', bg2: '#fdf9f9', card: '#ffffff',
      cardActive: '#fef0f0', border: 'rgba(100,116,139,0.22)',
      accent: '#e03131', accent2: '#c92a2a', accentSoft: 'rgba(224,49,49,0.14)', accentFg: '#991b1b',
      playerBg: 'linear-gradient(135deg, #fef2f2, #fee2e2)', playerBorder: 'rgba(224,49,49,0.26)'
    }
  },
  burgundy: {
    id: 'burgundy',
    label: '复古酒红',
    swatch: '#842539',
    orbRing: '#b84b62',
    orbAccent: '#d1697f',
    orbFill: 'rgba(184,75,98,0.24)',
    dark: {
      bg: '#191215', bg2: '#110c0e', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(158,53,75,0.19)', border: 'rgba(184,75,98,0.21)',
      accent: '#943046', accent2: '#6b1d2f', accentSoft: 'rgba(158,53,75,0.26)', accentFg: '#ebbec7',
      playerBg: 'linear-gradient(135deg, rgba(148,48,70,0.20), rgba(107,29,47,0.11))', playerBorder: 'rgba(184,75,98,0.36)'
    },
    light: {
      bg: '#ffffff', bg2: '#fcf8f9', card: '#ffffff',
      cardActive: '#f9f1f3', border: 'rgba(100,116,139,0.22)',
      accent: '#7d2236', accent2: '#591423', accentSoft: 'rgba(125,34,54,0.15)', accentFg: '#591423',
      playerBg: 'linear-gradient(135deg, #faf2f4, #f4e7ea)', playerBorder: 'rgba(125,34,54,0.26)'
    }
  },
  vipgold: {
    id: 'vipgold',
    label: '尊享暗金',
    swatch: '#c89b3c',
    swatchBg: 'linear-gradient(135deg, #2b200e 0%, #a67c27 36%, #f5d680 68%, #6e4e10 100%)',
    orbRing: '#d4af37',
    orbAccent: '#f0cf72',
    orbFill: 'rgba(212,175,55,0.24)',
    dark: {
      bg: '#16140f', bg2: '#0e0c08', card: 'rgba(212,175,55,0.048)',
      cardActive: 'rgba(212,175,55,0.17)', border: 'rgba(218,180,84,0.25)',
      accent: '#c89b3c', accent2: '#7a5816',
      accentGrad: 'linear-gradient(135deg, #dfbe68 0%, #b38428 48%, #6d4d10 100%)',
      accentSoft: 'rgba(212,175,55,0.23)', accentFg: '#f7e3a8',
      playerBg: 'linear-gradient(135deg, rgba(212,175,55,0.18), rgba(92,65,14,0.22))',
      playerBorder: 'rgba(218,180,84,0.38)'
    },
    light: {
      bg: '#ffffff', bg2: '#fcfbf7', card: '#ffffff',
      cardActive: '#fbf6e8', border: 'rgba(148,118,52,0.26)',
      accent: '#9c721c', accent2: '#63450b',
      accentGrad: 'linear-gradient(135deg, #c79836 0%, #986d17 50%, #5b3e09 100%)',
      accentSoft: 'rgba(180,136,42,0.17)', accentFg: '#63450b',
      playerBg: 'linear-gradient(135deg, #fcf7e8, #f3e6c3)',
      playerBorder: 'rgba(156,114,28,0.32)'
    }
  },
  amber: {
    id: 'amber',
    label: '暖阳橙黄',
    swatch: '#ffad1f',
    orbRing: '#ffb326',
    orbAccent: '#ffd166',
    orbFill: 'rgba(255,173,31,0.24)',
    dark: {
      bg: '#1b1612', bg2: '#130f0c', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(255,173,31,0.17)', border: 'rgba(255,186,66,0.21)',
      accent: '#ffa91a', accent2: '#ff8200', accentSoft: 'rgba(255,173,31,0.24)', accentFg: '#ffe49c',
      playerBg: 'linear-gradient(135deg, rgba(255,169,26,0.16), rgba(255,130,0,0.08))', playerBorder: 'rgba(255,184,56,0.36)'
    },
    light: {
      bg: '#ffffff', bg2: '#fffdf9', card: '#ffffff',
      cardActive: '#fff6e0', border: 'rgba(100,116,139,0.22)',
      accent: '#ff9800', accent2: '#f57c00', accentSoft: 'rgba(255,152,0,0.17)', accentFg: '#b85600',
      playerBg: 'linear-gradient(135deg, #fff8e6, #fff0cc)', playerBorder: 'rgba(255,152,0,0.30)'
    }
  },
  sunset: {
    id: 'sunset',
    label: '落日橙色',
    swatch: '#f37021',
    orbRing: '#f37021',
    orbAccent: '#ff9654',
    orbFill: 'rgba(243,112,33,0.24)',
    dark: {
      bg: '#1c1512', bg2: '#130e0c', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(243,112,33,0.18)', border: 'rgba(243,112,33,0.22)',
      accent: '#f37021', accent2: '#d6560c', accentSoft: 'rgba(243,112,33,0.24)', accentFg: '#ffd9c0',
      playerBg: 'linear-gradient(135deg, rgba(243,112,33,0.16), rgba(214,86,12,0.08))', playerBorder: 'rgba(243,112,33,0.36)'
    },
    light: {
      bg: '#ffffff', bg2: '#fdfaf8', card: '#ffffff',
      cardActive: '#fff2ea', border: 'rgba(100,116,139,0.22)',
      accent: '#e86415', accent2: '#c74d06', accentSoft: 'rgba(243,112,33,0.16)', accentFg: '#993800',
      playerBg: 'linear-gradient(135deg, #fff4ed, #ffeadb)', playerBorder: 'rgba(232,100,21,0.28)'
    }
  },
  tendergreen: {
    id: 'tendergreen',
    label: '嫩芽浅绿',
    swatch: '#07c160',
    orbRing: '#1ed775',
    orbAccent: '#63e8a2',
    orbFill: 'rgba(7,193,96,0.24)',
    dark: {
      bg: '#111b16', bg2: '#0b120e', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(7,193,96,0.17)', border: 'rgba(30,215,117,0.20)',
      accent: '#18c96e', accent2: '#06a350', accentSoft: 'rgba(7,193,96,0.23)', accentFg: '#c6f7dc',
      playerBg: 'linear-gradient(135deg, rgba(7,193,96,0.16), rgba(6,163,80,0.08))', playerBorder: 'rgba(30,215,117,0.35)'
    },
    light: {
      bg: '#ffffff', bg2: '#f7fcf9', card: '#ffffff',
      cardActive: '#ebfbf2', border: 'rgba(100,116,139,0.22)',
      accent: '#07c160', accent2: '#059e4e', accentSoft: 'rgba(7,193,96,0.15)', accentFg: '#056b35',
      playerBg: 'linear-gradient(135deg, #eefcf4, #e3f9ed)', playerBorder: 'rgba(7,193,96,0.28)'
    }
  },
  green: {
    id: 'green',
    label: '复古墨绿',
    swatch: '#2a5c4d',
    orbRing: '#5c9684',
    orbAccent: '#7bb5a2',
    orbFill: 'rgba(92,150,132,0.24)',
    dark: {
      bg: '#121816', bg2: '#0b100e', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(60,118,100,0.18)', border: 'rgba(92,150,132,0.20)',
      accent: '#356b5a', accent2: '#20463a', accentSoft: 'rgba(60,118,100,0.26)', accentFg: '#b8d8cd',
      playerBg: 'linear-gradient(135deg, rgba(53,107,90,0.20), rgba(32,70,58,0.10))', playerBorder: 'rgba(92,150,132,0.36)'
    },
    light: {
      bg: '#ffffff', bg2: '#f8fbfa', card: '#ffffff',
      cardActive: '#eef4f2', border: 'rgba(100,116,139,0.22)',
      accent: '#244f42', accent2: '#16352c', accentSoft: 'rgba(36,79,66,0.15)', accentFg: '#15362c',
      playerBg: 'linear-gradient(135deg, #f1f6f4, #e6efec)', playerBorder: 'rgba(36,79,66,0.26)'
    }
  },
  cyan: {
    id: 'cyan',
    label: '晴空青色',
    swatch: '#0abab5',
    orbRing: '#3ed4cf',
    orbAccent: '#81d8d0',
    orbFill: 'rgba(10,186,181,0.24)',
    dark: {
      bg: '#111b1b', bg2: '#0b1212', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(10,186,181,0.18)', border: 'rgba(129,216,208,0.21)',
      accent: '#19c7c2', accent2: '#089995', accentSoft: 'rgba(10,186,181,0.23)', accentFg: '#c5f6f3',
      playerBg: 'linear-gradient(135deg, rgba(10,186,181,0.16), rgba(8,153,149,0.08))', playerBorder: 'rgba(62,212,207,0.36)'
    },
    light: {
      bg: '#ffffff', bg2: '#f7fcfc', card: '#ffffff',
      cardActive: '#eafaf9', border: 'rgba(100,116,139,0.22)',
      accent: '#0abab5', accent2: '#079490', accentSoft: 'rgba(10,186,181,0.16)', accentFg: '#066663',
      playerBg: 'linear-gradient(135deg, #edfcfb, #e0f7f6)', playerBorder: 'rgba(10,186,181,0.28)'
    }
  },
  babyblue: {
    id: 'babyblue',
    label: '婴儿蓝色',
    swatch: '#7fb3e6',
    orbRing: '#8ec0f0',
    orbAccent: '#add3f7',
    orbFill: 'rgba(142,192,240,0.24)',
    dark: {
      bg: '#141920', bg2: '#0d1117', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(127,179,230,0.16)', border: 'rgba(142,192,240,0.19)',
      accent: '#6ca4dc', accent2: '#4b82ba', accentSoft: 'rgba(127,179,230,0.23)', accentFg: '#d8eafc',
      playerBg: 'linear-gradient(135deg, rgba(127,179,230,0.16), rgba(75,130,186,0.08))', playerBorder: 'rgba(142,192,240,0.34)'
    },
    light: {
      bg: '#ffffff', bg2: '#f8fafd', card: '#ffffff',
      cardActive: '#f0f7fe', border: 'rgba(100,116,139,0.22)',
      accent: '#5893ce', accent2: '#3d76b0', accentSoft: 'rgba(88,147,206,0.16)', accentFg: '#28588a',
      playerBg: 'linear-gradient(135deg, #f2f8fe, #e6f2fd)', playerBorder: 'rgba(88,147,206,0.26)'
    }
  },
  royalblue: {
    id: 'royalblue',
    label: '深邃宝蓝',
    swatch: '#2563eb',
    dark: {
      bg: '#141925', bg2: '#0e121c', card: 'rgba(255,255,255,0.048)',
      cardActive: 'rgba(59,130,246,0.16)', border: 'rgba(59,130,246,0.17)',
      accent: '#3b82f6', accent2: '#1d4ed8', accentSoft: 'rgba(59,130,246,0.23)', accentFg: '#bfdbfe',
      playerBg: 'linear-gradient(135deg, rgba(59,130,246,0.16), rgba(29,78,216,0.08))', playerBorder: 'rgba(59,130,246,0.34)'
    },
    light: {
      bg: '#ffffff', bg2: '#f8fafc', card: '#ffffff',
      cardActive: '#eff6ff', border: 'rgba(100,116,139,0.22)',
      accent: '#2563eb', accent2: '#1e40af', accentSoft: 'rgba(37,99,235,0.15)', accentFg: '#1e3a8a',
      playerBg: 'linear-gradient(135deg, #eff6ff, #e0ecff)', playerBorder: 'rgba(37,99,235,0.26)'
    }
  },
  mono: {
    id: 'mono',
    label: '水墨黑白',
    swatch: '#71717a',
    swatchBg: 'linear-gradient(135deg, #18181b 48%, #f4f4f5 52%)',
    orbRing: '#e4e4e7',
    orbAccent: '#f4f4f5',
    orbFill: 'rgba(244,244,245,0.20)',
    dark: {
      bg: '#131316', bg2: '#0b0b0e', card: 'rgba(255,255,255,0.05)',
      cardActive: 'rgba(244,244,245,0.13)', border: 'rgba(255,255,255,0.15)',
      accent: '#71717a', accent2: '#3f3f46', accentSoft: 'rgba(228,228,231,0.19)', accentFg: '#f4f4f5',
      playerBg: 'linear-gradient(135deg, rgba(255,255,255,0.09), rgba(255,255,255,0.04))', playerBorder: 'rgba(255,255,255,0.22)'
    },
    light: {
      bg: '#ffffff', bg2: '#f8fafc', card: '#ffffff',
      cardActive: '#f1f5f9', border: 'rgba(100,116,139,0.24)',
      accent: '#27272a', accent2: '#09090b', accentSoft: 'rgba(24,24,27,0.13)', accentFg: '#09090b',
      playerBg: 'linear-gradient(135deg, #f4f5f7, #e9ecf0)', playerBorder: 'rgba(24,24,27,0.22)'
    }
  }
});

export function getUserAppIconSvg(iconId, sizePx = 18) {
  const targetId = iconId || 'apple';
  const found = APP_ICON_PRESETS.find((p) => p.id === targetId) || APP_ICON_PRESETS[0];
  const sz = Number(sizePx) || 18;
  return found.svg.replace('<svg ', `<svg width="${sz}" height="${sz}" `);
}
