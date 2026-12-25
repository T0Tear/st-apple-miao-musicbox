/**
 * @module src/domain/card-bundle-service
 * @layer Domain Services (Layer 3B)
 * @responsibility 角色卡随卡配乐打包预检（含白名单 HTTP->HTTPS 实测无损自动升级）、写入/清除 `data.extensions.__st_bgm_embedded_pack__`、
 *   一键导出带配乐角色卡 PNG/JSON、以及接收玩家打开角色卡时的安全解包与首次确认状态机
 * @dependencies ../core/constants.js, ../core/utils.js, ../security/url-normalizer.js, ../security/url-policy-guard.js,
 *   ../security/audio-content-validator.js, ../storage/tavern-disk-store.js
 * @publicExports extractEmbeddedPackFromCharExtensions, createCardBundleService
 */

import {
  EMBED_VAR_KEY,
  BUILTIN_FOLDERS,
  LEGACY_BUILTIN_REMAP,
  GLOBAL_CHAR_FAV_FOLDER_ID,
  FOLDER_COLOR_SWATCHES,
  MAX_IMPORT_AUDIO_BYTES,
  MAX_IMPORT_PACK_AUDIO_BYTES
} from '../core/constants.js?v=1.2.19';
import {
  isUnsafeObjKey,
  safeCssColor,
  sanitizeScopeKey,
  sanitizeScopedFolderId,
  sanitizeBuiltinOverridesMap,
  sanitizeCustomFolderForExport,
  formatBytes
} from '../core/utils.js?v=1.2.19';
import { normalizeAudioUrl, extractHostForDisplay } from '../security/url-normalizer.js?v=1.2.19';
import {
  isValidAudioUrl,
  classifyCardShareAudioUrl,
  isTrustedPublicCardAudioUrl,
  inspectEmbeddedCardPack
} from '../security/url-policy-guard.js?v=1.2.19';
import { safeImportedMime, looksLikeValidBase64AudioPayload } from '../security/audio-content-validator.js?v=1.2.19';
import {
  stripDataUrlBase64Prefix,
  blobToBase64,
  base64ToBlob,
  getSafeCanonicalDiskPath,
  isUrlOriginTrack
} from '../storage/tavern-disk-store.js?v=1.2.19';

const PNG_MAGIC_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let pngCrc32Table = null;

function computePngCrc32(typeBytes, dataBytes) {
  if (!pngCrc32Table) {
    pngCrc32Table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      pngCrc32Table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < typeBytes.length; i++) {
    crc = pngCrc32Table[(crc ^ typeBytes[i]) & 0xff] ^ (crc >>> 8);
  }
  for (let j = 0; j < dataBytes.length; j++) {
    crc = pngCrc32Table[(crc ^ dataBytes[j]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeUtf8Base64ToString(b64Str) {
  const clean = String(b64Str || '').replace(/\s+/g, '');
  const binStr = atob(clean);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) {
    bytes[i] = binStr.charCodeAt(i) & 0xff;
  }
  return new TextDecoder('utf-8').decode(bytes);
}

function encodeStringToUtf8Base64Bytes(str) {
  const utf8 = new TextEncoder().encode(String(str || ''));
  const CHUNK = 0x8000;
  const parts = [];
  for (let i = 0; i < utf8.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, utf8.subarray(i, i + CHUNK)));
  }
  const b64 = btoa(parts.join(''));
  const out = new Uint8Array(b64.length);
  for (let j = 0; j < b64.length; j++) {
    out[j] = b64.charCodeAt(j) & 0x7f;
  }
  return out;
}

function buildPngTextChunk(keyword, jsonStr) {
  const kwStr = String(keyword || 'chara');
  const b64Bytes = encodeStringToUtf8Base64Bytes(jsonStr);
  const dataLen = kwStr.length + 1 + b64Bytes.length;
  const chunk = new Uint8Array(12 + dataLen);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, dataLen, false);
  const typeBytes = new Uint8Array([0x74, 0x45, 0x58, 0x74]); // 'tEXt'
  chunk.set(typeBytes, 4);
  const dataSlice = chunk.subarray(8, 8 + dataLen);
  for (let i = 0; i < kwStr.length; i++) {
    dataSlice[i] = kwStr.charCodeAt(i) & 0x7f;
  }
  dataSlice[kwStr.length] = 0;
  dataSlice.set(b64Bytes, kwStr.length + 1);
  const crc = computePngCrc32(typeBytes, dataSlice);
  view.setUint32(8 + dataLen, crc, false);
  return chunk;
}

function injectPackIntoCharacterCardObject(cardObj, packObj, ch) {
  if (!cardObj || typeof cardObj !== 'object' || Array.isArray(cardObj)) {
    throw new Error('酒馆导出的角色卡 JSON 结构异常，无法写入随卡配乐');
  }
  if (!cardObj.data || typeof cardObj.data !== 'object' || Array.isArray(cardObj.data)) {
    cardObj.data = {
      name: cardObj.name || (ch && ch.name) || '',
      description: cardObj.description || (ch && ch.description) || '',
      personality: cardObj.personality || (ch && ch.personality) || '',
      scenario: cardObj.scenario || (ch && ch.scenario) || '',
      first_mes: cardObj.first_mes || (ch && ch.first_mes) || '',
      mes_example: cardObj.mes_example || (ch && ch.mes_example) || '',
      extensions: {}
    };
    if (!cardObj.spec) cardObj.spec = 'chara_card_v2';
    if (!cardObj.spec_version) cardObj.spec_version = '2.0';
  }
  if (!cardObj.data.extensions || typeof cardObj.data.extensions !== 'object' || Array.isArray(cardObj.data.extensions)) {
    cardObj.data.extensions = {};
  }
  cardObj.data.extensions[EMBED_VAR_KEY] = packObj;
  if (cardObj.extensions && typeof cardObj.extensions === 'object' && cardObj.extensions !== cardObj.data.extensions) {
    delete cardObj.extensions[EMBED_VAR_KEY];
  }
  if (typeof cardObj.json_data === 'string') {
    delete cardObj.json_data;
  }
  return cardObj;
}

async function ensureEmbeddedPackInJsonCardBlob(rawBlob, packObj, ch) {
  if (!packObj || !Array.isArray(packObj.tracks) || packObj.tracks.length === 0) return rawBlob;
  const rawText = await rawBlob.text();
  let cardJson = null;
  try {
    cardJson = JSON.parse(rawText);
  } catch (_) {
    throw new Error('酒馆导出的角色卡 JSON 格式无效，无法写入随卡配乐');
  }
  const existing = cardJson && cardJson.data && cardJson.data.extensions && cardJson.data.extensions[EMBED_VAR_KEY];
  if (
    existing &&
    existing.packId === packObj.packId &&
    Array.isArray(existing.tracks) &&
    existing.tracks.length === packObj.tracks.length
  ) {
    return rawBlob;
  }
  injectPackIntoCharacterCardObject(cardJson, packObj, ch);
  return new Blob([JSON.stringify(cardJson, null, 2)], { type: 'application/json' });
}

async function ensureEmbeddedPackInPngCardBlob(rawBlob, packObj, ch) {
  if (!packObj || !Array.isArray(packObj.tracks) || packObj.tracks.length === 0) return rawBlob;
  if (!rawBlob || typeof rawBlob.arrayBuffer !== 'function') return rawBlob;
  const bytes = new Uint8Array(await rawBlob.arrayBuffer());
  if (bytes.length < 20) return rawBlob;
  for (let m = 0; m < 8; m++) {
    if (bytes[m] !== PNG_MAGIC_BYTES[m]) return rawBlob;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outParts = [bytes.subarray(0, 8)];
  let offset = 8;
  let foundCardChunk = false;
  let allMatchedAlready = true;
  let sawIend = false;

  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset, false);
    const chunkEnd = offset + 12 + len;
    if (chunkEnd > bytes.length) return rawBlob;
    const typeStr = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );
    if (typeStr === 'tEXt' && len > 5) {
      const dataStart = offset + 8;
      const dataEnd = dataStart + len;
      let nulIdx = -1;
      const maxKwEnd = Math.min(dataEnd, dataStart + 16);
      for (let k = dataStart; k < maxKwEnd; k++) {
        if (bytes[k] === 0) {
          nulIdx = k;
          break;
        }
      }
      if (nulIdx > dataStart) {
        let kw = '';
        for (let k = dataStart; k < nulIdx; k++) kw += String.fromCharCode(bytes[k]);
        const kwLow = kw.toLowerCase();
        if (kwLow === 'chara' || kwLow === 'ccv3') {
          foundCardChunk = true;
          let b64Ascii = '';
          const b64Slice = bytes.subarray(nulIdx + 1, dataEnd);
          const CHUNK = 0x8000;
          for (let s = 0; s < b64Slice.length; s += CHUNK) {
            b64Ascii += String.fromCharCode.apply(null, b64Slice.subarray(s, s + CHUNK));
          }
          try {
            const parsed = JSON.parse(decodeUtf8Base64ToString(b64Ascii));
            const existing = parsed && parsed.data && parsed.data.extensions && parsed.data.extensions[EMBED_VAR_KEY];
            if (
              existing &&
              existing.packId === packObj.packId &&
              Array.isArray(existing.tracks) &&
              existing.tracks.length === packObj.tracks.length
            ) {
              outParts.push(bytes.subarray(offset, chunkEnd));
            } else {
              allMatchedAlready = false;
              injectPackIntoCharacterCardObject(parsed, packObj, ch);
              if (kwLow === 'ccv3') {
                parsed.spec = 'chara_card_v3';
                parsed.spec_version = parsed.spec_version || '3.0';
              }
              outParts.push(buildPngTextChunk(kw, JSON.stringify(parsed)));
            }
            offset = chunkEnd;
            continue;
          } catch (_) {}
        }
      }
    }
    if (typeStr === 'IEND') {
      sawIend = true;
      if (!foundCardChunk) {
        allMatchedAlready = false;
        const baseCard = {
          name: (ch && ch.name) || '',
          description: (ch && ch.description) || '',
          personality: (ch && ch.personality) || '',
          scenario: (ch && ch.scenario) || '',
          first_mes: (ch && ch.first_mes) || '',
          mes_example: (ch && ch.mes_example) || '',
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: Object.assign({}, (ch && ch.data) || {}, {
            name: (ch && ch.name) || '',
            extensions: Object.assign({}, (ch && ch.data && ch.data.extensions) || {}, {
              [EMBED_VAR_KEY]: packObj
            })
          })
        };
        outParts.push(buildPngTextChunk('chara', JSON.stringify(baseCard)));
      }
      outParts.push(bytes.subarray(offset, chunkEnd));
      break;
    }
    outParts.push(bytes.subarray(offset, chunkEnd));
    offset = chunkEnd;
  }

  if (!sawIend || (foundCardChunk && allMatchedAlready)) return rawBlob;
  return new Blob(outParts, { type: 'image/png' });
}

