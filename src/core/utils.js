/**
 * @module src/core/utils
 * @layer Foundation (Layer 1)
 * @responsibility 通用纯函数工具集：防原型链污染、安全CSS颜色清洗、HTML/CSS属性转义、字节/时间格式化、文件名与23汉字拼音排序器、自定义分类导出正白名单
 * @dependencies ./constants.js
 * @publicExports isUnsafeObjKey, safeCssColor, sanitizeScopeKey, sanitizeScopedFolderId, sanitizeBuiltinOverridesMap, sanitizeCustomFolderForExport, ...
 */

import {
  BUILTIN_FOLDERS,
  MAX_QR_CUSTOM_ACTIONS,
  DEFAULT_QR_CUSTOM_ACTIONS,
  QR_CUSTOM_ACTION_CATALOG
} from './constants.js?v=8.0.13';

export function isUnsafeObjKey(k) {
  const s = String(k || '');
  return !s || s === '__proto__' || s === 'constructor' || s === 'prototype' || s === '$meta';
}

// 严格白名单校验来自不受信任角色卡/音乐包的分类颜色，防止 CSS 注入
export function safeCssColor(raw, fallback = '#94a3b8') {
  const fb = fallback || '#94a3b8';
  if (typeof raw !== 'string') return fb;
  const s = raw.trim();
  if (!s || s.length > 64) return fb;
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^[a-zA-Z]{3,20}$/.test(s)) return s;
  if (/^(?:rgb|hsl)a?\(\s*[0-9.]+%?\s*[, ]\s*[0-9.]+%?\s*[, ]\s*[0-9.]+%?(?:\s*[,/]\s*[0-9.]+%?)?\s*\)$/i.test(s)) {
    return s;
  }
  return fb;
}

export function sanitizeScopeKey(rawKey, fallbackKey = '__GLOBAL__') {
  const fb = fallbackKey || '__GLOBAL__';
  if (typeof rawKey !== 'string') return fb;
  const s = rawKey.trim();
  if (!s || isUnsafeObjKey(s) || s.length > 220) return fb;
  if (s === '__GLOBAL__' || s === '__ALL__') return s;
  if (s.startsWith('char::') || s.startsWith('group::')) return s;
  return fb;
}

// 严格将自定义分类 ID 隔离在目标作用域前缀下，防止恶意卡片伪造 __GLOBAL__:: 污染全局库
export function sanitizeScopedFolderId(origId, scopeKey, autoPrefix = '') {
  const raw = String(origId || '').trim();
  if (!raw || isUnsafeObjKey(raw)) return '';
  if (!scopeKey || scopeKey === '__GLOBAL__' || scopeKey === '__ALL__') {
    if (raw.startsWith('char::') || raw.startsWith('group::')) {
      const stripped = raw.replace(/^.*::/, '').trim();
      if (!stripped || isUnsafeObjKey(stripped)) return '';
      return '__GLOBAL__::' + stripped;
    }
    return raw;
  }
  if (raw.startsWith(scopeKey + '::')) return raw;
  const bare = raw.replace(/^.*::/, '').trim();
  if (!bare || isUnsafeObjKey(bare)) return '';
  return `${scopeKey}::${autoPrefix}${bare}`;
}

export function sanitizeBuiltinOverridesMap(rawObj) {
  const clean = {};
  if (!rawObj || typeof rawObj !== 'object') return clean;
  for (let i = 0; i < BUILTIN_FOLDERS.length; i++) {
    const bf = BUILTIN_FOLDERS[i];
    if (!Object.prototype.hasOwnProperty.call(rawObj, bf.id)) continue;
    const item = rawObj[bf.id];
    if (!item || typeof item !== 'object') continue;
    const entry = {};
    if (typeof item.label === 'string' && item.label.trim()) entry.label = item.label.trim().slice(0, 48);
    if (typeof item.color === 'string') entry.color = safeCssColor(item.color, bf.color);
    if (typeof item.keywords === 'string') entry.keywords = item.keywords.trim().slice(0, 800);
    if (Object.keys(entry).length > 0) clean[bf.id] = entry;
  }
  return clean;
}

