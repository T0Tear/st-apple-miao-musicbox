/**
 * @module src/storage/tavern-disk-store
 * @layer Storage (Layer 2B)
 * @responsibility 酒馆服务端 `user/files/` 音频文件与跨浏览器曲库同步目录读写（自动携带 SillyTavern CSRF/鉴权头，含旧版本地 Blob 自愈补传与全主流浏览器兼容）
 * @dependencies ../core/constants.js, ../core/utils.js, ../security/url-policy-guard.js, ../security/audio-content-validator.js
 * @publicExports stripDataUrlBase64Prefix, utf8ToBase64, base64ToUtf8, readBlobAsArrayBuffer,
 *   blobToBase64, base64ToBlob, fetchSameOriginAudioArrayBufferBounded,
 *   normalizeSameOriginDiskPath, getSafeCanonicalDiskFileName, getSafeCanonicalDiskPath,
 *   getPackTavernDiskPath, isPackImportedTrack, isUrlOriginTrack, isTrueLocalOriginalLinkTrack,
 *   isBrowserCachedUrlTrack, getLocalRefKeyForTrack, getSharedBlobKeyForTrack, createTavernDiskStore
 */

import {
  MAX_IMPORT_AUDIO_BYTES,
  MAX_LOCAL_DIRECT_UPLOAD_BYTES,
  SAME_ORIGIN_AUDIO_FETCH_TIMEOUT_MS
} from '../core/constants.js?v=1.2.16';
import { guessExtFromMimeOrName } from '../core/utils.js?v=1.2.16';
import { isSafeSameOriginAudioPath } from '../security/url-policy-guard.js?v=1.2.16';
import { safeImportedMime, REJECTED_NON_AUDIO_MIME_RE, looksLikeValidBase64AudioPayload } from '../security/audio-content-validator.js?v=1.2.16';

export function stripDataUrlBase64Prefix(rawStr) {
  const s = String(rawStr || '').trim();
  const commaIdx = s.indexOf(',');
  if (commaIdx >= 0 && /^data:/i.test(s.slice(0, commaIdx))) {
    return s.slice(commaIdx + 1).trim();
  }
  return s;
}

export function utf8ToBase64(str) {
  const text = String(str ?? '');
  if (typeof Buffer !== 'undefined' && typeof globalThis.window === 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  if (typeof TextEncoder === 'function') {
    const bytes = new TextEncoder().encode(text);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const sub = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
      for (let j = 0; j < sub.length; j++) {
        binary += String.fromCharCode(sub[j]);
      }
    }
    return btoa(binary);
  }
  return btoa(unescape(encodeURIComponent(text)));
}

export function base64ToUtf8(b64) {
  const clean = stripDataUrlBase64Prefix(b64);
  if (!clean) return '';
  if (typeof Buffer !== 'undefined' && typeof globalThis.window === 'undefined') {
    return Buffer.from(clean, 'base64').toString('utf8');
  }
  const binary = atob(clean);
  if (typeof TextDecoder === 'function') {
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }
  return decodeURIComponent(escape(binary));
}

export async function readBlobAsArrayBuffer(blob) {
  if (!blob) return null;
  if (typeof blob.arrayBuffer === 'function') {
    try {
      return await blob.arrayBuffer();
    } catch (_) {}
  }
  if (typeof Response === 'function') {
    try {
      return await new Response(blob).arrayBuffer();
    } catch (_) {}
  }
  if (typeof FileReader === 'function') {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(fr.error || new Error('FileReader arrayBuffer failed'));
      fr.readAsArrayBuffer(blob);
    });
  }
  return null;
}

function uint8ChunkToBase64Sync(u8) {
  if (!u8 || u8.byteLength === 0) return '';
  if (typeof Buffer !== 'undefined' && typeof globalThis.window === 'undefined') {
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
  }
  const subStep = 0x8000;
  let bin = '';
  for (let i = 0; i < u8.byteLength; i += subStep) {
    const sub = u8.subarray(i, Math.min(u8.byteLength, i + subStep));
    for (let j = 0; j < sub.byteLength; j++) {
      bin += String.fromCharCode(sub[j]);
    }
  }
  return btoa(bin);
}

/**
 * 异步分块低峰值 Base64 编码器（移动端防飙温）：
 * 按 384KB（393216 字节，严格为 3 的整数倍，确保非末块零 '=' 填充、拼接后与整块编码 100% 字节级一致）切片转换，
 * 每处理 2 个分块主动让出主线程时间片，避免大体积本地音频一次性 DataURL 双份拷贝占满内存导致手机瞬间发烫。
 */