export function extractEmbeddedPackFromCharExtensions(extObj) {
  if (!extObj || typeof extObj !== 'object') return null;
  if (extObj[EMBED_VAR_KEY] && Array.isArray(extObj[EMBED_VAR_KEY].tracks)) {
    return extObj[EMBED_VAR_KEY];
  }
  const searchNested = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 6) return null;
    if (node[EMBED_VAR_KEY] && Array.isArray(node[EMBED_VAR_KEY].tracks)) {
      return node[EMBED_VAR_KEY];
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const hit = searchNested(node[i], depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    const keys = Object.keys(node);
    for (let k = 0; k < keys.length; k++) {
      if (isUnsafeObjKey(keys[k])) continue;
      const hit = searchNested(node[keys[k]], depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  return searchNested(extObj, 0);
}

export function createCardBundleService({
  store,
  trackRepo,
  folderRepo,
  settingsRepo,
  diskStore,
  audioFetcher,
  notify,
  getSTContext,
  getCurrentCharacterInfo,
  reloadViewTracks,
  fetchFn: customFetchFn
}) {
  const fetchFn = typeof customFetchFn === 'function'
    ? customFetchFn
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  let unpackChain = Promise.resolve();
  const probedCardDiskBytesMap = new Map();
  const scannedCardSummaryCache = new Map();
  let activeBundledScanSeq = 0;

  function measureCleanCharacterJsonBytes(ch) {
    if (!ch || typeof ch !== 'object') return 2048;
    try {
      const cleanExt = Object.assign({}, (ch.data && ch.data.extensions) || {});
      delete cleanExt[EMBED_VAR_KEY];
      const cleanData = Object.assign({}, ch.data || {}, { extensions: cleanExt });
      const cleanRoot = Object.assign({}, ch, { data: cleanData });
      delete cleanRoot.json_data;
      if (cleanRoot.extensions && typeof cleanRoot.extensions === 'object') {
        const rootExt = Object.assign({}, cleanRoot.extensions);
        delete rootExt[EMBED_VAR_KEY];
        cleanRoot.extensions = rootExt;
      }
      const str = JSON.stringify(cleanRoot, null, 2);
      const len = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(str).byteLength : str.length;
      return Math.max(512, len);
    } catch (_) {
      return 2048;
    }
  }

  function estimatePackSerializedJsonBytes({
    readableLocalBytes = 0,
    localTrackCount = 0,
    urlTrackCount = 0,
    extraMetaBytes = 0
  } = {}) {
    const rawAudio = Math.max(0, Number(readableLocalBytes) || 0);
    const b64AudioChars = rawAudio > 0 ? Math.ceil(rawAudio / 3) * 4 : 0;
    return (
      360 +
      b64AudioChars +
      Math.max(0, Number(localTrackCount) || 0) * 380 +
      Math.max(0, Number(urlTrackCount) || 0) * 360 +
      Math.max(0, Number(extraMetaBytes) || 0)
    );
  }

  function estimatePngDualTextChunksBytes(packJsonBytes) {
    const safeJson = Math.max(0, Number(packJsonBytes) || 0);
    if (!(safeJson > 0)) return 0;
    // SillyTavern PNG 角色卡同时写入 chara (V2) 与 ccv3 (V3) 双 tEXt Base64 块：2 * (4/3) * (4/3) ≈ 3.556x
    return 2 * (20 + Math.ceil(safeJson / 3) * 4);
  }

  function estimateBundledPackPngOverheadBytes(bundled) {
    if (!bundled || !Array.isArray(bundled.tracks) || bundled.tracks.length === 0) return 0;
    const safeAudio = Math.max(0, Number(bundled.totalBytes) || 0);
    if (safeAudio > 0) {
      const totalCnt = bundled.tracks.length;
      const b64Cnt =
        bundled.localEmbeddedCount !== undefined
          ? parseInt(bundled.localEmbeddedCount, 10) || 0
          : bundled.tracks.filter((x) => x && (x.b64 || x._hadEmbeddedB64)).length;
      const urlCnt = Math.max(0, totalCnt - b64Cnt);
      const packJson = estimatePackSerializedJsonBytes({
        readableLocalBytes: safeAudio,
        localTrackCount: b64Cnt || 1,
        urlTrackCount: urlCnt
      });
      return estimatePngDualTextChunksBytes(packJson);
    }
    try {
      const rawJson = JSON.stringify(bundled);
      const jsonBytes =
        typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(rawJson).byteLength : rawJson.length;
      return estimatePngDualTextChunksBytes(jsonBytes);
    } catch (_) {
      return 1024;
    }
  }

  async function probeActiveCharacterDiskBytes(explicitAvatar = '') {
    const resolved = resolveActiveSTCharacterEntry();
    const avatar = String(explicitAvatar || (resolved && resolved.ch && resolved.ch.avatar) || '').trim();
    if (!avatar || !fetchFn) return 0;
    const cached = probedCardDiskBytesMap.get(avatar);
    if (cached && Date.now() - cached.at < 15000 && cached.bytes > 0) {
      return cached.bytes;
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const tid = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 800) : null;
    try {
      const resp = await fetchFn(
        `/characters/${encodeURIComponent(avatar)}`,
        Object.assign(
          { method: 'HEAD', credentials: 'same-origin', cache: 'no-store' },
          ctrl ? { signal: ctrl.signal } : {}
        )
      );
      if (resp && resp.ok && resp.headers && typeof resp.headers.get === 'function') {
        const ctype = String(resp.headers.get('content-type') || '').toLowerCase();
        if (!ctype.includes('text/html')) {
          const clen = Number(resp.headers.get('content-length') || 0);
          if (Number.isFinite(clen) && clen > 0) {
            const prev = cached ? cached.bytes : 0;
            probedCardDiskBytesMap.set(avatar, { bytes: clen, at: Date.now() });
            return prev !== clen ? clen : clen;
          }
        }
      }
    } catch (_) {
    } finally {
      if (tid) clearTimeout(tid);
    }
    return cached ? cached.bytes : 0;
  }

  function getEstimatedCurrentCardBytes(bundledOverride = null) {
    const bundled = bundledOverride || getBundledInfo();
    const resolved = resolveActiveSTCharacterEntry();
    const ch = resolved && resolved.ch ? resolved.ch : null;
    const avatar = ch && ch.avatar ? String(ch.avatar).trim() : '';
    const existingPngOverhead = estimateBundledPackPngOverheadBytes(bundled);
    const cached = avatar ? probedCardDiskBytesMap.get(avatar) : null;
    const diskBytes = cached && cached.bytes > 0 ? cached.bytes : 0;
    if (diskBytes > 0) {
      if (existingPngOverhead > 0 && diskBytes < existingPngOverhead * 0.85) {
        return diskBytes + existingPngOverhead;
      }
      return diskBytes;
    }
    const baseJsonBytes = measureCleanCharacterJsonBytes(ch);
    const estCleanPngBytes = Math.round(baseJsonBytes * (8 / 3)) + 320 * 1024;
    return estCleanPngBytes + existingPngOverhead;
  }

  async function estimateExportOutputBytes({
    kind = 'card_bundle_and_export',
    formatChoice = 'png',
    trackList = [],
    localCheck = null
  } = {}) {
    const items = localCheck && Array.isArray(localCheck.items) ? localCheck.items : [];
    const hasReadableFlag = items.some((it) => it && typeof it.readable === 'boolean');
    const readableLocalBytes = hasReadableFlag
      ? items.reduce((acc, it) => acc + (it && it.readable ? Math.max(0, Number(it.bytes) || 0) : 0), 0)
      : Math.max(0, Number(localCheck && localCheck.totalBytes) || 0);
    const localTrackCount = items.length;
    const totalListCount = Array.isArray(trackList) && trackList.length >= localTrackCount ? trackList.length : localTrackCount;
    const urlTrackCount = Math.max(0, totalListCount - localTrackCount);
    const packJsonBytes = estimatePackSerializedJsonBytes({
      readableLocalBytes,
      localTrackCount,
      urlTrackCount
    });

    if (kind === 'music_pack') {
      return 512 + packJsonBytes;
    }

    const resolved = resolveActiveSTCharacterEntry();
    const ch = resolved && resolved.ch ? resolved.ch : null;
    const avatar = ch && ch.avatar ? String(ch.avatar).trim() : '';
    const baseJsonBytes = measureCleanCharacterJsonBytes(ch);
    const fmt = String(formatChoice || 'png').toLowerCase();

    if (kind === 'card_bundle_and_export' && fmt === 'json') {
      return baseJsonBytes + packJsonBytes;
    }

    const newPngPackBytes = estimatePngDualTextChunksBytes(packJsonBytes);
    const diskBytes = avatar ? await probeActiveCharacterDiskBytes(avatar) : 0;
    let cleanBasePngBytes = 0;
    if (diskBytes > 0) {
      const existingPack = findEmbeddedPackFromCardSources();
      const oldPngOverhead = estimateBundledPackPngOverheadBytes(existingPack);
      cleanBasePngBytes =
        existingPack && diskBytes > oldPngOverhead + 16384
          ? diskBytes - oldPngOverhead
          : diskBytes;
    } else {
      cleanBasePngBytes = Math.round(baseJsonBytes * (8 / 3)) + 320 * 1024;
    }
    return cleanBasePngBytes + newPngPackBytes;
  }

  function resolveActiveSTCharacterEntry() {
    const ctx = getSTContext();
    if (!ctx || !ctx.characters) return null;
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (ctx.groupId || (win && win.selected_group)) return null;
    const chIdx =
      ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== ''
        ? ctx.characterId
        : win && win.this_chid !== undefined && win.this_chid !== null && win.this_chid !== ''
        ? win.this_chid
        : null;
    if (chIdx === null || chIdx === undefined || !ctx.characters[chIdx]) return null;
    return { ctx, chIdx, ch: ctx.characters[chIdx] };
  }

  function resolveCharacterEntryForTarget(targetCharInfo = null) {
    const ctx = getSTContext();
    if (!ctx || !Array.isArray(ctx.characters)) return null;
    if (targetCharInfo && targetCharInfo.isCharacter && targetCharInfo.key && String(targetCharInfo.key).startsWith('char::')) {
      const wantedAvatar = targetCharInfo.avatar || String(targetCharInfo.key).slice(6);
      if (wantedAvatar) {
        const idxByAvatar = ctx.characters.findIndex((c) => c && c.avatar === wantedAvatar);
        if (idxByAvatar >= 0) return { ctx, chIdx: idxByAvatar, ch: ctx.characters[idxByAvatar] };
        const idxByName = ctx.characters.findIndex((c) => c && !c.avatar && c.name === wantedAvatar);
        if (idxByName >= 0) return { ctx, chIdx: idxByName, ch: ctx.characters[idxByName] };
      }
    }
    return resolveActiveSTCharacterEntry();
  }

  function getCardInstanceSig(targetCharInfo = null) {
    try {
      const resolved = resolveCharacterEntryForTarget(targetCharInfo);
      if (resolved && resolved.ch) {
        const ch = resolved.ch;
        return String(ch.create_date || ch.date_added || '').trim().slice(0, 120);
      }
    } catch (_) {}
    return '';
  }

  function findEmbeddedPackFromCardSources(targetCharInfo = null) {
    try {
      const resolved = resolveCharacterEntryForTarget(targetCharInfo);
      if (resolved && resolved.ch) {
        const ch = resolved.ch;
        if (ch.data && ch.data.extensions) {
          const hit = extractEmbeddedPackFromCharExtensions(ch.data.extensions);
          if (hit) return hit;
        }
        if (ch.extensions) {
          const hitRoot = extractEmbeddedPackFromCharExtensions(ch.extensions);
          if (hitRoot) return hitRoot;
        }
        if (typeof ch.json_data === 'string' && ch.json_data.includes(EMBED_VAR_KEY)) {
          try {
            const parsedJson = JSON.parse(ch.json_data);
            const hitJson =
              extractEmbeddedPackFromCharExtensions(parsedJson && parsedJson.data && parsedJson.data.extensions) ||
              extractEmbeddedPackFromCharExtensions(parsedJson && parsedJson.extensions);
            if (hitJson) return hitJson;
          } catch (_) {}
        }
        if (
          resolved.ctx &&
          resolved.ctx.characterData &&
          (!resolved.ctx.characterData.avatar || resolved.ctx.characterData.avatar === ch.avatar)
        ) {
          const hitCtxData =
            extractEmbeddedPackFromCharExtensions(
              resolved.ctx.characterData.data && resolved.ctx.characterData.data.extensions
            ) || extractEmbeddedPackFromCharExtensions(resolved.ctx.characterData.extensions);
          if (hitCtxData) return hitCtxData;
        }
      }
    } catch (_) {}
    return null;
  }

  function getBundledInfo() {
    const cached = store.getState().bundledInfoCache;
    if (cached) return cached;
    return findEmbeddedPackFromCardSources();
  }

  async function inspectLocalTracksForExportPrompt(trackList) {
    const items = [];
    let totalBytes = 0;
    let unreadableCount = 0;
    const arr = Array.isArray(trackList) ? trackList : [];
    for (let i = 0; i < arr.length; i++) {
      const t = arr[i];
      if (!t) continue;
      if (isUrlOriginTrack(t) && (t.url || t.originalUrl)) continue;
      const blob = await diskStore.readLocalTrackAsBlobForExport(t);
      const bytes = blob && Number(blob.size) > 0 ? Number(blob.size) : (Number(t.size) || 0);
      const readable = Boolean(blob && Number(blob.size) > 0);
      if (!readable) unreadableCount++;
      totalBytes += bytes;
      items.push({
        id: t.id,
        title: String(t.title || t.localFileName || `本地歌曲 #${items.length + 1}`),
        fileName: String(t.localFileName || ''),
        scopeName: !t.charKey || t.charKey === '__GLOBAL__' ? '全局音乐：通用' : `角色音乐：${t.charName || '角色'}`,
        bytes,
        readable
      });
    }
    return {
      hasLocal: items.length > 0,
      items,
      totalBytes,
      unreadableCount
    };
  }

  async function serializeTrackForExport(t, index, includeOfflineCachedUrlAudio = false, exportOpts = {}) {
    const embedLocalFiles = Boolean(exportOpts.embedLocalFiles);
    const rawExportMood = String(t.mood || 'default').trim();
    const cleanExportMood =
      rawExportMood === GLOBAL_CHAR_FAV_FOLDER_ID || rawExportMood.endsWith('::cf_char_favorites')
        ? 'default'
        : (LEGACY_BUILTIN_REMAP[rawExportMood] || rawExportMood);
    const common = {
      layer: 'bgm',
      charKey: t.charKey,
      charName: t.charName,
      title: t.title,
      mood: cleanExportMood,
      keywords: t.keywords,
      sceneRule: t.sceneRule || '',
      gainPct: t.gainPct !== undefined ? Number(t.gainPct) : 100,
      startSec: t.startSec !== undefined ? Number(t.startSec) : 0,
      isDefault: Boolean(t.isDefault),
      mime: t.mime || 'audio/mpeg',
      order: t.order !== undefined ? t.order : index,
      fromEmbeddedCard: t.fromEmbeddedCard ? true : undefined,
      addedAt: t.addedAt || undefined,
      playCount: Number(t.playCount) || undefined
    };
    if (t.cover && typeof t.cover === 'string') {
      common.cover = String(t.cover).slice(0, 2048);
    }
    if (exportOpts.includePlayClientMap) {
      if (Number(t.playBaseCount) > 0) {
        common.playBaseCount = Math.max(0, Math.floor(Number(t.playBaseCount) || 0));
      }
      if (t.playByClient && typeof t.playByClient === 'object') {
        const cleanMap = {};
        Object.keys(t.playByClient).forEach((cid) => {
          if (!cid || isUnsafeObjKey(cid)) return;
          const v = Math.floor(Number(t.playByClient[cid]) || 0);
          if (v > 0) cleanMap[String(cid).slice(0, 80)] = v;
        });
        if (Object.keys(cleanMap).length > 0) {
          common.playByClient = cleanMap;
        }
      }
    }

    const hasManOffline = Boolean(includeOfflineCachedUrlAudio && getSafeCanonicalDiskPath(t) && !t.autoCached);
    if (isUrlOriginTrack(t) && (t.url || t.originalUrl) && !hasManOffline) {
      common.sourceType = 'url';
      common.originType = 'url';
      common.url = normalizeAudioUrl(t.url || t.originalUrl);
      return common;
    }

    if (!embedLocalFiles) {
      common.sourceType = 'local_file';
      common.originType = 'local';
      common.localFileName = String(t.localFileName || (t.title ? `${t.title}.mp3` : '')).slice(0, 180);
      if (t.localRelPath) common.localRelPath = String(t.localRelPath).slice(0, 260);
      common.size = Number(t.size) || 0;
      return common;
    }

    const blob = await diskStore.readLocalTrackAsBlobForExport(t);
    if (!blob) {
      if (t.url || t.originalUrl) {
        common.sourceType = 'url';
        common.originType = 'url';
        common.url = normalizeAudioUrl(t.url || t.originalUrl);
        return common;
      }
      common.sourceType = 'local_file';
      common.originType = 'local';
      common.localFileName = String(t.localFileName || (t.title ? `${t.title}.mp3` : '')).slice(0, 180);
      if (t.localRelPath) common.localRelPath = String(t.localRelPath).slice(0, 260);
      common.size = Number(t.size) || 0;
      common._fallbackMetaOnly = true;
      return common;
    }

    common.sourceType = hasManOffline ? 'disk_cached_url' : 'local';
    common.originType = 'local';
    if (t.localFileName) common.localFileName = String(t.localFileName).slice(0, 180);
    if (t.url || t.originalUrl) common.url = normalizeAudioUrl(t.url || t.originalUrl);
    common.mime = t.mime || blob.type || 'audio/mpeg';
    common.size = Number(blob.size) || Number(t.size) || 0;
    common.b64 = await blobToBase64(blob);
    return common;
  }

  /**
   * 场景二：作者角色卡打包全歌单预检（不遇首错中断，全量收集问题并提供一键跳转编辑，白名单明文 HTTP 实测自动无损升级 HTTPS）
   */
  async function runAuthorCardPackPreflight(list) {
    const arr = Array.isArray(list) ? list : [];
    const failedItems = [];
    const validTracks = [];
    const customPublicTracks = [];
    const autoUpgradedItems = [];

    for (let i = 0; i < arr.length; i++) {
      const t = arr[i];
      if (!t) continue;
      const trackTitle = String(t.title || `曲目 #${i + 1}`);
      const rawTrackUrl = String(t.url || t.originalUrl || '').trim();
      const hasManualLocalDiskCopy = Boolean(getSafeCanonicalDiskPath(t) && !t.autoCached);

      if (isUrlOriginTrack(t) && !hasManualLocalDiskCopy) {
        if (!rawTrackUrl) {
          failedItems.push({
            trackId: t.id,
            title: trackTitle,
            host: '空地址',
            url: '',
            reason: '音频外链 URL 为空，请补充有效的公开音频直链'
          });
          continue;
        }

        const normTrackUrl = normalizeAudioUrl(rawTrackUrl);
        const cls = classifyCardShareAudioUrl(normTrackUrl);

        if (cls.tier === 'trusted_platform' && cls.allowedNow) {
          if (t.url !== cls.normalizedUrl) {
            t.url = cls.normalizedUrl;
            t.originalUrl = cls.normalizedUrl;
            try {
              await trackRepo.updateTrackMeta(t.id, (rec) => {
                rec.url = cls.normalizedUrl;
                rec.originalUrl = cls.normalizedUrl;
              });
            } catch (_) {}
          }
          validTracks.push(t);
          continue;
        }

        if (cls.tier === 'upgradable_trusted_http' && cls.httpsUpgradeUrl) {
          const verifyRes = await audioFetcher.verifyUpgradedHttpsAudioReachable(cls.httpsUpgradeUrl);
          if (verifyRes.ok && verifyRes.httpsUrl) {
            t.url = verifyRes.httpsUrl;
            t.originalUrl = verifyRes.httpsUrl;
            try {
              await trackRepo.updateTrackMeta(t.id, (rec) => {
                rec.url = verifyRes.httpsUrl;
                rec.originalUrl = verifyRes.httpsUrl;
              });
            } catch (_) {}
            autoUpgradedItems.push({
              trackId: t.id,
              title: trackTitle,
              fromUrl: normTrackUrl,
              toUrl: verifyRes.httpsUrl,
              platformName: cls.platformName || cls.host
            });
            validTracks.push(t);
            continue;
          }
          failedItems.push({
            trackId: t.id,
            title: trackTitle,
            host: cls.host || extractHostForDisplay(normTrackUrl),
            url: normTrackUrl,
            canAuthorForcePack: true,
            reason:
              (verifyRes && verifyRes.reason ? `${verifyRes.reason}；` : '') +
              '自动升级 HTTPS 未响应，仍可作为原 HTTP 外链一并打包（玩家端需确认载入）'
          });
          customPublicTracks.push(t);
          continue;
        }

        if (cls.canAuthorForcePack) {
          let finalCustomUrl = cls.normalizedUrl || normTrackUrl;
          if (cls.httpsUpgradeCandidateUrl && audioFetcher && typeof audioFetcher.verifyUpgradedHttpsAudioReachable === 'function') {
            try {
              const upgCustom = await audioFetcher.verifyUpgradedHttpsAudioReachable(cls.httpsUpgradeCandidateUrl, {
                allowCustomPublic: true
              });
              if (upgCustom && upgCustom.ok && upgCustom.httpsUrl) {
                finalCustomUrl = upgCustom.httpsUrl;
                t.url = finalCustomUrl;
                t.originalUrl = finalCustomUrl;
                try {
                  await trackRepo.updateTrackMeta(t.id, (rec) => {
                    rec.url = finalCustomUrl;
                    rec.originalUrl = finalCustomUrl;
                  });
                } catch (_) {}
                autoUpgradedItems.push({
                  trackId: t.id,
                  title: trackTitle,
                  fromUrl: normTrackUrl,
                  toUrl: finalCustomUrl,
                  platformName: cls.host || extractHostForDisplay(finalCustomUrl)
                });
              }
            } catch (_) {}
          }
          if (t.url !== finalCustomUrl) {
            t.url = finalCustomUrl;
            t.originalUrl = finalCustomUrl;
            try {
              await trackRepo.updateTrackMeta(t.id, (rec) => {
                rec.url = finalCustomUrl;
                rec.originalUrl = finalCustomUrl;
              });
            } catch (_) {}
          }
          const refreshedCls = classifyCardShareAudioUrl(finalCustomUrl);
          failedItems.push({
            trackId: t.id,
            title: trackTitle,
            host: refreshedCls.host || cls.host || extractHostForDisplay(finalCustomUrl),
            url: finalCustomUrl,
            canAuthorForcePack: true,
            reason:
              refreshedCls.reason ||
              cls.reason ||
              '该域名不在内置免提示白名单内，但已通过公网安全检查（可一并写入导出，玩家首次开卡时点一次确认即可播放）'
          });
          customPublicTracks.push(t);
          continue;
        }

        failedItems.push({
          trackId: t.id,
          title: trackTitle,
          host: cls.host || extractHostForDisplay(normTrackUrl || rawTrackUrl),
          url: normTrackUrl || rawTrackUrl,
          canAuthorForcePack: false,
          reason: cls.reason || '该链接存在安全隐患或并非可播放的音频直链，已拦截'
        });
        continue;
      }

      validTracks.push(t);
    }

    if (autoUpgradedItems.length > 0 && reloadViewTracks) {
      await reloadViewTracks();
    }

    const hardBlockedCount = failedItems.filter((it) => !it.canAuthorForcePack).length;

    return {
      allPassed: failedItems.length === 0,
      totalInputCount: arr.length,
      validTracks,
      validCount: validTracks.length,
      customPublicTracks,
      customPublicCount: customPublicTracks.length,
      hardBlockedCount,
      failedItems,
      autoUpgradedItems
    };
  }

  async function writeExtensionPackOnChar(packObjOrNull, targetCharInfo = null) {
    const resolved = targetCharInfo
      ? resolveCharacterEntryForTarget(targetCharInfo)
      : resolveActiveSTCharacterEntry();
    if (!resolved) return false;
    const { ctx, chIdx, ch } = resolved;
    if (!ch || !ch.avatar) return false;

    if (!ch.data) ch.data = {};
    if (!ch.data.extensions) ch.data.extensions = {};
    const hadPrevDataExt = Object.prototype.hasOwnProperty.call(ch.data.extensions, EMBED_VAR_KEY);
    const prevDataExtVal = ch.data.extensions[EMBED_VAR_KEY];
    const hadPrevRootExt = Boolean(ch.extensions && Object.prototype.hasOwnProperty.call(ch.extensions, EMBED_VAR_KEY));
    const prevRootExtVal = ch.extensions ? ch.extensions[EMBED_VAR_KEY] : undefined;

    if (packObjOrNull) {
      ch.data.extensions[EMBED_VAR_KEY] = packObjOrNull;
      if (ctx.characterData && (!ctx.characterData.avatar || ctx.characterData.avatar === ch.avatar)) {
        if (!ctx.characterData.data) ctx.characterData.data = {};
        if (!ctx.characterData.data.extensions) ctx.characterData.data.extensions = {};
        ctx.characterData.data.extensions[EMBED_VAR_KEY] = packObjOrNull;
      }
    } else {
      delete ch.data.extensions[EMBED_VAR_KEY];
      if (ch.extensions) delete ch.extensions[EMBED_VAR_KEY];
      if (typeof ch.json_data === 'string' && ch.json_data.includes(EMBED_VAR_KEY)) {
        try {
          const parsedJd = JSON.parse(ch.json_data);
          if (parsedJd && parsedJd.data && parsedJd.data.extensions) delete parsedJd.data.extensions[EMBED_VAR_KEY];
          if (parsedJd && parsedJd.extensions) delete parsedJd.extensions[EMBED_VAR_KEY];
          ch.json_data = JSON.stringify(parsedJd);
        } catch (_) {}
      }
      if (ctx.characterData && (!ctx.characterData.avatar || ctx.characterData.avatar === ch.avatar)) {
        if (ctx.characterData.data && ctx.characterData.data.extensions) {
          delete ctx.characterData.data.extensions[EMBED_VAR_KEY];
        }
        if (ctx.characterData.extensions) delete ctx.characterData.extensions[EMBED_VAR_KEY];
      }
    }

    let ok = false;
    try {
      if (typeof ctx.writeExtensionField === 'function') {
        await Promise.resolve(ctx.writeExtensionField(chIdx, EMBED_VAR_KEY, packObjOrNull || null));
        if (!packObjOrNull) {
          if (ch.data && ch.data.extensions) delete ch.data.extensions[EMBED_VAR_KEY];
          if (ch.extensions) delete ch.extensions[EMBED_VAR_KEY];
        }
        ok = true;
      }
    } catch (_) {}

    if ((!ok || !packObjOrNull) && fetchFn) {
      try {
        const headers =
          typeof ctx.getRequestHeaders === 'function'
            ? Object.assign({}, ctx.getRequestHeaders(), { 'Content-Type': 'application/json' })
            : { 'Content-Type': 'application/json' };
        const resp = await fetchFn('/api/characters/merge-attributes', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            avatar: ch.avatar,
            data: { extensions: { [EMBED_VAR_KEY]: packObjOrNull || null } }
          })
        });
        if (resp && resp.ok) ok = true;
      } catch (_) {}
    }

    if (ok && ch.avatar) {
      const avKey = String(ch.avatar).trim();
      probedCardDiskBytesMap.delete(avKey);
      scannedCardSummaryCache.delete(avKey);
    }
    if (!ok) {
      if (hadPrevDataExt) ch.data.extensions[EMBED_VAR_KEY] = prevDataExtVal;
      else delete ch.data.extensions[EMBED_VAR_KEY];
      if (ch.extensions) {
        if (hadPrevRootExt) ch.extensions[EMBED_VAR_KEY] = prevRootExtVal;
        else delete ch.extensions[EMBED_VAR_KEY];
      }
    }
    return ok;
  }

  function buildClientExportOnlySummary(packObj) {
    if (!packObj || typeof packObj !== 'object') return null;
    const slimTracks = Array.isArray(packObj.tracks)
      ? packObj.tracks.map((tr) => {
          if (!tr || typeof tr !== 'object') return tr;
          const copy = Object.assign({}, tr);
          if (copy.b64) {
            delete copy.b64;
            copy._hadEmbeddedB64 = true;
          }
          return copy;
        })
      : [];
    return Object.assign({}, packObj, {
      _clientExportOnly: true,
      tracks: slimTracks
    });
  }

  async function bundleIntoCharacterCard(opts = {}) {
    const st = store.getState();
    const isGroupContext = Boolean(st.currentChar && String(st.currentChar.key || '').startsWith('group::'));
    if (!st.currentChar || !st.currentChar.isCharacter || isGroupContext || !resolveActiveSTCharacterEntry()) {
      if (notify) {
        notify(
          isGroupContext
            ? '群聊模式不支持随单张角色卡打包，请切换至单人角色聊天，或改用下方「独立音乐包 (.bgmpack.json)」导出'
            : '请先进入一张具体的单人角色卡聊天界面，再执行随卡打包',
          'warning'
        );
      }
      return false;
    }
    const rawList = await trackRepo.getTracksByChar(st.currentChar.key, st.currentChar.name);
    if (rawList.length === 0) {
      if (notify) notify(`当前角色「${st.currentChar.name}」的角色音乐里还没有歌曲，请先添加歌曲`, 'warning');
      return false;
    }

    const skipFailedTracks = Boolean(opts.skipFailedTracks);
    const allowCustomPublicUrls = Boolean(opts.allowCustomPublicUrls);
    let list = rawList;
    if (!opts._preflightVerifiedList) {
      const preflight = await runAuthorCardPackPreflight(rawList);
      const hasUnresolvedBlocks = allowCustomPublicUrls
        ? preflight.hardBlockedCount > 0 && !skipFailedTracks
        : !preflight.allPassed && !skipFailedTracks;
      if (hasUnresolvedBlocks) {
        store.setState({
          activeSubModal: {
            type: 'pack_check',
            kind: 'card_bundle_only',
            totalInputCount: preflight.totalInputCount,
            validCount: preflight.validCount,
            customPublicCount: preflight.customPublicCount,
            hardBlockedCount: preflight.hardBlockedCount,
            failedItems: preflight.failedItems,
            autoUpgradedItems: preflight.autoUpgradedItems
          },
          packModalUrlHelpOpen: false,
          exportingCard: false,
          modalOpen: true
        }, 'pack:preflight_failed');
        return false;
      }
      if (allowCustomPublicUrls) {
        const allowedSet = new Set([].concat(preflight.validTracks, preflight.customPublicTracks));
        list = rawList.filter((item) => allowedSet.has(item));
      } else {
        list = skipFailedTracks ? preflight.validTracks : rawList;
      }
      if (list.length === 0) {
        if (notify) notify('没有剩余可打包的合规歌曲，请先修改存在风险或无效的歌曲外链', 'warning');
        return false;
      }
    } else {
      list = opts._preflightVerifiedList;
    }

    if (opts.embedLocalFiles === undefined) {
      const localCheck = await inspectLocalTracksForExportPrompt(list);
      if (localCheck.hasLocal) {
        const estimatedExportBytes = await estimateExportOutputBytes({
          kind: 'card_bundle_only',
          formatChoice: 'png',
          trackList: list,
          localCheck
        });
        store.setState({
          activeSubModal: {
            type: 'local_embed',
            kind: 'card_bundle_only',
            skipFailedTracks,
            allowCustomPublicUrls,
            scopeTitle: `角色音乐：${st.currentChar.name}`,
            items: localCheck.items,
            totalBytes: localCheck.totalBytes,
            estimatedExportBytes,
            unreadableCount: localCheck.unreadableCount
          },
          modalOpen: true
        }, 'pack:prompt_local_embed');
        return false;
      }
    }

    const embedLocal = Boolean(opts.embedLocalFiles);
    if (!opts.quietStart && notify) {
      notify('正在将角色音乐与分类设置写入角色卡扩展字段…', 'info');
    }

    const packedTracks = [];
    const sizeFailedItems = [];
    let totalBytes = 0;
    let localEmbeddedCount = 0;
    let localMetaOnlyCount = 0;
    let urlCount = 0;

    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const rawTrackUrl = t.url || t.originalUrl || '';
      const normTrackUrl = rawTrackUrl ? normalizeAudioUrl(rawTrackUrl) : '';
      const hasManualLocalDiskCopy = Boolean(getSafeCanonicalDiskPath(t) && !t.autoCached);
      const preCls = isUrlOriginTrack(t) && normTrackUrl ? classifyCardShareAudioUrl(normTrackUrl) : null;
      const allowedUrlForThisBundle = Boolean(
        preCls && ((preCls.tier === 'trusted_platform' && preCls.allowedNow) || (allowCustomPublicUrls && preCls.canAuthorForcePack))
      );
      const forbiddenUrlForCard = Boolean(preCls && !allowedUrlForThisBundle);

      const ser = await serializeTrackForExport(t, i, forbiddenUrlForCard && hasManualLocalDiskCopy, {
        embedLocalFiles: embedLocal
      });
      if (!ser) continue;
      delete ser._fallbackMetaOnly;
      delete ser.fromEmbeddedCard;

      if (ser.b64) {
        const approxBytes = Math.floor((ser.b64.replace(/=+$/, '').length * 3) / 4);
        if (approxBytes > MAX_IMPORT_AUDIO_BYTES) {
          sizeFailedItems.push({
            trackId: t.id,
            title: t.title || `曲目 #${i + 1}`,
            host: `本地内嵌音频 (${formatBytes(approxBytes)})`,
            url: '',
            reason: `单曲内嵌音频超过 40MB 安全上限（当前约 ${formatBytes(approxBytes)}），建议改用白名单外链 URL，或精简/移除该本地音频后重试`
          });
          continue;
        }
        if (totalBytes + approxBytes > MAX_IMPORT_PACK_AUDIO_BYTES) {
          sizeFailedItems.push({
            trackId: t.id,
            title: t.title || `曲目 #${i + 1}`,
            host: `内嵌总体积超限 (${formatBytes(totalBytes + approxBytes)})`,
            url: '',
            reason: '随卡内嵌音频累计体积超过 100MB 上限，建议改用白名单外链 URL，或精简部分本地音频后重试'
          });
          continue;
        }
        ser.sourceType = 'local';
        delete ser.url;
        localEmbeddedCount++;
        totalBytes += approxBytes;
      } else if (ser.sourceType === 'url') {
        const serCls = classifyCardShareAudioUrl(ser.url);
        const canPackThisUrl =
          (serCls.tier === 'trusted_platform' && serCls.allowedNow) ||
          (allowCustomPublicUrls && Boolean(serCls.canAuthorForcePack));
        if (!canPackThisUrl) {
          sizeFailedItems.push({
            trackId: t.id,
            title: t.title || `曲目 #${i + 1}`,
            host: serCls.host || extractHostForDisplay(ser.url || normTrackUrl),
            url: ser.url || normTrackUrl,
            canAuthorForcePack: Boolean(serCls.canAuthorForcePack),
            reason: serCls.reason || '该链接不在随卡分享公共音频平台白名单内或不符合安全规范'
          });
          continue;
        }
        ser.url = serCls.normalizedUrl;
        urlCount++;
      } else {
        localMetaOnlyCount++;
      }

      delete ser.charKey;
      delete ser.charName;
      packedTracks.push(ser);
    }

    if (sizeFailedItems.length > 0 && !skipFailedTracks) {
      store.setState({
        activeSubModal: {
          type: 'pack_check',
          kind: 'card_bundle_only',
          embedLocalFiles: embedLocal,
          totalInputCount: list.length,
          validCount: packedTracks.length,
          failedItems: sizeFailedItems,
          autoUpgradedItems: []
        },
        packModalUrlHelpOpen: false,
        exportingCard: false,
        modalOpen: true
      }, 'pack:size_failed');
      return false;
    }

    const localCount = localEmbeddedCount + localMetaOnlyCount;
    const usedFolderIds = new Set(list.map((t) => t.mood || 'default'));
    const allCustom = await folderRepo.getCustomFoldersRaw();
    const cardCustomFolders = allCustom
      .filter((cf) => cf && (cf.scopeKey === st.currentChar.key || usedFolderIds.has(cf.id)))
      .map((cf) => sanitizeCustomFolderForExport(cf, st.currentChar.key))
      .filter(Boolean);

    const charBoundAll = await folderRepo.getCharBoundFoldersAll();
    const boundSet = new Set(
      [].concat(
        Array.isArray(charBoundAll[st.currentChar.key]) ? charBoundAll[st.currentChar.key] : [],
        Array.from(usedFolderIds),
        cardCustomFolders.map((cf) => cf.id)
      ).filter(Boolean)
    );
    const scopedOvAll = await folderRepo.getScopedBuiltinOverridesAll();
    const cardBuiltinOverrides = scopedOvAll[st.currentChar.key] || {};
    const deletedAll = await folderRepo.getDeletedBuiltinsAll();
    const cardDeletedBuiltins = deletedAll[st.currentChar.key] || [];

    const newPackId = `pk_${Date.now()}`;
    const packObj = {
      packId: newPackId,
      charKey: st.currentChar.key,
      charName: st.currentChar.name,
      totalBytes,
      localCount,
      localEmbeddedCount,
      localMetaOnlyCount,
      urlCount,
      boundFolderIds: Array.from(boundSet),
      deletedBuiltinIds: cardDeletedBuiltins,
      customFolders: cardCustomFolders,
      builtinOverrides: cardBuiltinOverrides,
      tracks: packedTracks
    };

    if (typeof trackRepo.markEntitiesEnteredSyncPreFlight === 'function') {
      await trackRepo.markEntitiesEnteredSyncPreFlight(
        list.map((t) => t && t.id).filter(Boolean),
        cardCustomFolders.map((cf) => cf && cf.id).filter(Boolean)
      );
    }

    const bundledCardSig = getCardInstanceSig(st.currentChar);
    await settingsRepo.setArbitrarySetting(`unpacked_${st.currentChar.key}_${newPackId}`, {
      unpacked: true,
      authorBundled: true,
      cardSig: bundledCardSig,
      at: Date.now()
    });
    await settingsRepo.setArbitrarySetting(`card_url_consent_${st.currentChar.key}_${newPackId}`, 'approved');
    await settingsRepo.setArbitrarySetting(`card_anomaly_ack_${st.currentChar.key}_${newPackId}`, 'ack');

    if (typeof opts.onBuiltPackObj === 'function') {
      opts.onBuiltPackObj(packObj);
    }

    const savedOk = await writeExtensionPackOnChar(packObj);
    if (typeof opts.onServerPersisted === 'function') {
      opts.onServerPersisted(savedOk);
    }
    if (savedOk || opts.forDirectCardExport) {
      const memCachePack = savedOk ? packObj : buildClientExportOnlySummary(packObj);
      store.setState({
        pendingCardPackConsent: null,
        bundledInfoCache: memCachePack || findEmbeddedPackFromCardSources(),
        activeSubModal: null
      }, 'pack:bundled_ok');
      if (!opts.quietSuccess && notify) {
        const sizeSuffix = totalBytes > 0 ? `，内嵌音频约 ${formatBytes(totalBytes)}` : '';
        const localDetail =
          localCount > 0
            ? localEmbeddedCount > 0 && localMetaOnlyCount > 0
              ? `本地内嵌 ${localEmbeddedCount} + 本地仅配置 ${localMetaOnlyCount}`
              : localEmbeddedCount > 0
              ? `本地内嵌 ${localEmbeddedCount}`
              : `本地仅配置 ${localMetaOnlyCount}`
            : '本地 0';
        notify(`已将 ${packedTracks.length} 首角色音乐（${localDetail} / 外链 ${urlCount}${sizeSuffix}）写入当前角色卡！`, 'success');
      }
      return true;
    }

    if (notify) notify('未能写入角色卡扩展数据，请确认酒馆后端接口正常', 'error');
    return false;
  }

  async function clearBundledCardData() {
    try {
      const st = store.getState();
      const isGroupContext = Boolean(st.currentChar && String(st.currentChar.key || '').startsWith('group::'));
      if (!st.currentChar || !st.currentChar.isCharacter || isGroupContext || !resolveActiveSTCharacterEntry()) {
        if (notify) {
          notify(
            isGroupContext
              ? '群聊模式无法卸载单张角色卡的内嵌配乐，请先进入具体单人角色聊天界面'
              : '请先进入一张具体的单人角色卡聊天界面，再卸载内嵌配乐',
            'warning'
          );
        }
        return false;
      }
      const prevBundled = getBundledInfo();
      const hadExt = Boolean(prevBundled);
      const isClientExportOnlyState = Boolean(
        prevBundled && prevBundled._clientExportOnly && !findEmbeddedPackFromCardSources()
      );
      const clearedOk = await writeExtensionPackOnChar(null);
      if (!clearedOk && !isClientExportOnlyState) {
        if (notify) notify('卸载内嵌数据失败：未能写入当前角色卡扩展数据，请确认酒馆后端接口正常', 'error');
        return false;
      }
      if (settingsRepo && typeof settingsRepo.purgeCardPackSettingsForCharKeys === 'function' && st.currentChar && st.currentChar.key) {
        await settingsRepo.purgeCardPackSettingsForCharKeys([st.currentChar.key]);
      }
      const activeEntryAfterClear = resolveActiveSTCharacterEntry();
      const clearedAvatar = activeEntryAfterClear && activeEntryAfterClear.ch && activeEntryAfterClear.ch.avatar
        ? String(activeEntryAfterClear.ch.avatar).trim()
        : '';
      if (clearedAvatar) {
        probedCardDiskBytesMap.delete(clearedAvatar);
        scannedCardSummaryCache.delete(clearedAvatar);
      }
      const prevBundledCards = Array.isArray(store.getState().bundledCardsList) ? store.getState().bundledCardsList : [];
      store.setState({
        bundledInfoCache: null,
        pendingCardPackConsent: null,
        bundledCardsList: clearedAvatar
          ? prevBundledCards.filter((it) => it && it.avatar !== clearedAvatar)
          : prevBundledCards
      }, 'pack:cleared_bundle');
      if (notify) {
        notify(
          hadExt
            ? '已彻底卸载当前角色卡的随卡内嵌配乐数据（你的本地曲库完好保留，现在导出的即是纯净轻量角色卡！）'
            : '当前角色卡未检测到内嵌配乐数据',
          'success'
        );
      }
      return true;
    } catch (err) {
      if (notify) notify(`卸载内嵌数据失败：${err.message}`, 'error');
      return false;
    }
  }

  async function bundleAndExportCharacterCard(formatChoice = 'png', skipBundleIfEmpty = false, cardExportOpts = {}) {
    const fmt = String(formatChoice || 'png').toLowerCase() === 'json' ? 'json' : 'png';
    const fmtUpper = fmt.toUpperCase();
    const resolved = resolveActiveSTCharacterEntry();
    const st = store.getState();
    const liveChar = getCurrentCharacterInfo ? getCurrentCharacterInfo() : st.currentChar;
    if ((!st.currentChar || !st.currentChar.isCharacter) && (!liveChar || !liveChar.isCharacter)) {
      if (notify) notify('请先进入一张单人角色卡的聊天界面（群聊不支持导出单张角色卡）', 'warning');
      return false;
    }
    if (!resolved) {
      if (notify) notify('请先进入一张单人角色卡的聊天界面（群聊不支持导出单张角色卡）', 'warning');
      return false;
    }
    const { ctx, ch } = resolved;
    const avatar = ch.avatar;
    if (!avatar) {
      if (notify) notify('未获取到当前角色卡的头像文件名', 'error');
      return false;
    }

    const rawPreTracks = await trackRepo.getTracksByChar(st.currentChar.key, st.currentChar.name);
    const skipFailedTracks = Boolean(cardExportOpts.skipFailedTracks);
    const allowCustomPublicUrls = Boolean(cardExportOpts.allowCustomPublicUrls);
    let preTracks = rawPreTracks;

    if (rawPreTracks.length > 0) {
      const preflight = await runAuthorCardPackPreflight(rawPreTracks);
      const hasUnresolvedExportBlocks = allowCustomPublicUrls
        ? preflight.hardBlockedCount > 0 && !skipFailedTracks
        : !preflight.allPassed && !skipFailedTracks;
      if (hasUnresolvedExportBlocks) {
        store.setState({
          activeSubModal: {
            type: 'pack_check',
            kind: 'card_bundle_and_export',
            formatChoice: fmt,
            skipBundleIfEmpty: Boolean(skipBundleIfEmpty),
            totalInputCount: preflight.totalInputCount,
            validCount: preflight.validCount,
            customPublicCount: preflight.customPublicCount,
            hardBlockedCount: preflight.hardBlockedCount,
            failedItems: preflight.failedItems,
            autoUpgradedItems: preflight.autoUpgradedItems
          },
          packModalUrlHelpOpen: false,
          exportingCard: false,
          modalOpen: true
        }, 'pack:export_preflight_failed');
        return false;
      }
      if (allowCustomPublicUrls) {
        const allowedSet = new Set([].concat(preflight.validTracks, preflight.customPublicTracks));
        preTracks = rawPreTracks.filter((item) => allowedSet.has(item));
      } else {
        preTracks = skipFailedTracks ? preflight.validTracks : rawPreTracks;
      }
      if (preTracks.length === 0 && (skipFailedTracks || allowCustomPublicUrls)) {
        if (notify) notify('没有剩余可打包的合规歌曲，请先修改存在风险或无效的歌曲外链', 'warning');
        return false;
      }
      if (preTracks.length > 0 && cardExportOpts.embedLocalFiles === undefined) {
        const localCheck = await inspectLocalTracksForExportPrompt(preTracks);
        if (localCheck.hasLocal) {
          const estimatedExportBytes = await estimateExportOutputBytes({
            kind: 'card_bundle_and_export',
            formatChoice: fmt,
            trackList: preTracks,
            localCheck
          });
          store.setState({
            activeSubModal: {
              type: 'local_embed',
              kind: 'card_bundle_and_export',
              formatChoice: fmt,
              skipBundleIfEmpty: Boolean(skipBundleIfEmpty),
              skipFailedTracks,
              allowCustomPublicUrls,
              scopeTitle: `角色音乐：${st.currentChar.name}`,
              items: localCheck.items,
              totalBytes: localCheck.totalBytes,
              estimatedExportBytes,
              unreadableCount: localCheck.unreadableCount
            },
            modalOpen: true
          }, 'pack:export_prompt_local_embed');
          return false;
        }
      }
    }

    const embedLocal = Boolean(cardExportOpts.embedLocalFiles);
    store.setState({ activeSubModal: null, exportingCard: true }, 'pack:export_card_start');

    try {
      let builtPackForExport = null;
      let serverPersistedOk = true;
      if (preTracks.length > 0) {
        if (notify) notify(`正在打包角色音乐并生成角色卡 ${fmtUpper}，请稍候…`, 'info');
        const ok = await bundleIntoCharacterCard({
          quietStart: true,
          quietSuccess: true,
          forDirectCardExport: true,
          embedLocalFiles: embedLocal,
          skipFailedTracks,
          allowCustomPublicUrls,
          _preflightVerifiedList: preTracks,
          onBuiltPackObj: (p) => {
            builtPackForExport = p;
          },
          onServerPersisted: (persisted) => {
            serverPersistedOk = Boolean(persisted);
          }
        });
        if (!ok) {
          store.setState({ exportingCard: false }, 'pack:export_card_aborted');
          return false;
        }
        await new Promise((r) => setTimeout(r, 120));
      } else if (!skipBundleIfEmpty && notify) {
        notify(`当前角色音乐曲库为空，正在直接导出当前角色卡 ${fmtUpper}…`, 'info');
      }

      if (!fetchFn) throw new Error('当前环境不支持 fetch 导出');
      const headers =
        typeof ctx.getRequestHeaders === 'function'
          ? Object.assign({}, ctx.getRequestHeaders(), { 'Content-Type': 'application/json' })
          : { 'Content-Type': 'application/json' };

      const resp = await fetchFn('/api/characters/export', {
        method: 'POST',
        headers,
        body: JSON.stringify({ format: fmt, avatar_url: avatar })
      });
      if (!resp || !resp.ok) {
        throw new Error(`酒馆导出接口返回 HTTP ${resp ? resp.status : '错误'}`);
      }
      const rawOutBlob = await resp.blob();
      if (!rawOutBlob || rawOutBlob.size === 0) {
        throw new Error(`导出的 ${fmtUpper} 数据为空`);
      }

      let finalBlob = rawOutBlob;
      const activePackForExport = builtPackForExport || (preTracks.length > 0 ? getBundledInfo() : null);
      if (
        preTracks.length > 0 &&
        activePackForExport &&
        Array.isArray(activePackForExport.tracks) &&
        activePackForExport.tracks.length > 0
      ) {
        finalBlob =
          fmt === 'json'
            ? await ensureEmbeddedPackInJsonCardBlob(rawOutBlob, activePackForExport, ch)
            : await ensureEmbeddedPackInPngCardBlob(rawOutBlob, activePackForExport, ch);
      }

      const safeName = String(ch.name || avatar.replace(/\.png$/i, '') || '角色卡').replace(/[\\/:*?"<>|]/g, '_');
      const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
      if (doc && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const dlUrl = URL.createObjectURL(finalBlob);
        const a = doc.createElement('a');
        a.href = dlUrl;
        a.download = `${safeName}${preTracks.length > 0 ? `_带配乐角色卡.${fmt}` : `.${fmt}`}`;
        (doc.body || doc.documentElement).appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => {
          try { URL.revokeObjectURL(dlUrl); } catch (_) {}
        }, 5000);
      }

      if (avatar) {
        scannedCardSummaryCache.delete(String(avatar).trim());
      }
      if (fmt === 'png' && avatar && finalBlob && finalBlob.size > 0) {
        probedCardDiskBytesMap.set(String(avatar).trim(), { bytes: finalBlob.size, at: Date.now() });
      }
      const finalMemPackCache =
        preTracks.length > 0 && !serverPersistedOk
          ? buildClientExportOnlySummary(activePackForExport)
          : (activePackForExport || findEmbeddedPackFromCardSources());
      store.setState({
        exportingCard: false,
        bundledInfoCache: finalMemPackCache
      }, 'pack:export_card_done');
      if (store.getState().bundledCardsPanelOpen) {
        scanAllBundledCharacterCards({ forceRefresh: false }).catch(() => {});
      }
      if (notify) {
        notify(
          serverPersistedOk || preTracks.length === 0
            ? `🎉 已成功导出角色卡 ${fmtUpper}（${formatBytes(finalBlob.size)}）！`
            : `🎉 已成功导出角色卡 ${fmtUpper}（${formatBytes(finalBlob.size)}，配乐已直接写入导出文件，酒馆本地原卡保持轻量未改动）！`,
          'success'
        );
      }
      return true;
    } catch (err) {
      store.setState({ exportingCard: false }, 'pack:export_card_err');
      if (notify) notify(`导出角色卡 ${fmtUpper} 失败：${err.message || err}`, 'error');
      return false;
    }
  }

  /**
   * 场景三：接收玩家打开角色卡时的串行加锁安全解包（非白名单外链离线静默剔除，0 网络请求，0 逐首弹窗，自定义分类严格锁定 char:: 前缀）
   */
  async function _checkAndUnpackEmbeddedLocked(targetCharInfo, unpackOpts = {}) {
    try {
      const charInfo = targetCharInfo || getCurrentCharacterInfo();
      const pack = unpackOpts.explicitPack || findEmbeddedPackFromCardSources(charInfo);
      if (!pack || !Array.isArray(pack.tracks) || pack.tracks.length === 0) {
        return { unpacked: false, consentState: null };
      }

      if (!charInfo || !charInfo.isCharacter) return { unpacked: false, consentState: null };
      const bindKey = sanitizeScopeKey(charInfo.key, '__GLOBAL__');
      if (bindKey === '__GLOBAL__') return { unpacked: false, consentState: null };
      const bindName = String(charInfo.name || '随卡导入角色').slice(0, 120);
      const safePackId = String(pack.packId || 'v1').slice(0, 80);
      const unpackStampKey = `unpacked_${bindKey}_${safePackId}`;
      const consentKey = `card_url_consent_${bindKey}_${safePackId}`;
      const anomalyAckKey = `card_anomaly_ack_${bindKey}_${safePackId}`;
      const explicitAction = unpackOpts.action;
      const curCardSig = getCardInstanceSig(charInfo);

      const info = inspectEmbeddedCardPack(pack);
      if (!info.validStructure) {
        if (notify) notify('角色卡音乐包超过安全限制（单曲≤40MB、总体积≤100MB、曲目≤300首），已拒绝载入', 'warning');
        return { unpacked: false, consentState: null };
      }
      if (info.localCount === 0 && info.trustedUrlCount === 0 && info.blockedUrlCount === 0 && !info.blockedB64Count) {
        return { unpacked: false, consentState: null };
      }

      const riskyList = Array.isArray(info.riskyUrlItems) ? info.riskyUrlItems : [];
      const hardBlockedList = Array.isArray(info.hardBlockedItems) ? info.hardBlockedItems : [];
      const hasCompliant = info.trustedUrlCount > 0 || info.localCount > 0;
      const hasRisky = riskyList.length > 0;
      const hasHardBlocked = hardBlockedList.length > 0;
      const hasAnyAnomaly = hasRisky || hasHardBlocked;

      if (explicitAction === 'approve') {
        await settingsRepo.setArbitrarySetting(consentKey, 'approved');
        if (!hasAnyAnomaly) {
          await settingsRepo.setArbitrarySetting(anomalyAckKey, 'ack');
        }
        await settingsRepo.setArbitrarySetting(unpackStampKey, false);
      } else if (explicitAction === 'approve_with_risky') {
        await settingsRepo.setArbitrarySetting(consentKey, 'approved_with_risky');
        await settingsRepo.setArbitrarySetting(anomalyAckKey, 'approved_with_risky');
        await settingsRepo.setArbitrarySetting(unpackStampKey, false);
      } else if (explicitAction === 'local_only') {
        await settingsRepo.setArbitrarySetting(consentKey, 'local_only');
        await settingsRepo.setArbitrarySetting(anomalyAckKey, 'ack');
        await settingsRepo.setArbitrarySetting(unpackStampKey, false);
      } else if (explicitAction === 'dismiss_anomaly') {
        await settingsRepo.setArbitrarySetting(anomalyAckKey, 'dismissed');
        await settingsRepo.setArbitrarySetting(unpackStampKey, { unpacked: true, cardSig: curCardSig, at: Date.now() });
        return { unpacked: false, consentState: null };
      } else if (explicitAction === 'reject') {
        await settingsRepo.setArbitrarySetting(consentKey, 'rejected');
        await settingsRepo.setArbitrarySetting(anomalyAckKey, 'ack');
        return {
          unpacked: false,
          consentState:
            hasCompliant || hasRisky
              ? Object.assign({ status: 'rejected', charKey: bindKey, charName: bindName, packId: safePackId }, info)
              : null
        };
      }

      let savedConsent = await settingsRepo.getArbitrarySetting(consentKey, null);
      const rawUnpackStamp = await settingsRepo.getArbitrarySetting(unpackStampKey, false);
      let anomalyAck = await settingsRepo.getArbitrarySetting(anomalyAckKey, null);
      let alreadyUnpacked = Boolean(
        rawUnpackStamp === true || (rawUnpackStamp && typeof rawUnpackStamp === 'object' && rawUnpackStamp.unpacked)
      );

      // 若角色卡曾被删除并重新导入（create_date / date_added 实例签名已变化），自动清除旧印记重新解包！
      if (
        !explicitAction &&
        rawUnpackStamp &&
        typeof rawUnpackStamp === 'object' &&
        rawUnpackStamp.cardSig &&
        curCardSig &&
        rawUnpackStamp.cardSig !== curCardSig
      ) {
        alreadyUnpacked = false;
        savedConsent = null;
        anomalyAck = null;
        await settingsRepo.deleteArbitrarySetting(unpackStampKey);
        await settingsRepo.deleteArbitrarySetting(consentKey);
        await settingsRepo.deleteArbitrarySetting(anomalyAckKey);
      }

      let requireManualUrlConfirm = Boolean(unpackOpts.requireManualUrlConfirm);
      if (unpackOpts.requireManualUrlConfirm === undefined) {
        requireManualUrlConfirm = Boolean(store.getState().settings.requireFirstCardUrlConfirm);
      }

      if (alreadyUnpacked) {
        if (!requireManualUrlConfirm && hasAnyAnomaly && !anomalyAck) {
          const prevImported = await trackRepo.getTracksByChar(bindKey, '');
          return {
            unpacked: false,
            consentState: Object.assign(
              {
                status: hasRisky ? 'risky_confirm' : 'blocked_notice',
                importedCompliantCount: prevImported.length,
                charKey: bindKey,
                charName: bindName,
                packId: safePackId
              },
              info
            )
          };
        }
        return { unpacked: false, consentState: null };
      }

      // 整张卡仅包含第二档无法导入的高危/非音频网页链接（无论是否开启初次提示，均温和告知歌名与原因，不提供继续导入按钮）
      if (!hasCompliant && !hasRisky && hasHardBlocked) {
        await settingsRepo.setArbitrarySetting(unpackStampKey, { unpacked: true, cardSig: curCardSig, at: Date.now() });
        if (anomalyAck || savedConsent === 'rejected') {
          return { unpacked: false, consentState: null };
        }
        return {
          unpacked: false,
          consentState: Object.assign(
            {
              status: 'blocked_notice',
              importedCompliantCount: 0,
              charKey: bindKey,
              charName: bindName,
              packId: safePackId
            },
            info
          )
        };
      }

      // 模式一：用户在设置中主动开启了「初次进入新角色卡时需手动确认」 -> 每次新卡均先弹确认框
      if (
        requireManualUrlConfirm &&
        savedConsent !== 'approved' &&
        savedConsent !== 'approved_with_risky' &&
        savedConsent !== 'local_only'
      ) {
        return {
          unpacked: false,
          consentState: Object.assign(
            {
              status: savedConsent === 'rejected' ? 'rejected' : 'pending',
              charKey: bindKey,
              charName: bindName,
              packId: safePackId
            },
            info
          )
        };
      }

      // 模式二：未开启初次提示（或已点击初次载入），但整张卡没有合规白名单曲目、仅有第一档非白名单公网外链 -> 弹窗列出歌名请玩家知情决定是否继续导入
      if ((!requireManualUrlConfirm || savedConsent === 'approved') && !hasCompliant && hasRisky && savedConsent !== 'approved_with_risky') {
        if (anomalyAck) {
          await settingsRepo.setArbitrarySetting(unpackStampKey, { unpacked: true, cardSig: curCardSig, at: Date.now() });
          return { unpacked: false, consentState: null };
        }
        return {
          unpacked: false,
          consentState: Object.assign(
            {
              status: 'risky_confirm',
              importedCompliantCount: 0,
              charKey: bindKey,
              charName: bindName,
              packId: safePackId
            },
            info
          )
        };
      }

      const allowUserApprovedRiskyPublicUrls = savedConsent === 'approved_with_risky';
      const allowTrustedExternalUrls =
        allowUserApprovedRiskyPublicUrls ||
        savedConsent === 'approved' ||
        (!requireManualUrlConfirm && savedConsent !== 'local_only');

      const folderIdRemap = Object.create(null);
      const curCustom = await folderRepo.getCustomFoldersRaw();
      let folderAdded = false;

      if (Array.isArray(pack.customFolders) && pack.customFolders.length > 0) {
        pack.customFolders.forEach((cf) => {
          if (!cf || !cf.id) return;
          const origId = String(cf.id).trim();
          const scopedId = sanitizeScopedFolderId(origId, bindKey, '');
          if (!scopedId) return;
          folderIdRemap[origId] = scopedId;
          if (!curCustom.some((x) => x && x.id === scopedId)) {
            curCustom.push({
              id: scopedId,
              label: String(cf.label || origId.replace(/^.*::/, '') || '专属分类').trim().slice(0, 48),
              scopeKey: bindKey,
              builtin: false,
              color: safeCssColor(cf.color, '#a78bfa'),
              keywords: String(cf.keywords || '').slice(0, 800)
            });
            folderAdded = true;
          }
        });
      }

      pack.tracks.forEach((item, idx) => {
        if (!item || !item.mood) return;
        const origMood = String(item.mood).trim();
        if (!origMood || isUnsafeObjKey(origMood)) return;
        if (LEGACY_BUILTIN_REMAP[origMood] && !(pack.builtinOverrides && pack.builtinOverrides[origMood])) {
          folderIdRemap[origMood] = LEGACY_BUILTIN_REMAP[origMood];
          return;
        }
        if (BUILTIN_FOLDERS.some((bf) => bf.id === origMood)) {
          folderIdRemap[origMood] = origMood;
          return;
        }
        if (!folderIdRemap[origMood]) {
          const autoScopedId = sanitizeScopedFolderId(origMood, bindKey, 'cf_auto_');
          if (!autoScopedId) return;
          folderIdRemap[origMood] = autoScopedId;
          if (!curCustom.some((x) => x && x.id === autoScopedId)) {
            curCustom.push({
              id: autoScopedId,
              label: origMood.replace(/^.*::/, '').slice(0, 48),
              color: FOLDER_COLOR_SWATCHES[idx % FOLDER_COLOR_SWATCHES.length],
              scopeKey: bindKey,
              builtin: false,
              keywords: String(item.keywords || '').slice(0, 800)
            });
            folderAdded = true;
          }
        }
      });
      if (folderAdded) await folderRepo.saveCustomFoldersRaw(curCustom, { creationSource: 'PACK_OR_CARD_IMPORT' });

      const resolveSafePackFolderId = (rawFid) => {
        const s = String(rawFid || '').trim();
        if (!s) return 'default';
        if (folderIdRemap[s]) return folderIdRemap[s];
        if (BUILTIN_FOLDERS.some((bf) => bf.id === s)) return s;
        if (LEGACY_BUILTIN_REMAP[s]) return LEGACY_BUILTIN_REMAP[s];
        return sanitizeScopedFolderId(s, bindKey, 'cf_auto_') || 'default';
      };

      const boundSet = new Set();
      if (Array.isArray(pack.boundFolderIds) && pack.boundFolderIds.length > 0) {
        pack.boundFolderIds.forEach((fid) => boundSet.add(resolveSafePackFolderId(fid)));
      } else {
        if (Array.isArray(pack.customFolders)) {
          pack.customFolders.forEach((cf) => {
            if (cf && cf.id) boundSet.add(resolveSafePackFolderId(cf.id));
          });
        }
        pack.tracks.forEach((item) => {
          if (!item || (item.layer && item.layer !== 'bgm')) return;
          boundSet.add(resolveSafePackFolderId(item.mood));
        });
      }
      if (boundSet.size > 0) {
        const charBoundAll = await folderRepo.getCharBoundFoldersAll();
        charBoundAll[bindKey] = Array.from(boundSet);
        await folderRepo.saveCharBoundFoldersAll(charBoundAll);
      }

      if (Array.isArray(pack.deletedBuiltinIds) && pack.deletedBuiltinIds.length > 0) {
        const validBuiltinIds = pack.deletedBuiltinIds.filter((id) => BUILTIN_FOLDERS.some((bf) => bf.id === id));
        if (validBuiltinIds.length > 0) {
          const delAll = await folderRepo.getDeletedBuiltinsAll();
          delAll[bindKey] = Array.from(new Set([].concat(delAll[bindKey] || [], validBuiltinIds)));
          await folderRepo.saveDeletedBuiltinsAll(delAll);
        }
      }

      if (pack.builtinOverrides && typeof pack.builtinOverrides === 'object') {
        const cleanOv = sanitizeBuiltinOverridesMap(pack.builtinOverrides);
        if (Object.keys(cleanOv).length > 0) {
          const scopedOvAll = await folderRepo.getScopedBuiltinOverridesAll();
          scopedOvAll[bindKey] = Object.assign({}, scopedOvAll[bindKey] || {}, cleanOv);
          await folderRepo.saveScopedBuiltinOverridesAll(scopedOvAll);
        }
      }

      const existingTracks = await trackRepo.getTracksByChar(bindKey, '');
      const existingUrlSet = new Set();
      const existingByTitle = new Map();
      existingTracks.forEach((et) => {
        if (!et || !et.id) return;
        const eu = normalizeAudioUrl(et.url || et.originalUrl || '');
        if (eu) existingUrlSet.add(eu);
        const etitle = String(et.title || '').trim().toLowerCase();
        if (etitle && !existingByTitle.has(etitle)) existingByTitle.set(etitle, et);
      });

      const allFolders = await folderRepo.loadAllFolders(bindKey);
      let importedCount = 0;
      let repairedCount = 0;
      let skippedBlockedInLoop = 0;

      for (let i = 0; i < pack.tracks.length; i++) {
        const item = pack.tracks[i];
        if (!item || (item.layer && item.layer !== 'bgm')) continue;
        const isUrlItem = Boolean((item.sourceType === 'url' || !item.b64) && item.url);
        let candUrl = '';
        let isPlayerApprovedRiskyUrl = false;
        const isLocalMetaOnlyItem = Boolean(
          !isUrlItem && !item.b64 && (item.sourceType === 'local_file' || item.originType === 'local')
        );

        if (isUrlItem) {
          if (!allowTrustedExternalUrls && !allowUserApprovedRiskyPublicUrls) continue;
          const cardCls = classifyCardShareAudioUrl(item.url);
          if (cardCls.tier === 'trusted_platform' && cardCls.allowedNow) {
            candUrl = cardCls.normalizedUrl;
          } else if (allowUserApprovedRiskyPublicUrls) {
            const normRisky = cardCls.normalizedUrl || normalizeAudioUrl(item.url);
            if (normRisky && isValidAudioUrl(normRisky, false)) {
              candUrl = normRisky;
              isPlayerApprovedRiskyUrl = true;
            } else {
              skippedBlockedInLoop++;
              continue;
            }
          } else {
            skippedBlockedInLoop++;
            continue;
          }
        } else if (!item.b64 && !isLocalMetaOnlyItem) {
          continue;
        }

        const candTitle = String(item.title || '').trim().toLowerCase();
        if (candUrl && existingUrlSet.has(candUrl)) continue;

        if (candTitle && existingByTitle.has(candTitle)) {
          const prevTrack = existingByTitle.get(candTitle);
          const prevUrl = normalizeAudioUrl(prevTrack.url || prevTrack.originalUrl || '');
          if (
            prevTrack &&
            prevTrack.id &&
            !prevUrl &&
            !prevTrack.serverPath &&
            candUrl &&
            isTrustedPublicCardAudioUrl(candUrl) &&
            prevTrack.originType !== 'local'
          ) {
            await trackRepo.updateTrackMeta(prevTrack.id, (rec) => {
              rec.originType = 'url';
              rec.originalUrl = candUrl;
              rec.url = candUrl;
              rec.sourceType = 'url';
              rec.fromEmbeddedCard = true;
            });
            repairedCount++;
            continue;
          }
          if (!candUrl && !item.b64 && !isLocalMetaOnlyItem) continue;
          if (existingTracks.some((et) => String(et.title || '').trim().toLowerCase() === candTitle && !candUrl)) {
            continue;
          }
        }
        if (candUrl) existingUrlSet.add(candUrl);

        const trackId = `trk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${i}`;
        const resolvedMoodId = resolveSafePackFolderId(item.mood);
        const folderObj = allFolders.find((f) => f.id === resolvedMoodId) || BUILTIN_FOLDERS[0];

        const baseMeta = {
          id: trackId,
          layer: 'bgm',
          charKey: bindKey,
          charName: bindName,
          title: String(item.title || `曲目 ${i + 1}`).slice(0, 160),
          mood: resolvedMoodId,
          keywords: String(item.keywords !== undefined ? item.keywords : folderObj.keywords || '').slice(0, 800),
          sceneRule: String(item.sceneRule || '').slice(0, 400),
          gainPct: item.gainPct !== undefined ? Number(item.gainPct) || 100 : 100,
          startSec: item.startSec !== undefined ? Number(item.startSec) || 0 : 0,
          isDefault: Boolean(item.isDefault),
          mime: safeImportedMime(item.mime),
          fromEmbeddedCard: !isPlayerApprovedRiskyUrl,
          order: i
        };
        if (candTitle && !existingByTitle.has(candTitle)) existingByTitle.set(candTitle, baseMeta);

        if (item.cover && typeof item.cover === 'string') {
          baseMeta.cover = String(item.cover).slice(0, 2048);
        }
        if (isUrlItem && candUrl) {
          baseMeta.originType = 'url';
          baseMeta.originalUrl = candUrl;
          baseMeta.sourceType = 'url';
          baseMeta.url = candUrl;
          baseMeta.size = 0;
          await trackRepo.saveTrackMeta(baseMeta, { creationSource: 'PACK_OR_CARD_IMPORT' });
          importedCount++;
        } else if (item.b64) {
          const cleanB64 = stripDataUrlBase64Prefix(item.b64);
          if (!looksLikeValidBase64AudioPayload(cleanB64)) {
            skippedBlockedInLoop++;
            continue;
          }
          const approxBytes = Math.floor((cleanB64.replace(/=+$/, '').length * 3) / 4);
          baseMeta.originType = 'local';
          baseMeta.sourceType = 'embedded_card';
          baseMeta.url = '';
          baseMeta.originalUrl = '';
          const upRes = await diskStore.uploadPackAudio(
            trackId,
            cleanB64,
            baseMeta.mime,
            item.localFileName || baseMeta.title
          );
          if (upRes.ok) {
            baseMeta.serverFileName = upRes.serverFileName;
            baseMeta.serverPath = upRes.serverPath;
            baseMeta.size = approxBytes;
            await trackRepo.saveTrackMeta(baseMeta, { creationSource: 'PACK_OR_CARD_IMPORT' });
          } else {
            const blob = await base64ToBlob(cleanB64, baseMeta.mime);
            baseMeta.serverFileName = '';
            baseMeta.serverPath = '';
            baseMeta.size = blob.size;
            await trackRepo.saveTrackMeta(baseMeta, {
              creationSource: 'PACK_OR_CARD_IMPORT',
              putBlob: { key: trackId, blob, mime: baseMeta.mime }
            });
          }
          importedCount++;
          await new Promise((r) => setTimeout(r, 0));
        } else if (isLocalMetaOnlyItem) {
          baseMeta.fromEmbeddedCard = false;
          baseMeta.originType = 'local';
          baseMeta.sourceType = 'local_file';
          baseMeta.localFileName = String(item.localFileName || `${baseMeta.title}.mp3`).slice(0, 180);
          baseMeta.localRelPath = String(item.localRelPath || '').slice(0, 260);
          baseMeta.hasFileHandle = false;
          baseMeta.serverFileName = '';
          baseMeta.serverPath = '';
          baseMeta.url = '';
          baseMeta.originalUrl = '';
          baseMeta.size = Number(item.size) || 0;
          await trackRepo.saveTrackMeta(baseMeta, { creationSource: 'PACK_OR_CARD_IMPORT' });
          diskStore.setLocalTrackMissing(trackId, true);
          importedCount++;
        }
      }

      await folderRepo.dedupeIdenticalFolders(bindKey);
      await settingsRepo.setArbitrarySetting(unpackStampKey, { unpacked: true, cardSig: curCardSig, at: Date.now() });

      const totalStaticBlocked = Number(info.blockedUrlCount || 0) + Number(info.blockedB64Count || 0);
      if ((!requireManualUrlConfirm || savedConsent === 'approved') && hasAnyAnomaly && !anomalyAck && savedConsent !== 'approved_with_risky') {
        if (importedCount > 0 && notify) {
          notify(`已自动载入 ${importedCount} 首合规随卡配乐（另有异常链接请查看提示）`, 'info');
        }
        return {
          unpacked: importedCount > 0 || repairedCount > 0,
          consentState: Object.assign(
            {
              status: hasRisky ? 'risky_confirm' : 'blocked_notice',
              importedCompliantCount: importedCount,
              charKey: bindKey,
              charName: bindName,
              packId: safePackId
            },
            info
          )
        };
      }

      if (importedCount > 0 || repairedCount > 0 || skippedBlockedInLoop > 0 || totalStaticBlocked > 0) {
        if (importedCount > 0 && notify) {
          notify(`已载入 ${importedCount} 首随卡专属配乐（${bindName}）`, 'success');
        }
        return { unpacked: importedCount > 0 || repairedCount > 0, consentState: null };
      }
    } catch (err) {
      console.warn('[苹果喵音乐盒] 随卡音乐解包检查失败:', err);
    }
    return { unpacked: false, consentState: null };
  }

  async function checkAndUnpackEmbedded(targetCharInfo, unpackOpts = {}) {
    const prevChain = unpackChain;
    let releaseChain;
    unpackChain = new Promise((resolve) => {
      releaseChain = resolve;
    });
    await prevChain.catch(() => {});
    try {
      return await _checkAndUnpackEmbeddedLocked(targetCharInfo, unpackOpts);
    } finally {
      releaseChain();
    }
  }

  /**
   * 【v1.2.5 曲库/缓存删歌联动角色卡自动瘦身】
   * 当用户在「曲库」或「缓存」中彻底删除某张角色卡的歌曲时（不含仅清 URL 浏览器缓存）：
   * 若该角色卡的 `data.extensions.__st_bgm_embedded_pack__` 内嵌有对应歌曲（如导入了别人的 15MB 大卡或自己曾打包过），
   * 自动同步将其从卡内扩展字段中剔除（若卡内配乐已全部删空则直接置空卸载），无需手动再点瘦身还原即可让角色卡自动变回轻量体积。
   */
  async function syncRemoveDeletedTracksFromCard(deletedTracks) {
    if (!Array.isArray(deletedTracks) || deletedTracks.length === 0) return false;
    const byChar = new Map();
    for (let i = 0; i < deletedTracks.length; i++) {
      const dt = deletedTracks[i];
      if (!dt || !dt.charKey || dt.charKey === '__GLOBAL__' || String(dt.charKey).startsWith('group::')) {
        continue;
      }
      if (!byChar.has(dt.charKey)) byChar.set(dt.charKey, []);
      byChar.get(dt.charKey).push(dt);
    }
    if (byChar.size === 0) return false;

    let anyUpdated = false;
    for (const [charKey, delGroup] of byChar.entries()) {
      const avatar = charKey.startsWith('char::') ? charKey.slice(6) : '';
      const targetChar = { key: charKey, avatar, isCharacter: true };
      const resolvedEntry = resolveCharacterEntryForTarget(targetChar);
      if (!resolvedEntry || !resolvedEntry.ch) continue;

      const existingPack = findEmbeddedPackFromCardSources(targetChar);
      if (!existingPack || !Array.isArray(existingPack.tracks) || existingPack.tracks.length === 0) {
        continue;
      }

      const remainingTracks = await trackRepo.getTracksByChar(charKey, '');
      const curSt = store.getState();
      const isActiveChar = Boolean(curSt.currentChar && curSt.currentChar.key === charKey);

      if (remainingTracks.length === 0) {
        const cleared = await writeExtensionPackOnChar(null, targetChar);
        if (cleared) {
          anyUpdated = true;
          if (settingsRepo && typeof settingsRepo.purgeCardPackSettingsForCharKeys === 'function') {
            await settingsRepo.purgeCardPackSettingsForCharKeys([charKey]);
          }
          if (isActiveChar) {
            store.setState({ bundledInfoCache: null, pendingCardPackConsent: null }, 'pack:auto_slimmed_empty');
          }
        }
        continue;
      }

      const remainingUrlSet = new Set();
      const remainingLocalTitleSet = new Set();
      const remainingLocalFileSet = new Set();
      let hasAnyRemainingUrl = false;
      let hasAnyRemainingLocal = false;

      for (let r = 0; r < remainingTracks.length; r++) {
        const rt = remainingTracks[r];
        if (!rt) continue;
        if (isUrlOriginTrack(rt)) {
          hasAnyRemainingUrl = true;
          const ru = normalizeAudioUrl(rt.url || rt.originalUrl || '');
          if (ru) remainingUrlSet.add(ru);
        } else {
          hasAnyRemainingLocal = true;
          const rTit = String(rt.title || '').trim().toLowerCase();
          const rFn = String(rt.localFileName || '').trim().toLowerCase();
          if (rTit) remainingLocalTitleSet.add(rTit);
          if (rFn) remainingLocalFileSet.add(rFn);
        }
      }

      const deletedUrlSet = new Set();
      const deletedLocalTitleSet = new Set();
      const deletedLocalFileSet = new Set();
      let deletedGroupHasUrl = false;
      let deletedGroupHasLocal = false;

      for (let d = 0; d < delGroup.length; d++) {
        const dt = delGroup[d];
        if (!dt) continue;
        if (isUrlOriginTrack(dt)) {
          deletedGroupHasUrl = true;
          const du = normalizeAudioUrl(dt.url || dt.originalUrl || '');
          if (du) deletedUrlSet.add(du);
        } else {
          deletedGroupHasLocal = true;
          const dTit = String(dt.title || '').trim().toLowerCase();
          const dFn = String(dt.localFileName || '').trim().toLowerCase();
          if (dTit) deletedLocalTitleSet.add(dTit);
          if (dFn) deletedLocalFileSet.add(dFn);
        }
      }

      const nextPackedTracks = [];
      for (let p = 0; p < existingPack.tracks.length; p++) {
        const item = existingPack.tracks[p];
        if (!item) continue;
        const isUrlItem = Boolean((item.sourceType === 'url' || !item.b64) && item.url);
        let shouldRemove = false;

        if (isUrlItem) {
          const iu = normalizeAudioUrl(item.url);
          if (!hasAnyRemainingUrl && deletedGroupHasUrl) {
            shouldRemove = true;
          } else if (iu && deletedUrlSet.has(iu) && !remainingUrlSet.has(iu)) {
            shouldRemove = true;
          }
        } else {
          const iTit = String(item.title || '').trim().toLowerCase();
          const iFn = String(item.localFileName || '').trim().toLowerCase();
          if (!hasAnyRemainingLocal && deletedGroupHasLocal) {
            shouldRemove = true;
          } else if (iFn && deletedLocalFileSet.has(iFn) && !remainingLocalFileSet.has(iFn)) {
            shouldRemove = true;
          } else if (iTit && deletedLocalTitleSet.has(iTit) && !remainingLocalTitleSet.has(iTit)) {
            shouldRemove = true;
          }
        }

        if (!shouldRemove) {
          nextPackedTracks.push(item);
        }
      }

      if (nextPackedTracks.length === existingPack.tracks.length) {
        continue;
      }

      if (nextPackedTracks.length === 0) {
        const clearedAll = await writeExtensionPackOnChar(null, targetChar);
        if (clearedAll) {
          anyUpdated = true;
          if (settingsRepo && typeof settingsRepo.purgeCardPackSettingsForCharKeys === 'function') {
            await settingsRepo.purgeCardPackSettingsForCharKeys([charKey]);
          }
          if (isActiveChar) {
            store.setState({ bundledInfoCache: null, pendingCardPackConsent: null }, 'pack:auto_slimmed_empty');
          }
        }
      } else {
        let totalBytes = 0;
        let localEmbeddedCount = 0;
        let localMetaOnlyCount = 0;
        let urlCount = 0;
        for (let k = 0; k < nextPackedTracks.length; k++) {
          const it = nextPackedTracks[k];
          if (it.b64) {
            totalBytes += Math.floor((String(it.b64).replace(/=+$/, '').length * 3) / 4);
            localEmbeddedCount++;
          } else if ((it.sourceType === 'url' || !it.b64) && it.url) {
            urlCount++;
          } else {
            localMetaOnlyCount++;
          }
        }
        const slimmedPack = Object.assign({}, existingPack, {
          totalBytes,
          localCount: localEmbeddedCount + localMetaOnlyCount,
          localEmbeddedCount,
          localMetaOnlyCount,
          urlCount,
          tracks: nextPackedTracks
        });
        const updatedOk = await writeExtensionPackOnChar(slimmedPack, targetChar);
        if (updatedOk) {
          anyUpdated = true;
          if (isActiveChar) {
            store.setState({ bundledInfoCache: slimmedPack }, 'pack:auto_slimmed_partial');
          }
        }
      }
    }
    return anyUpdated;
  }

  function extractPackFromRawCharRecord(chObj) {
    if (!chObj || typeof chObj !== 'object') return null;
    if (chObj.data && chObj.data.extensions) {
      const hit = extractEmbeddedPackFromCharExtensions(chObj.data.extensions);
      if (hit) return hit;
    }
    if (chObj.extensions) {
      const hitRoot = extractEmbeddedPackFromCharExtensions(chObj.extensions);
      if (hitRoot) return hitRoot;
    }
    if (typeof chObj.json_data === 'string' && chObj.json_data.includes(EMBED_VAR_KEY)) {
      try {
        const parsed = JSON.parse(chObj.json_data);
        return (
          extractEmbeddedPackFromCharExtensions(parsed && parsed.data && parsed.data.extensions) ||
          extractEmbeddedPackFromCharExtensions(parsed && parsed.extensions)
        );
      } catch (_) {}
    }
    return null;
  }

  function buildBundledCardSummaryEntry(chObj, pack, diskBytes, activeAvatar) {
    if (!chObj || !pack || !Array.isArray(pack.tracks) || pack.tracks.length === 0) return null;
    const avatar = String(chObj.avatar || chObj.name || '').trim();
    if (!avatar) return null;
    const totalTracks = pack.tracks.length;
    const localEmbeddedCount =
      pack.localEmbeddedCount !== undefined
        ? Math.max(0, parseInt(pack.localEmbeddedCount, 10) || 0)
        : pack.tracks.filter((x) => x && x.b64).length;
    const localMetaOnlyCount =
      pack.localMetaOnlyCount !== undefined
        ? Math.max(0, parseInt(pack.localMetaOnlyCount, 10) || 0)
        : pack.tracks.filter((x) => x && !x.b64 && !x.url).length;
    const localCount = localEmbeddedCount + localMetaOnlyCount;
    const rawUrl =
      pack.urlCount !== undefined ? parseInt(pack.urlCount, 10) : Math.max(0, totalTracks - localCount);
    const urlCount = Number.isFinite(rawUrl) && rawUrl >= 0 ? rawUrl : Math.max(0, totalTracks - localCount);
    const rawAudioBytes = Math.max(0, Number(pack.totalBytes) || 0);
    const pngOverhead = estimateBundledPackPngOverheadBytes(pack);
    let cardBytes = 0;
    if (diskBytes > 0) {
      cardBytes = pngOverhead > 0 && diskBytes < pngOverhead * 0.85 ? diskBytes + pngOverhead : diskBytes;
    } else {
      const baseJsonBytes = measureCleanCharacterJsonBytes(chObj);
      cardBytes = Math.round(baseJsonBytes * (8 / 3)) + 320 * 1024 + pngOverhead;
    }
    return {
      charKey: `char::${avatar}`,
      avatar,
      name: String(chObj.name || avatar.replace(/\.png$/i, '') || '未命名角色卡'),
      isCurrentActive: Boolean(activeAvatar && avatar === activeAvatar),
      packId: String(pack.packId || ''),
      totalTracks,
      localEmbeddedCount,
      localMetaOnlyCount,
      localCount,
      urlCount,
      rawAudioBytes,
      cardBytes
    };
  }

  function sortBundledCardSummaries(items) {
    return items.slice().sort((a, b) => {
      if ((b.cardBytes || 0) !== (a.cardBytes || 0)) {
        return (b.cardBytes || 0) - (a.cardBytes || 0);
      }
      if (Boolean(a.isCurrentActive) !== Boolean(b.isCurrentActive)) {
        return a.isCurrentActive ? -1 : 1;
      }
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    });
  }

  async function scanAllBundledCharacterCards({ forceRefresh = false } = {}) {
    const scanSeq = ++activeBundledScanSeq;
    if (forceRefresh) {
      scannedCardSummaryCache.clear();
    }
    const ctx = getSTContext();
    const chars = ctx && Array.isArray(ctx.characters) ? ctx.characters : [];
    if (chars.length === 0) {
      store.setState({
        bundledCardsList: [],
        bundledCardsScanLoading: false,
        bundledCardsScanProgress: ''
      }, 'pack:scan_bundled_cards_empty');
      return [];
    }

    const activeResolved = resolveActiveSTCharacterEntry();
    const activeAvatar =
      activeResolved && activeResolved.ch && activeResolved.ch.avatar
        ? String(activeResolved.ch.avatar).trim()
        : '';

    const foundMap = new Map();
    const needDeepFetchChars = [];

    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (!ch) continue;
      const avatar = String(ch.avatar || ch.name || '').trim();
      if (!avatar) continue;
      const sig = `${ch.create_date || ''}_${ch.date_added || ''}_${ch.date_last_chat || ''}`;
      const memPack =
        (activeAvatar && avatar === activeAvatar ? getBundledInfo() : null) ||
        extractPackFromRawCharRecord(ch);

      if (memPack && Array.isArray(memPack.tracks) && memPack.tracks.length > 0) {
        const cachedDisk = probedCardDiskBytesMap.get(avatar);
        const summary = buildBundledCardSummaryEntry(
          ch,
          memPack,
          cachedDisk && cachedDisk.bytes > 0 ? cachedDisk.bytes : 0,
          activeAvatar
        );
        if (summary) {
          foundMap.set(avatar, summary);
          scannedCardSummaryCache.set(avatar, { sig, hasPack: true, summary });
        }
        continue;
      }

      if (!forceRefresh && scannedCardSummaryCache.has(avatar)) {
        const hitCache = scannedCardSummaryCache.get(avatar);
        if (hitCache && hitCache.sig === sig) {
          if (hitCache.hasPack && hitCache.summary) {
            foundMap.set(
              avatar,
              Object.assign({}, hitCache.summary, { isCurrentActive: Boolean(activeAvatar && avatar === activeAvatar) })
            );
          }
          continue;
        }
      }

      // 若 SillyTavern 1.12+ 启用了懒加载，未点开过的角色卡在内存中可能是浅对象（无 data.extensions），需向 /api/characters/get 核验
      const mayBeShallow = Boolean(
        ch.shallow ||
          !ch.data ||
          !ch.data.extensions ||
          Object.keys(ch.data.extensions).length === 0 ||
          forceRefresh
      );
      if (mayBeShallow && fetchFn && ch.avatar) {
        needDeepFetchChars.push({ ch, avatar, sig });
      } else {
        scannedCardSummaryCache.set(avatar, { sig, hasPack: false, summary: null });
      }
    }

    store.setState({
      bundledCardsList: sortBundledCardSummaries(Array.from(foundMap.values())),
      bundledCardsScanLoading: needDeepFetchChars.length > 0,
      bundledCardsScanProgress: needDeepFetchChars.length > 0 ? `0 / ${needDeepFetchChars.length}` : ''
    }, 'pack:scan_bundled_cards_start');

    if (needDeepFetchChars.length > 0 && fetchFn) {
      const headers =
        ctx && typeof ctx.getRequestHeaders === 'function'
          ? Object.assign({}, ctx.getRequestHeaders(), { 'Content-Type': 'application/json' })
          : { 'Content-Type': 'application/json' };
      let endpointUnsupported = false;
      const BATCH_SIZE = 4;

      for (let b = 0; b < needDeepFetchChars.length && !endpointUnsupported; b += BATCH_SIZE) {
        if (scanSeq !== activeBundledScanSeq) return Array.from(foundMap.values());
        const slice = needDeepFetchChars.slice(b, b + BATCH_SIZE);
        await Promise.all(
          slice.map(async ({ ch, avatar, sig }) => {
            const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
            const tid = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 2500) : null;
            try {
              const resp = await fetchFn(
                '/api/characters/get',
                Object.assign(
                  {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ avatar_url: avatar })
                  },
                  ctrl ? { signal: ctrl.signal } : {}
                )
              );
              if (!resp || resp.status === 404 || resp.status === 405) {
                endpointUnsupported = true;
                scannedCardSummaryCache.set(avatar, { sig, hasPack: false, summary: null });
                return;
              }
              if (!resp.ok || typeof resp.json !== 'function') {
                scannedCardSummaryCache.set(avatar, { sig, hasPack: false, summary: null });
                return;
              }
              const fullChar = await resp.json();
              const deepPack = extractPackFromRawCharRecord(fullChar);
              if (deepPack && Array.isArray(deepPack.tracks) && deepPack.tracks.length > 0) {
                const diskBytes = await probeActiveCharacterDiskBytes(avatar);
                const summary = buildBundledCardSummaryEntry(
                  Object.assign({}, ch, { name: (fullChar && fullChar.name) || ch.name }),
                  deepPack,
                  diskBytes,
                  activeAvatar
                );
                if (summary) {
                  foundMap.set(avatar, summary);
                  scannedCardSummaryCache.set(avatar, { sig, hasPack: true, summary });
                  return;
                }
              }
              scannedCardSummaryCache.set(avatar, { sig, hasPack: false, summary: null });
            } catch (_) {
              scannedCardSummaryCache.set(avatar, { sig, hasPack: false, summary: null });
            } finally {
              if (tid) clearTimeout(tid);
            }
          })
        );
        if (scanSeq !== activeBundledScanSeq) return Array.from(foundMap.values());
        const doneCnt = Math.min(needDeepFetchChars.length, b + slice.length);
        store.setState({
          bundledCardsList: sortBundledCardSummaries(Array.from(foundMap.values())),
          bundledCardsScanProgress: `${doneCnt} / ${needDeepFetchChars.length}`
        }, 'pack:scan_bundled_cards_tick');
      }
    }

    // 为内存中直接命中的已嵌歌角色卡补齐真实磁盘 PNG 大小
    const foundEntries = Array.from(foundMap.values());
    if (foundEntries.length > 0 && fetchFn) {
      await Promise.all(
        foundEntries.slice(0, 24).map(async (entry) => {
          if (!entry || !entry.avatar) return;
          const diskBytes = await probeActiveCharacterDiskBytes(entry.avatar);
          if (diskBytes > 0) {
            const resolvedEntry = resolveCharacterEntryForTarget({
              key: entry.charKey,
              avatar: entry.avatar,
              isCharacter: true
            });
            const memPack =
              (entry.isCurrentActive ? getBundledInfo() : null) ||
              (resolvedEntry && resolvedEntry.ch ? extractPackFromRawCharRecord(resolvedEntry.ch) : null);
            const pngOverhead = memPack ? estimateBundledPackPngOverheadBytes(memPack) : 0;
            const updatedCardBytes =
              pngOverhead > 0 && diskBytes < pngOverhead * 0.85 ? diskBytes + pngOverhead : diskBytes;
            const nextSummary = Object.assign({}, entry, { cardBytes: updatedCardBytes });
            foundMap.set(entry.avatar, nextSummary);
            const prevCache = scannedCardSummaryCache.get(entry.avatar);
            if (prevCache && prevCache.hasPack) {
              scannedCardSummaryCache.set(entry.avatar, Object.assign({}, prevCache, { summary: nextSummary }));
            }
          }
        })
      );
    }

    if (scanSeq !== activeBundledScanSeq) return Array.from(foundMap.values());
    const finalSorted = sortBundledCardSummaries(Array.from(foundMap.values()));
    store.setState({
      bundledCardsList: finalSorted,
      bundledCardsScanLoading: false,
      bundledCardsScanProgress: ''
    }, 'pack:scan_bundled_cards_done');
    return finalSorted;
  }

  async function clearTargetCharacterBundledData(targetAvatarOrKey, targetName = '', clearOpts = {}) {
    const raw = String(targetAvatarOrKey || '').trim();
    if (!raw) return false;
    const cleanAvatar = raw.startsWith('char::') ? raw.slice(6) : raw;
    const charKey = `char::${cleanAvatar}`;
    const activeEntry = resolveActiveSTCharacterEntry();
    const isActiveTarget = Boolean(
      activeEntry && activeEntry.ch && String(activeEntry.ch.avatar || '').trim() === cleanAvatar
    );

    let clearedOk = await writeExtensionPackOnChar(null, {
      key: charKey,
      avatar: cleanAvatar,
      name: targetName || cleanAvatar,
      isCharacter: true
    });

    if (!clearedOk && fetchFn) {
      const ctx = getSTContext();
      try {
        const headers =
          ctx && typeof ctx.getRequestHeaders === 'function'
            ? Object.assign({}, ctx.getRequestHeaders(), { 'Content-Type': 'application/json' })
            : { 'Content-Type': 'application/json' };
        const resp = await fetchFn('/api/characters/merge-attributes', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            avatar: cleanAvatar,
            data: { extensions: { [EMBED_VAR_KEY]: null } }
          })
        });
        if (resp && resp.ok) clearedOk = true;
      } catch (_) {}
    }

    if (!clearedOk) {
      if (!clearOpts.silent && notify) {
        notify(`未能清除角色卡「${targetName || cleanAvatar}」的内嵌数据，请确认酒馆后端连接正常`, 'error');
      }
      return false;
    }

    probedCardDiskBytesMap.delete(cleanAvatar);
    scannedCardSummaryCache.delete(cleanAvatar);
    if (settingsRepo && typeof settingsRepo.purgeCardPackSettingsForCharKeys === 'function') {
      await settingsRepo.purgeCardPackSettingsForCharKeys([charKey]);
    }

    const prevList = Array.isArray(store.getState().bundledCardsList) ? store.getState().bundledCardsList : [];
    const nextPatch = {
      bundledCardsList: prevList.filter((it) => it && it.avatar !== cleanAvatar && it.charKey !== charKey)
    };
    if (isActiveTarget) {
      nextPatch.bundledInfoCache = null;
      nextPatch.pendingCardPackConsent = null;
    }
    store.setState(nextPatch, 'pack:cleared_target_card');
    if (!clearOpts.silent && notify) {
      notify(
        `✅ 已清除角色卡「${targetName || cleanAvatar}」内写入的配乐（卡片已瘦身，曲库里的歌完好保留！）`,
        'success'
      );
    }
    return true;
  }

  async function clearAllScannedBundledCards() {
    const curList = Array.isArray(store.getState().bundledCardsList)
      ? store.getState().bundledCardsList.slice()
      : [];
    if (curList.length === 0) return 0;
    let clearedCount = 0;
    for (let i = 0; i < curList.length; i++) {
      const it = curList[i];
      if (!it || !it.avatar) continue;
      const ok = await clearTargetCharacterBundledData(it.avatar, it.name, { silent: true });
      if (ok) clearedCount++;
    }
    if (notify) {
      if (clearedCount > 0) {
        notify(`🎉 已一键清除 ${clearedCount} 张角色卡内写入的配乐（所有角色曲库里的歌均完好保留！）`, 'success');
      } else {
        notify('未能清除角色卡内嵌配乐，请确认酒馆后端连接正常', 'error');
      }
    }
    return clearedCount;
  }

  return {
    resolveActiveSTCharacterEntry,
    findEmbeddedPackFromCardSources,
    getBundledInfo,
    getEstimatedCurrentCardBytes,
    probeActiveCharacterDiskBytes,
    estimateExportOutputBytes,
    scanAllBundledCharacterCards,
    clearTargetCharacterBundledData,
    clearAllScannedBundledCards,
    inspectLocalTracksForExportPrompt,
    serializeTrackForExport,
    runAuthorCardPackPreflight,
    writeExtensionPackOnChar,
    bundleIntoCharacterCard,
    clearBundledCardData,
    syncRemoveDeletedTracksFromCard,
    bundleAndExportCharacterCard,
    checkAndUnpackEmbedded
  };
}