// 正白名单构造自定义分类外部导出对象（新建 6 字段对象，绝不浅拷贝或原地删除本地 _provenance）
export function sanitizeCustomFolderForExport(f, forcedScopeKey = '') {
  if (!f || typeof f !== 'object' || !f.id || isUnsafeObjKey(String(f.id))) return null;
  const targetScope = forcedScopeKey
    ? sanitizeScopeKey(forcedScopeKey, '__GLOBAL__')
    : sanitizeScopeKey(f.scopeKey, '__GLOBAL__');
  return {
    id: String(f.id).slice(0, 120),
    label: String(f.label || '未命名分类').slice(0, 48),
    color: safeCssColor(f.color, '#a78bfa'),
    scopeKey: targetScope,
    builtin: false,
    keywords: String(f.keywords || '').slice(0, 800)
  };
}

export function escapeHtml(str) {
  return String(str === undefined || str === null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function cssEscapeAttr(val) {
  const s = String(val === undefined || val === null ? '' : val);
  if (typeof globalThis !== 'undefined' && globalThis.CSS && typeof globalThis.CSS.escape === 'function') {
    return globalThis.CSS.escape(s);
  }
  return s.replace(/["\\]/g, '\\$&');
}

export function clampSettingNumber(val, min, max, fallback, roundInt = false) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(min, Math.min(max, n));
  return roundInt ? Math.round(clamped) : clamped;
}

export function sanitizePosSetting(rawPos, defRight, defBottom) {
  if (!rawPos || typeof rawPos !== 'object' || Array.isArray(rawPos)) {
    return { right: defRight, bottom: defBottom };
  }
  return {
    right: clampSettingNumber(rawPos.right, 0, 8000, defRight, true),
    bottom: clampSettingNumber(rawPos.bottom, 0, 8000, defBottom, true)
  };
}

export function sanitizeQrCustomActions(rawArr) {
  if (!Array.isArray(rawArr)) {
    return DEFAULT_QR_CUSTOM_ACTIONS.slice();
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawArr.length; i++) {
    const k = String(rawArr[i] || '').trim();
    if (!k || seen.has(k)) continue;
    if (QR_CUSTOM_ACTION_CATALOG.some((c) => c.act === k)) {
      seen.add(k);
      out.push(k);
      if (out.length >= MAX_QR_CUSTOM_ACTIONS) break;
    }
  }
  return out;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

export function formatTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ':' + (s < 10 ? '0' + s : s);
}

export function cleanTrackTitle(filename) {
  const noExt = String(filename || '未命名曲目').replace(/\.[a-zA-Z0-9]{2,5}$/, '').trim();
  return noExt.replace(/^\s*\d{1,3}\s*[._\-、)\]]+\s*/, '').trim() || noExt || '未命名曲目';
}

export function extractTitleFromUrl(url, fallbackIndex = 1) {
  try {
    const clean = String(url).split('?')[0].split('#')[0];
    const seg = clean.substring(clean.lastIndexOf('/') + 1);
    const decoded = decodeURIComponent(seg || '').trim();
    if (decoded && decoded !== 'url') {
      const stripped = cleanTrackTitle(decoded);
      if (stripped) return stripped;
    }
    const neId = String(url).match(/[?&]id=(\d+)/);
    if (neId) return '云音乐_' + neId[1];
  } catch (_) {}
  return '外链曲目_' + (fallbackIndex || 1);
}

export function extractUrlHostLabel(url) {
  try {
    if (/^\/user\/files\//i.test(url)) return '酒馆硬盘目录';
    if (/^\//.test(url)) return '酒馆本地路径';
    const m = String(url).match(/^https?:\/\/([^/?#]+)/i);
    return m ? m[1].replace(/^www\./i, '') : '外链流式';
  } catch (_) {
    return '外链流式';
  }
}

export function sanitizeDownloadFileName(rawTitle, ext) {
  const cleaned = String(rawTitle || '音乐曲目')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110) || '音乐曲目';
  const cleanExt = String(ext || 'mp3').replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || 'mp3';
  return `${cleaned}.${cleanExt}`;
}

export function guessExtFromMimeOrName(mime, origName) {
  if (origName) {
    const cleanOrig = String(origName).split('?')[0].split('#')[0];
    const m = cleanOrig.match(/\.([a-zA-Z0-9]{2,5})$/);
    if (m) {
      const extLow = m[1].toLowerCase();
      if (['mp3', 'wav', 'ogg', 'opus', 'flac', 'm4a', 'aac', 'webm'].includes(extLow)) {
        return extLow;
      }
    }
  }
  const low = String(mime || '').toLowerCase();
  if (low.includes('flac')) return 'flac';
  if (low.includes('wav')) return 'wav';
  if (low.includes('opus')) return 'opus';
  if (low.includes('ogg')) return 'ogg';
  if (low.includes('mp4') || low.includes('m4a') || low.includes('aac')) return 'm4a';
  if (low.includes('webm')) return 'webm';
  return 'mp3';
}

export function guessFolderIdFromFilename(name, availableFolders) {
  const lower = String(name || '').toLowerCase();
  if (Array.isArray(availableFolders)) {
    for (let i = 0; i < availableFolders.length; i++) {
      const f = availableFolders[i];
      if (!f.builtin && f.label && lower.includes(f.label.toLowerCase())) {
        return f.id;
      }
    }
  }
  const rules = [
    { id: 'suspense', re: /悬疑|恐怖|黑暗|压抑|阴森|病娇|暗黑|黑化|堕落|囚禁|疯批|horror|suspense|creepy|yandere|dark/ },
    { id: 'serene', re: /静谧|深夜|月光|夜色|寂静|晚风|星空|serene|night|moon|quiet/ },
    { id: 'healing', re: /治愈|温柔|温暖|安心|抚慰|摇篮|heal|warm|gentle|tender/ },
    { id: 'battle', re: /战斗|危机|激烈|冲锋|boss|battle|fight|action|attack|war/ },
    { id: 'romance', re: /浪漫|暧昧|恋爱|告白|心动|甜|love|romance|sweet|kiss|date/ },
    { id: 'sad', re: /悲伤|虐|泪|离别|哀|绝望|sad|cry|tear|sorrow|melancholy/ },
    { id: 'happy', re: /欢快|开心|轻松|搞笑|庆典|愉快|happy|cheer|fun|party|joy/ }
  ];
  for (let r = 0; r < rules.length; r++) {
    if (rules[r].re.test(lower)) {
      if (!Array.isArray(availableFolders) || availableFolders.length === 0 || availableFolders.some((f) => f.id === rules[r].id)) {
        return rules[r].id;
      }
    }
  }
  return (Array.isArray(availableFolders) && availableFolders[0] && !availableFolders.some((f) => f.id === 'default'))
    ? availableFolders[0].id
    : 'default';
}

export function resolveFolderIdByText(input, availableFolders) {
  if (!input) return null;
  const s = String(input).trim().toLowerCase();
  if (Array.isArray(availableFolders)) {
    const exact = availableFolders.find((f) =>
      f.id.toLowerCase() === s || f.label.toLowerCase() === s || f.label.toLowerCase().includes(s)
    );
    if (exact) return exact.id;
  }
  if (/日常|默认|平静|daily|normal/.test(s)) return 'default';
  if (/悬疑|压抑|恐怖|病娇|暗黑|黑化|疯批|suspense|horror|dark|yandere/.test(s)) return 'suspense';
  if (/静谧|夜色|深夜|安静|serene|night/.test(s)) return 'serene';
  if (/温柔|治愈|温暖|healing|gentle/.test(s)) return 'healing';
  if (/战斗|危机|激烈|battle|fight/.test(s)) return 'battle';
  if (/浪漫|暧昧|恋爱|甜|romance|love/.test(s)) return 'romance';
  if (/悲伤|虐|哀|泪|sad/.test(s)) return 'sad';
  if (/欢快|轻松|开心|愉快|happy/.test(s)) return 'happy';
  return null;
}

export function getTrackGainRatio(track) {
  if (!track || track.gainPct === undefined || track.gainPct === null) return 1;
  const n = Number(track.gainPct);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.max(0.1, Math.min(2.0, n / 100));
}

export function getTrackStartSec(track) {
  if (!track || !track.startSec) return 0;
  const n = Number(track.startSec);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function estimateAudioBytesPerSec(urlStr) {
  const clean = String(urlStr || '').split('?')[0].toLowerCase();
  if (/\.flac$/.test(clean)) return 110 * 1024;
  if (/\.wav$/.test(clean)) return 176 * 1024;
  if (/\.(ogg|opus|webm)$/.test(clean)) return 18 * 1024;
  return 20 * 1024;
}

// 汉语拼音首字母排序支持（零第三方库，基于 ICU zh-CN-u-co-pinyin 23 个锚点字）
const zhPinyinCollator = (() => {
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Collator === 'function') {
      return new Intl.Collator(['zh-CN-u-co-pinyin', 'zh-CN'], { numeric: true, sensitivity: 'base' });
    }
  } catch (_) {}
  return null;
})();

const PINYIN_INITIAL_ANCHORS = [
  ['Z', '匝'], ['Y', '压'], ['X', '夕'], ['W', '挖'], ['T', '他'],
  ['S', '撒'], ['R', '然'], ['Q', '七'], ['P', '趴'], ['O', '哦'],
  ['N', '拿'], ['M', '妈'], ['L', '拉'], ['K', '喀'], ['J', '击'],
  ['H', '哈'], ['G', '嘎'], ['F', '发'], ['E', '婀'], ['D', '搭'],
  ['C', '擦'], ['B', '八'], ['A', '阿']
];

export function stripLeadingTitleDecor(str) {
  return String(str || '')
    .replace(/^[\s《》「」『』【】()（）[\]"'“”‘’·•\-_⭐♪♫]+/, '')
    .trim();
}

export function getFirstLetterBucket(rawStr) {
  const s = stripLeadingTitleDecor(rawStr);
  if (!s) return '~';
  const ch = s.charAt(0);
  if (/^[0-9]/.test(ch)) return '#';
  if (/^[A-Za-z]/.test(ch)) return ch.toUpperCase();
  if (zhPinyinCollator && /[\u3400-\u9fff]/.test(ch)) {
    for (let i = 0; i < PINYIN_INITIAL_ANCHORS.length; i++) {
      if (zhPinyinCollator.compare(ch, PINYIN_INITIAL_ANCHORS[i][1]) >= 0) {
        return PINYIN_INITIAL_ANCHORS[i][0];
      }
    }
    return 'A';
  }
  return ch.toUpperCase();
}

export function compareTextByInitialAndPinyin(aRaw, bRaw) {
  const aClean = stripLeadingTitleDecor(aRaw);
  const bClean = stripLeadingTitleDecor(bRaw);
  const bucketA = getFirstLetterBucket(aClean);
  const bucketB = getFirstLetterBucket(bClean);
  if (bucketA !== bucketB) {
    if (bucketA === '#') return -1;
    if (bucketB === '#') return 1;
    if (bucketA === '~') return 1;
    if (bucketB === '~') return -1;
    return bucketA < bucketB ? -1 : 1;
  }
  if (zhPinyinCollator) {
    return zhPinyinCollator.compare(aClean, bClean);
  }
  return aClean.localeCompare(bClean, 'zh-CN');
}

export function getTrackCollectOrAddTimestamp(t) {
  if (!t) return 0;
  const explicit = Number(t.collectedAt) || Number(t.addedAt) || 0;
  if (explicit > 0) return explicit;
  const m = String(t.id || '').match(/^trk_(?:[a-z]+_)?(\d{11,14})(?:_|$)/);
  if (m) {
    const parsed = Number(m[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Number(t.order) || 0;
}

export function parseSemverParts(vStr) {
  const m = String(vStr || '').trim().replace(/^[vV]/, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}

export function compareSemverStrings(vA, vB) {
  const a = parseSemverParts(vA);
  const b = parseSemverParts(vB);
  if (!a || !b) return 0;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}