export async function blobToBase64(blob) {
  if (!blob) return '';
  const totalSize = Number(blob.size) || 0;
  const CHUNK_BYTES = 393216; // 384 * 1024，严格为 3 的倍数
  if (totalSize > CHUNK_BYTES && typeof blob.slice === 'function') {
    const parts = [];
    let chunkIndex = 0;
    for (let offset = 0; offset < totalSize; offset += CHUNK_BYTES) {
      const sliceBlob = blob.slice(offset, Math.min(totalSize, offset + CHUNK_BYTES));
      const ab = await readBlobAsArrayBuffer(sliceBlob);
      if (!ab || ab.byteLength === 0) break;
      parts.push(uint8ChunkToBase64Sync(new Uint8Array(ab)));
      chunkIndex++;
      if (chunkIndex % 2 === 0 && offset + CHUNK_BYTES < totalSize) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return parts.join('');
  }
  const ab = await readBlobAsArrayBuffer(blob);
  if (!ab) return '';
  return uint8ChunkToBase64Sync(new Uint8Array(ab));
}

export async function base64ToBlob(b64, mime, maxBytes = MAX_IMPORT_AUDIO_BYTES) {
  const safeMime = safeImportedMime(mime);
  const cleanB64 = stripDataUrlBase64Prefix(b64);
  if (typeof cleanB64 !== 'string' || cleanB64.length > Math.ceil((maxBytes * 4) / 3) + 16) {
    throw new Error('音频数据超过导入上限');
  }
  if (typeof Buffer !== 'undefined' && typeof globalThis.window === 'undefined') {
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.byteLength > maxBytes) throw new Error('音频数据超过导入上限');
    return new Blob([buf], { type: safeMime });
  }
  try {
    const resp = await fetch(`data:${safeMime};base64,${cleanB64}`);
    const b = await resp.blob();
    if (b.size > maxBytes) throw new Error('音频数据超过导入上限');
    return b;
  } catch (err) {
    if (err && String(err.message).includes('上限')) throw err;
    const binStr = atob(cleanB64);
    if (binStr.length > maxBytes) throw new Error('音频数据超过导入上限');
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    return new Blob([bytes], { type: safeMime });
  }
}

/**
 * 同源音频安全有界读取器：
 * 强制施加 AbortController 超时与单文件字节数硬上限（Content-Length 预检 + ReadableStream 分块累加上限），
 * 防止超大无损文件或挂起连接在移动端引发 OOM 或永久阻塞。
 */
export async function fetchSameOriginAudioArrayBufferBounded(
  fetchFn,
  srcUrl,
  maxBytes = MAX_LOCAL_DIRECT_UPLOAD_BYTES,
  timeoutMs = SAME_ORIGIN_AUDIO_FETCH_TIMEOUT_MS
) {
  if (typeof fetchFn !== 'function' || !srcUrl) {
    return { ok: false, reason: 'unavailable', arrayBuffer: null, contentType: '' };
  }
  const byteCap = Math.max(1024, Number(maxBytes) || MAX_LOCAL_DIRECT_UPLOAD_BYTES);
  const limitMs = Math.max(500, Number(timeoutMs) || SAME_ORIGIN_AUDIO_FETCH_TIMEOUT_MS);
  const AbortCtor = typeof globalThis.AbortController === 'function' ? globalThis.AbortController : null;
  const ac = AbortCtor ? new AbortCtor() : null;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (ac) {
      try { ac.abort(); } catch (_) {}
    }
  }, limitMs);

  try {
    const fetchOpts = { credentials: 'same-origin' };
    if (ac) fetchOpts.signal = ac.signal;
    const resp = await fetchFn(srcUrl, fetchOpts);
    const ctype =
      resp && resp.headers && typeof resp.headers.get === 'function'
        ? String(resp.headers.get('content-type') || '').trim()
        : '';
    if (!resp || !resp.ok) {
      return { ok: false, reason: 'http_error', arrayBuffer: null, contentType: ctype };
    }
    if (ctype && REJECTED_NON_AUDIO_MIME_RE.test(ctype)) {
      return { ok: false, reason: 'bad_mime', arrayBuffer: null, contentType: ctype };
    }
    const rawClen =
      resp.headers && typeof resp.headers.get === 'function'
        ? resp.headers.get('content-length')
        : null;
    const declaredLen = rawClen !== null && rawClen !== '' ? Number(rawClen) : NaN;
    if (Number.isFinite(declaredLen) && declaredLen > byteCap) {
      if (ac) { try { ac.abort(); } catch (_) {} }
      return { ok: false, reason: 'oversized', oversized: true, byteLength: declaredLen, arrayBuffer: null, contentType: ctype };
    }

    if (resp.body && typeof resp.body.getReader === 'function') {
      const reader = resp.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const step = await reader.read();
        if (!step || step.done) break;
        const val = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value || 0);
        total += val.byteLength;
        if (total > byteCap) {
          try { await reader.cancel(); } catch (_) {}
          if (ac) { try { ac.abort(); } catch (_) {} }
          return { ok: false, reason: 'oversized', oversized: true, byteLength: total, arrayBuffer: null, contentType: ctype };
        }
        if (val.byteLength > 0) chunks.push(val);
      }
      if (total <= 0) {
        return { ok: false, reason: 'empty', arrayBuffer: null, contentType: ctype };
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (let i = 0; i < chunks.length; i++) {
        merged.set(chunks[i], offset);
        offset += chunks[i].byteLength;
      }
      return { ok: true, arrayBuffer: merged.buffer, byteLength: total, contentType: ctype };
    }

    if (typeof resp.arrayBuffer === 'function') {
      const ab = await resp.arrayBuffer();
      const len = ab ? ab.byteLength : 0;
      if (len > byteCap) {
        return { ok: false, reason: 'oversized', oversized: true, byteLength: len, arrayBuffer: null, contentType: ctype };
      }
      if (len <= 0) {
        return { ok: false, reason: 'empty', arrayBuffer: null, contentType: ctype };
      }
      return { ok: true, arrayBuffer: ab, byteLength: len, contentType: ctype };
    }
    if (typeof resp.blob === 'function') {
      const b = await resp.blob();
      const bLen = b ? Number(b.size) || 0 : 0;
      if (bLen > byteCap) {
        return { ok: false, reason: 'oversized', oversized: true, byteLength: bLen, arrayBuffer: null, contentType: ctype };
      }
      const ab = await readBlobAsArrayBuffer(b);
      const len = ab ? ab.byteLength : 0;
      if (len <= 0) return { ok: false, reason: 'empty', arrayBuffer: null, contentType: ctype };
      return { ok: true, arrayBuffer: ab, byteLength: len, contentType: ctype };
    }
    return { ok: false, reason: 'unsupported_response', arrayBuffer: null, contentType: ctype };
  } catch (err) {
    return {
      ok: false,
      reason: timedOut || (err && err.name === 'AbortError') ? 'timeout' : 'network_error',
      timedOut: Boolean(timedOut || (err && err.name === 'AbortError')),
      arrayBuffer: null,
      contentType: ''
    };
  } finally {
    clearTimeout(timer);
  }
}

export function normalizeSameOriginDiskPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let s = rawPath.trim();
  if (!s) return '';
  if (/^(?:user\/files|assets|scripts\/extensions)\//i.test(s)) {
    s = `/${s}`;
  }
  return isSafeSameOriginAudioPath(s) ? s : '';
}

export function getSafeCanonicalDiskFileName(track) {
  if (!track) return '';
  const candidateName = track.serverFileName || (track.serverPath ? String(track.serverPath).split('/').pop() : '');
  return /^stbgm_[a-zA-Z0-9_-]+\.[a-zA-Z0-9]{2,5}$/.test(String(candidateName || ''))
    ? String(candidateName)
    : '';
}

export function getSafeCanonicalDiskPath(track) {
  const fn = getSafeCanonicalDiskFileName(track);
  return fn ? `/user/files/${fn}` : '';
}

export function getPackTavernDiskPath(track) {
  if (!track) return '';
  const explicitServer = normalizeSameOriginDiskPath(track.serverPath);
  if (explicitServer) return explicitServer;
  const canon = getSafeCanonicalDiskPath(track);
  if (canon) return canon;
  const cands = [track.url, track.originalUrl];
  for (let i = 0; i < cands.length; i++) {
    const norm = normalizeSameOriginDiskPath(cands[i]);
    if (norm) return norm;
  }
  return '';
}

export function isPackImportedTrack(track) {
  if (!track) return false;
  if (track.sourceType === 'local_file') return false;
  const canonFn = getSafeCanonicalDiskFileName(track);
  if (canonFn && /^stbgm_loc_/i.test(canonFn)) return false;
  if (
    track.sourceType === 'imported_pack' ||
    track.sourceType === 'embedded_card' ||
    track.sourceType === 'disk_cached_url'
  ) {
    return true;
  }
  const rawOrig = String(track.originalUrl || '').trim();
  const rawUrl = String(track.url || '').trim();
  const hasHttpExternal = /^https?:\/\//i.test(rawOrig) || /^https?:\/\//i.test(rawUrl);
  if (track.fromEmbeddedCard && track.sourceType !== 'local_file' && !hasHttpExternal) {
    return true;
  }
  if (!hasHttpExternal && Boolean(getPackTavernDiskPath(track))) {
    return true;
  }
  return false;
}

export function isUrlOriginTrack(track) {
  if (!track || isPackImportedTrack(track)) return false;
  const rawU = String(track.url || track.originalUrl || '').trim();
  if (/^https?:\/\//i.test(rawU)) return true;
  if (rawU && Boolean(normalizeSameOriginDiskPath(rawU))) return false;
  return Boolean(track.originType === 'url' || track.sourceType === 'url');
}

export function isTrueLocalOriginalLinkTrack(track) {
  if (!track || isPackImportedTrack(track) || isUrlOriginTrack(track)) return false;
  return true;
}

export function isBrowserCachedUrlTrack(track) {
  return Boolean(isUrlOriginTrack(track) && track.browserCached && Number(track.browserCacheBytes) > 0);
}

export function getLocalRefKeyForTrack(track, fallbackId = '') {
  if (track && track.sharedLocalRefId) return String(track.sharedLocalRefId);
  if (track && track.id) return String(track.id);
  return String(fallbackId || '');
}

export function getSharedBlobKeyForTrack(track, fallbackId = '') {
  if (track && track.sharedBlobId) return String(track.sharedBlobId);
  if (track && track.id) return String(track.id);
  return String(fallbackId || '');
}

export function createTavernDiskStore(opts = {}) {
  const idb = opts.idb || null;
  const getSTContext = typeof opts.getSTContext === 'function' ? opts.getSTContext : null;
  const getRequestHeaders = typeof opts.getRequestHeaders === 'function' ? opts.getRequestHeaders : null;
  const fetchFn = typeof opts.fetchFn === 'function'
    ? opts.fetchFn
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  const liveSessionLocalFiles = new Map();
  const localFileMissingStatusMap = new Map();
  const localPlayFailureReasonMap = new Map();
  let autoRescueBlobHandler = typeof opts.onAutoRescueBlob === 'function' ? opts.onAutoRescueBlob : null;

  function setAutoRescueBlobHandler(fn) {
    autoRescueBlobHandler = typeof fn === 'function' ? fn : null;
  }

  function resolveAuthHeaders() {
    if (getRequestHeaders) {
      try {
        const h = getRequestHeaders();
        if (h && typeof h === 'object') return h;
      } catch (_) {}
    }
    if (getSTContext) {
      try {
        const ctx = getSTContext();
        if (ctx && typeof ctx.getRequestHeaders === 'function') {
          const h = ctx.getRequestHeaders();
          if (h && typeof h === 'object') return h;
        }
      } catch (_) {}
    }
    return {};
  }

  function buildJsonHeaders() {
    return Object.assign({}, resolveAuthHeaders(), { 'Content-Type': 'application/json' });
  }

  async function uploadAudioWithPrefix(filePrefix, trackId, blobOrB64, mime, origName) {
    if (!fetchFn) return { ok: false, serverFileName: '', serverPath: '' };
    const ext = guessExtFromMimeOrName(mime, origName);
    const cleanId = String(trackId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '');
    const safePrefix = filePrefix === 'stbgm_loc_' ? 'stbgm_loc_' : 'stbgm_pack_';
    const safeServerName = `${safePrefix}${cleanId}.${ext}`;
    let rawB64 = '';
    try {
      rawB64 = typeof blobOrB64 === 'string'
        ? stripDataUrlBase64Prefix(blobOrB64)
        : stripDataUrlBase64Prefix(await blobToBase64(blobOrB64));
      if (!rawB64 || !looksLikeValidBase64AudioPayload(rawB64)) {
        rawB64 = '';
        return { ok: false, invalidAudioMagic: true, serverFileName: '', serverPath: '' };
      }
      const resp = await fetchFn('/api/files/upload', {
        method: 'POST',
        headers: buildJsonHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({ name: safeServerName, data: rawB64 })
      });
      rawB64 = '';
      if (resp && resp.ok) {
        let serverPath = `/user/files/${safeServerName}`;
        let finalFileName = safeServerName;
        try {
          const d = await resp.json();
          const normRetPath = d && typeof d.path === 'string' ? normalizeSameOriginDiskPath(d.path) : '';
          if (normRetPath) {
            serverPath = normRetPath;
            finalFileName = normRetPath.split('/').pop() || safeServerName;
          }
        } catch (_) {}
        return { ok: true, serverFileName: finalFileName, serverPath };
      }
    } catch (_) {}
    rawB64 = '';
    return { ok: false, serverFileName: '', serverPath: '' };
  }

  async function uploadPackAudio(trackId, blobOrB64, mime, origName) {
    return uploadAudioWithPrefix('stbgm_pack_', trackId, blobOrB64, mime, origName);
  }

  async function uploadLocalAudio(trackId, blobOrB64, mime, origName) {
    return uploadAudioWithPrefix('stbgm_loc_', trackId, blobOrB64, mime, origName);
  }

  async function uploadServerJsonCatalog(fileName, payloadObj) {
    if (!fetchFn) return false;
    const safeName = String(fileName || '').trim();
    if (!/^stbgm_[a-zA-Z0-9_-]+\.json$/.test(safeName)) return false;
    try {
      const jsonStr = JSON.stringify(payloadObj || {});
      const b64 = utf8ToBase64(jsonStr);
      const resp = await fetchFn('/api/files/upload', {
        method: 'POST',
        headers: buildJsonHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({ name: safeName, data: b64 })
      });
      return Boolean(resp && resp.ok);
    } catch (_) {
      return false;
    }
  }

  async function readServerJsonCatalog(fileName) {
    if (!fetchFn) return null;
    const safeName = String(fileName || '').trim();
    if (!/^stbgm_[a-zA-Z0-9_-]+\.json$/.test(safeName)) return null;
    const AbortCtor = typeof globalThis.AbortController === 'function' ? globalThis.AbortController : null;
    const ac = AbortCtor ? new AbortCtor() : null;
    const timer = setTimeout(() => { if (ac) { try { ac.abort(); } catch (_) {} } }, 12000);
    try {
      const reqOpts = {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store'
      };
      if (ac) reqOpts.signal = ac.signal;
      const resp = await fetchFn(`/user/files/${safeName}?t=${Date.now()}`, reqOpts);
      if (!resp || !resp.ok) return null;
      if (typeof resp.json === 'function') {
        try {
          const parsed = await resp.json();
          if (parsed && typeof parsed === 'object') return parsed;
        } catch (_) {}
      }
      if (typeof resp.text === 'function') {
        const txt = await resp.text();
        if (txt && txt.trim()) return JSON.parse(txt);
      }
      if (typeof resp.arrayBuffer === 'function') {
        const ab = await resp.arrayBuffer();
        if (ab && ab.byteLength > 0) {
          const txt = typeof TextDecoder === 'function'
            ? new TextDecoder('utf-8').decode(new Uint8Array(ab))
            : Buffer.from(ab).toString('utf8');
          return JSON.parse(txt);
        }
      }
    } catch (_) {
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  async function deleteDiskAudioByName(canonicalFileName) {
    if (!fetchFn) return false;
    const fn = String(canonicalFileName || '').trim();
    if (!/^stbgm_[a-zA-Z0-9_-]+\.[a-zA-Z0-9]{2,5}$/.test(fn)) return false;
    const serverPath = `/user/files/${fn}`;
    const AbortCtor = typeof globalThis.AbortController === 'function' ? globalThis.AbortController : null;
    const ac = AbortCtor ? new AbortCtor() : null;
    const timer = setTimeout(() => { if (ac) { try { ac.abort(); } catch (_) {} } }, 8000);
    try {
      const reqOpts = {
        method: 'POST',
        headers: buildJsonHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify({ path: serverPath })
      };
      if (ac) reqOpts.signal = ac.signal;
      const resp = await fetchFn('/api/files/delete', reqOpts);
      return Boolean(resp && resp.ok);
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async function verifyLiveDiskFileReadable(fileObj) {
    if (!fileObj) return null;
    try {
      const fSize = Number(fileObj.size);
      if (!(fSize > 0)) return null;
      const probeBlob = typeof fileObj.slice === 'function'
        ? fileObj.slice(0, Math.min(32, fSize))
        : fileObj;
      const ab = await readBlobAsArrayBuffer(probeBlob);
      if (ab && ab.byteLength > 0) return fileObj;
      return null;
    } catch (_) {
      return null;
    }
  }

  function registerLiveSessionFile(refKey, fileObj) {
    if (!refKey || !fileObj) return;
    liveSessionLocalFiles.set(String(refKey), fileObj);
    localFileMissingStatusMap.set(String(refKey), false);
    localPlayFailureReasonMap.delete(String(refKey));
  }

  function removeLiveSessionRef(refKey) {
    if (!refKey) return;
    liveSessionLocalFiles.delete(String(refKey));
    localFileMissingStatusMap.delete(String(refKey));
    localPlayFailureReasonMap.delete(String(refKey));
  }

  function isLocalTrackMarkedMissing(track) {
    if (!track || isUrlOriginTrack(track)) return false;
    if (isTrueLocalOriginalLinkTrack(track)) {
      const refKey = getLocalRefKeyForTrack(track);
      if (localFileMissingStatusMap.has(refKey)) {
        return Boolean(localFileMissingStatusMap.get(refKey));
      }
      return false;
    }
    if (isPackImportedTrack(track)) {
      const packKey = getSharedBlobKeyForTrack(track, track.id);
      if (packKey && localFileMissingStatusMap.has(packKey)) {
        return Boolean(localFileMissingStatusMap.get(packKey));
      }
    }
    return false;
  }

  function setLocalTrackMissing(refKey, missing) {
    if (!refKey) return;
    localFileMissingStatusMap.set(String(refKey), Boolean(missing));
    if (!missing) {
      localPlayFailureReasonMap.delete(String(refKey));
    }
  }

  function resolveLocalFailureKeys(trackOrKey) {
    if (!trackOrKey) return [];
    if (typeof trackOrKey === 'string') return [trackOrKey];
    const keys = [];
    const refK = isTrueLocalOriginalLinkTrack(trackOrKey)
      ? getLocalRefKeyForTrack(trackOrKey)
      : getSharedBlobKeyForTrack(trackOrKey, trackOrKey.id);
    if (refK) keys.push(String(refK));
    if (trackOrKey.id && !keys.includes(String(trackOrKey.id))) {
      keys.push(String(trackOrKey.id));
    }
    return keys;
  }

  function setLocalTrackPlayFailureReason(trackOrKey, reasonText) {
    const keys = resolveLocalFailureKeys(trackOrKey);
    const clean = String(reasonText || '').trim();
    let changed = false;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!k) continue;
      if (clean) {
        if (localPlayFailureReasonMap.get(k) !== clean) {
          localPlayFailureReasonMap.set(k, clean);
          changed = true;
        }
      } else if (localPlayFailureReasonMap.delete(k)) {
        changed = true;
      }
    }
    return changed;
  }

  function clearLocalTrackPlayFailureReason(trackOrKey) {
    return setLocalTrackPlayFailureReason(trackOrKey, '');
  }

  function getLocalTrackUnplayableInfo(track) {
    if (!track || isUrlOriginTrack(track)) return null;
    if (isLocalTrackMarkedMissing(track)) {
      return {
        unplayable: true,
        kind: 'missing',
        badgeText: '⚠️ 本地文件不存在 · 点此补选',
        detailTitle: '酒馆本地目录 user/files/ 中未找到该音频文件（或旧版尚未补传）；点击可重新选择本地音频修复'
      };
    }
    const keys = resolveLocalFailureKeys(track);
    for (let i = 0; i < keys.length; i++) {
      const reason = localPlayFailureReasonMap.get(keys[i]);
      if (reason) {
        return {
          unplayable: true,
          kind: 'play_error',
          badgeText: reason,
          detailTitle: '该本地音频文件解码或播放失败；在作者模式下点击此标签可重新选择有效音频文件替换修复'
        };
      }
    }
    return null;
  }

  async function readStoredEntryAsReadableBlob(storedEntry, refKey) {
    if (!storedEntry) return null;
    const isBlobLike =
      (typeof Blob !== 'undefined' && storedEntry instanceof Blob) ||
      (typeof storedEntry === 'object' &&
        (typeof storedEntry.slice === 'function' || typeof storedEntry.arrayBuffer === 'function'));
    if (isBlobLike) {
      const verifiedStored = await verifyLiveDiskFileReadable(storedEntry);
      if (verifiedStored) {
        if (refKey) liveSessionLocalFiles.set(refKey, verifiedStored);
        return verifiedStored;
      }
      return null;
    }
    const h = typeof storedEntry.getFile === 'function' ? storedEntry : storedEntry.handle;
    if (h && typeof h.getFile === 'function') {
      if (typeof h.queryPermission === 'function') {
        const p = await h.queryPermission({ mode: 'read' });
        if (p !== 'granted') return null;
      }
      const hf = await verifyLiveDiskFileReadable(await h.getFile());
      if (hf && refKey) liveSessionLocalFiles.set(refKey, hf);
      return hf;
    }
    return null;
  }

  async function readStoredLocalBlobOrHandle(trackId, _allowPromptPermission, trackMetaHint) {
    if (!trackId && !trackMetaHint) return null;

    if (trackMetaHint && isTrueLocalOriginalLinkTrack(trackMetaHint)) {
      const refKey = getLocalRefKeyForTrack(trackMetaHint, trackId);
      const fallbackIdKey = trackId ? String(trackId) : (trackMetaHint.id ? String(trackMetaHint.id) : '');
      const candidateKeys = refKey && fallbackIdKey && refKey !== fallbackIdKey
        ? [refKey, fallbackIdKey]
        : [refKey || fallbackIdKey];

      for (let ki = 0; ki < candidateKeys.length; ki++) {
        const k = candidateKeys[ki];
        if (!k) continue;
        const rawFile = liveSessionLocalFiles.get(k);
        if (rawFile) {
          const liveF = await verifyLiveDiskFileReadable(rawFile);
          if (liveF) {
            localFileMissingStatusMap.set(refKey, false);
            return liveF;
          }
        }
      }

      if (idb) {
        for (let ki = 0; ki < candidateKeys.length; ki++) {
          const k = candidateKeys[ki];
          if (!k) continue;
          try {
            const storedEntry = await idb.getBlobRaw(k);
            if (storedEntry) {
              const verified = await readStoredEntryAsReadableBlob(storedEntry, refKey);
              if (verified) {
                localFileMissingStatusMap.set(refKey, false);
                return verified;
              }
            }
          } catch (_) {}
        }
      }
      localFileMissingStatusMap.set(refKey, true);
      return null;
    }

    const blobKey = getSharedBlobKeyForTrack(trackMetaHint, trackId);
    const altKey = trackId ? String(trackId) : '';
    const packKeys = blobKey && altKey && blobKey !== altKey ? [blobKey, altKey] : [blobKey || altKey];
    if (idb) {
      for (let ki = 0; ki < packKeys.length; ki++) {
        const pk = packKeys[ki];
        if (!pk) continue;
        try {
          const entry = await idb.getBlobRaw(pk);
          const verified = await readStoredEntryAsReadableBlob(entry, '');
          if (verified) return verified;
        } catch (_) {}
      }
    }
    for (let ki = 0; ki < packKeys.length; ki++) {
      const pk = packKeys[ki];
      if (pk && liveSessionLocalFiles.has(pk)) {
        const liveF = await verifyLiveDiskFileReadable(liveSessionLocalFiles.get(pk));
        localFileMissingStatusMap.set(pk, !liveF);
        if (liveF) return liveF;
      }
    }
    return null;
  }

  async function readLocalTrackAsBlobForExport(track) {
    const diskUrl = getPackTavernDiskPath(track);
    if (diskUrl && fetchFn) {
      const bounded = await fetchSameOriginAudioArrayBufferBounded(
        fetchFn,
        diskUrl,
        MAX_LOCAL_DIRECT_UPLOAD_BYTES,
        SAME_ORIGIN_AUDIO_FETCH_TIMEOUT_MS
      );
      if (bounded.ok && bounded.arrayBuffer) {
        const safeMime = safeImportedMime(bounded.contentType || (track && track.mime) || 'audio/mpeg');
        return new Blob([bounded.arrayBuffer], { type: safeMime });
      }
      if (bounded.oversized) {
        return null;
      }
    }
    return readStoredLocalBlobOrHandle(track && track.id, true, track);
  }

  function isAudioLikeHttpResponse(resp) {
    if (!resp || !resp.ok) return false;
    const ctype = resp.headers && typeof resp.headers.get === 'function'
      ? String(resp.headers.get('content-type') || '').trim()
      : '';
    if (ctype && REJECTED_NON_AUDIO_MIME_RE.test(ctype)) return false;
    return true;
  }

  async function probeSingleDiskPathExists(diskPath) {
    const normPath = normalizeSameOriginDiskPath(diskPath);
    if (!normPath || !fetchFn) return false;
    try {
      const r = await fetchFn(normPath, {
        method: 'HEAD',
        credentials: 'same-origin',
        cache: 'no-store'
      });
      if (isAudioLikeHttpResponse(r)) {
        const clen = r.headers && typeof r.headers.get === 'function'
          ? r.headers.get('content-length')
          : null;
        if (clen !== null && clen !== '' && Number(clen) === 0) {
          return false;
        }
        return true;
      }
      if (r && (r.status === 405 || r.status === 501)) {
        const rGet = await fetchFn(normPath, {
          method: 'GET',
          headers: { Range: 'bytes=0-15' },
          credentials: 'same-origin',
          cache: 'no-store'
        });
        return isAudioLikeHttpResponse(rGet);
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  async function probeAllLocalTracksAvailability(allTracks) {
    if (!Array.isArray(allTracks)) return false;
    let changed = false;
    for (let i = 0; i < allTracks.length; i++) {
      const t = allTracks[i];
      if (!t || isUrlOriginTrack(t)) continue;

      if (isTrueLocalOriginalLinkTrack(t)) {
        const refKey = getLocalRefKeyForTrack(t);
        const hadPrevEntry = localFileMissingStatusMap.has(refKey);
        const prevMissing = Boolean(localFileMissingStatusMap.get(refKey));
        let readable = false;
        const diskPath = getPackTavernDiskPath(t);
        if (diskPath) {
          readable = await probeSingleDiskPathExists(diskPath);
        }
        if (!readable) {
          const b = await readStoredLocalBlobOrHandle(t.id, false, t);
          readable = Boolean(b);
          // 【自愈补传】若原浏览器 IndexedDB/会话中仍存有旧版未落盘的音频 Blob，立即补传至酒馆 user/files/ 并同步给所有浏览器
          if (b && Number(b.size) > 0 && typeof autoRescueBlobHandler === 'function') {
            try {
              const rescued = await autoRescueBlobHandler(t, b, allTracks);
              if (rescued) changed = true;
            } catch (_) {}
          }
        }
        const nowMissing = !readable;
        localFileMissingStatusMap.set(refKey, nowMissing);
        if (!hadPrevEntry ? nowMissing : nowMissing !== prevMissing) changed = true;
      } else if (isPackImportedTrack(t)) {
        const packKey = getSharedBlobKeyForTrack(t, t.id);
        const hadPrevPack = packKey ? localFileMissingStatusMap.has(packKey) : false;
        const prevPackMissing = packKey ? Boolean(localFileMissingStatusMap.get(packKey)) : false;
        const diskPath = getPackTavernDiskPath(t);
        let diskOk = diskPath ? await probeSingleDiskPathExists(diskPath) : false;
        if (!diskOk) {
          const b = await readStoredLocalBlobOrHandle(t.id, false, t);
          if (b && Number(b.size) > 0) {
            diskOk = true;
            if (typeof autoRescueBlobHandler === 'function') {
              try {
                const rescued = await autoRescueBlobHandler(t, b, allTracks);
                if (rescued) changed = true;
              } catch (_) {}
            }
          }
        }
        if (packKey) {
          const nowPackMissing = !diskOk;
          localFileMissingStatusMap.set(packKey, nowPackMissing);
          if (!hadPrevPack ? nowPackMissing : nowPackMissing !== prevPackMissing) changed = true;
        }
      }
    }
    return changed;
  }

  function clearSessionFiles() {
    liveSessionLocalFiles.clear();
    localFileMissingStatusMap.clear();
    localPlayFailureReasonMap.clear();
  }

  return {
    setAutoRescueBlobHandler,
    uploadAudioWithPrefix,
    uploadPackAudio,
    uploadLocalAudio,
    uploadServerJsonCatalog,
    readServerJsonCatalog,
    deleteDiskAudioByName,
    verifyLiveDiskFileReadable,
    registerLiveSessionFile,
    removeLiveSessionRef,
    isLocalTrackMarkedMissing,
    setLocalTrackMissing,
    setLocalTrackPlayFailureReason,
    clearLocalTrackPlayFailureReason,
    getLocalTrackUnplayableInfo,
    readStoredLocalBlobOrHandle,
    readLocalTrackAsBlobForExport,
    probeSingleDiskPathExists,
    probeAllLocalTracksAvailability,
    clearSessionFiles
  };
}
