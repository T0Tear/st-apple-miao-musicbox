/**
 * @module src/audio/url-cache-manager
 * @layer Audio Engine (Layer 3A)
 * @responsibility URL 音频浏览器离线缓存（`urlcache::`）读写、按天过期清理（默认 15 天）、容量上限 LRU 淘汰（默认 200 MB）与流式缓冲进度记录
 * @dependencies ../core/constants.js, ../core/utils.js, ../security/url-normalizer.js, ../storage/tavern-disk-store.js
 * @publicExports createUrlCacheManager
 */

import { URL_AUDIO_CACHE_PREFIX } from '../core/constants.js?v=1.2.16';
import { clampSettingNumber, formatBytes, estimateAudioBytesPerSec } from '../core/utils.js?v=1.2.16';
import { normalizeAudioUrl } from '../security/url-normalizer.js?v=1.2.16';
import { isUrlOriginTrack, isBrowserCachedUrlTrack } from '../storage/tavern-disk-store.js?v=1.2.16';

function measureResourcePerfBytes(normUrl, currentSrc) {
  try {
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return 0;
    const entries = performance.getEntriesByType('resource') || [];
    let best = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (!e || !e.name) continue;
      if (e.name === normUrl || (currentSrc && e.name === currentSrc)) {
        const sz = Math.max(Number(e.decodedBodySize) || 0, Number(e.encodedBodySize) || 0, Number(e.transferSize) || 0);
        if (sz > best) best = sz;
      }
    }
    return best;
  } catch (_) {
    return 0;
  }
}

export function createUrlCacheManager({ idb, trackRepo, store, notify, onEvictMemoryBuffer }) {
  const lastBrowserCacheSampleAt = Object.create(null);
  let autoPurgeLock = false;
  let capEvictLock = false;

  async function readCachedUrlAudioBlob(normUrl) {
    if (!normUrl) return null;
    try {
      const hit = await idb.getBlobRaw(URL_AUDIO_CACHE_PREFIX + normUrl);
      if (hit && (Number(hit.size) > 128 || typeof hit.arrayBuffer === 'function' || typeof hit.slice === 'function')) {
        return hit;
      }
    } catch (_) {}
    return null;
  }

  async function writeCachedUrlAudioBlob(normUrl, blob, mime) {
    if (!normUrl || !blob) return;
    try {
      await idb.putBlobRaw(URL_AUDIO_CACHE_PREFIX + normUrl, blob, mime || blob.type || 'audio/mpeg');
    } catch (_) {}
  }

  async function purgeBrowserCacheForUrls(urlsList) {
    if (!Array.isArray(urlsList) || urlsList.length === 0) return;
    const unique = Array.from(new Set(urlsList.map((u) => normalizeAudioUrl(u)).filter(Boolean)));
    if (unique.length > 0 && onEvictMemoryBuffer) {
      try { onEvictMemoryBuffer('', unique); } catch (_) {}
    }
    const stNow = store ? store.getState() : null;
    if (stNow && Array.isArray(stNow.allTracksCache)) {
      const urlSet = new Set(unique);
      let memCleared = false;
      const clearCachedFlags = (arr) => {
        if (!Array.isArray(arr)) return arr;
        return arr.map((t) => {
          if (!t || !isUrlOriginTrack(t)) return t;
          const nu = normalizeAudioUrl(t.url || t.originalUrl || '');
          if (nu && urlSet.has(nu)) {
            delete lastBrowserCacheSampleAt[t.id];
            if (t.browserCached || t.corsStreamOnly || t.browserCacheBytes > 0 || t.browserCachePct > 0) {
              memCleared = true;
              return Object.assign({}, t, {
                autoCached: false,
                corsStreamOnly: false,
                browserCached: false,
                browserCacheBytes: 0,
                browserCachePct: 0
              });
            }
          }
          return t;
        });
      };
      const nextAll = clearCachedFlags(stNow.allTracksCache);
      const nextTracks = clearCachedFlags(stNow.tracks);
      if (memCleared && store) {
        store.setState({ allTracksCache: nextAll, tracks: nextTracks }, 'urlcache:progress');
      }
    } else {
      Object.keys(lastBrowserCacheSampleAt).forEach((k) => {
        delete lastBrowserCacheSampleAt[k];
      });
    }
    for (let i = 0; i < unique.length; i++) {
      const u = unique[i];
      try {
        await idb.deleteBlobRaw(URL_AUDIO_CACHE_PREFIX + u);
      } catch (_) {}
      try {
        if (typeof globalThis.caches !== 'undefined' && typeof globalThis.caches.keys === 'function') {
          const cacheNames = await globalThis.caches.keys();
          for (let ci = 0; ci < cacheNames.length; ci++) {
            const c = await globalThis.caches.open(cacheNames[ci]);
            await c.delete(u, { ignoreSearch: false });
          }
        }
      } catch (_) {}
    }
  }

  async function markTrackBrowserCachedBytes(track, bytes, pct = 100, onTracksUpdated = null) {
    if (!track || !isUrlOriginTrack(track)) return;
    const normU = normalizeAudioUrl(track.url || track.originalUrl || '');
    if (!normU) return;
    const cleanBytes = Math.max(0, Math.round(Number(bytes) || 0));
    const cleanPct = Math.max(0, Math.min(100, Math.round(Number(pct) || 100)));
    const now = Date.now();

    // 立即同步更新内存态曲库快照（避免从曲库切回缓存页时因异步写入尚未刷新而显示 0MB / 已缓存 0 首）
    track.browserCached = cleanBytes > 0;
    track.browserCacheBytes = Math.max(Number(track.browserCacheBytes) || 0, cleanBytes);
    track.browserCachePct = Math.max(Number(track.browserCachePct) || 0, cleanPct);
    track.lastCachedAt = now;

    if (store) {
      const st = store.getState();
      let memMutated = false;
      const patchList = (arr) => {
        if (!Array.isArray(arr)) return arr;
        return arr.map((item) => {
          if (!item || !isUrlOriginTrack(item)) return item;
          if (normalizeAudioUrl(item.url || item.originalUrl || '') !== normU) return item;
          const nextB = Math.max(Number(item.browserCacheBytes) || 0, cleanBytes);
          const nextP = Math.max(Number(item.browserCachePct) || 0, cleanPct);
          const nextC = cleanBytes > 0;
          if (item.browserCached !== nextC || item.browserCacheBytes !== nextB || item.browserCachePct !== nextP) {
            memMutated = true;
            return Object.assign({}, item, {
              browserCached: nextC,
              browserCacheBytes: nextB,
              browserCachePct: nextP,
              lastCachedAt: now
            });
          }
          return item;
        });
      };
      const nextAll = patchList(st.allTracksCache);
      const nextTracks = patchList(st.tracks);
      let nextCur = st.currentTrack;
      if (
        nextCur &&
        isUrlOriginTrack(nextCur) &&
        normalizeAudioUrl(nextCur.url || nextCur.originalUrl || '') === normU
      ) {
        const nextB = Math.max(Number(nextCur.browserCacheBytes) || 0, cleanBytes);
        const nextP = Math.max(Number(nextCur.browserCachePct) || 0, cleanPct);
        const nextC = cleanBytes > 0;
        if (nextCur.browserCached !== nextC || nextCur.browserCacheBytes !== nextB || nextCur.browserCachePct !== nextP) {
          memMutated = true;
          nextCur = Object.assign({}, nextCur, {
            browserCached: nextC,
            browserCacheBytes: nextB,
            browserCachePct: nextP,
            lastCachedAt: now
          });
        }
      }
      if (memMutated) {
        store.setState(
          { allTracksCache: nextAll, tracks: nextTracks, currentTrack: nextCur },
          'urlcache:progress'
        );
      }
    }

    const all = await trackRepo.getAllTracks();
    const siblings = all.filter(
      (t) => t && isUrlOriginTrack(t) && normalizeAudioUrl(t.url || t.originalUrl || '') === normU
    );
    for (let i = 0; i < siblings.length; i++) {
      const sib = siblings[i];
      sib.browserCached = cleanBytes > 0;
      sib.browserCacheBytes = Math.max(Number(sib.browserCacheBytes) || 0, cleanBytes);
      sib.browserCachePct = Math.max(Number(sib.browserCachePct) || 0, cleanPct);
      sib.lastCachedAt = now;
      await trackRepo.updateTrackMeta(
        sib.id,
        (rec) => {
          rec.browserCached = cleanBytes > 0;
          rec.browserCacheBytes = Math.max(Number(rec.browserCacheBytes) || 0, cleanBytes);
          rec.browserCachePct = Math.max(Number(rec.browserCachePct) || 0, cleanPct);
          rec.lastCachedAt = now;
        },
        { browserCacheOnly: true }
      );
    }

    if (onTracksUpdated) await onTracksUpdated();
    await enforceUrlBrowserCacheCapacityLimit(false, onTracksUpdated);
  }

  async function recordBrowserStreamCacheProgress(track, audioEl, forceFullOnEnd = false, onTracksUpdated = null) {
    if (!track || !audioEl || track.serverPath) return;
    const rawUrl = track.url || track.originalUrl;
    if (!rawUrl) return;
    const normU = normalizeAudioUrl(rawUrl);
    if (!normU) return;

    // 始终读取 store 中的最新曲目缓存状态，防止清空缓存后旧闭包引用仍误以为 wasCached === true！
    const stSnap = store ? store.getState() : null;
    const liveTrack =
      (stSnap &&
        Array.isArray(stSnap.allTracksCache) &&
        stSnap.allTracksCache.find((x) => x && x.id === track.id)) ||
      track;

    const prevBytes = Number(liveTrack.browserCacheBytes) || 0;
    const prevPct = Number(liveTrack.browserCachePct) || 0;
    const wasCached = Boolean(liveTrack.browserCached && prevBytes > 0);

    const now = Date.now();
    if (wasCached && !forceFullOnEnd && now - (lastBrowserCacheSampleAt[track.id] || 0) < 1800) return;

    const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
    let bufferedSec = 0;
    try {
      if (audioEl.buffered && audioEl.buffered.length > 0) {
        for (let i = 0; i < audioEl.buffered.length; i++) {
          bufferedSec += Math.max(0, audioEl.buffered.end(i) - audioEl.buffered.start(i));
        }
      }
    } catch (_) {}

    const curT = Number(audioEl.currentTime) || 0;
    const perfBytes = measureResourcePerfBytes(normU, audioEl.currentSrc || '');
    if (forceFullOnEnd) {
      bufferedSec = Math.max(bufferedSec, dur > 0 ? dur : Math.max(curT, 60));
    } else if (bufferedSec < 0.2 && (curT > 0.05 || Number(audioEl.readyState) >= 2)) {
      // 命中浏览器原生 HTTP 磁盘缓存秒播时，即使未再派发新的下载分段，按已知总时长或当前播放进度即时核算体积
      bufferedSec = dur > 0 && Number(audioEl.readyState) >= 4 ? dur : Math.max(curT, dur > 0 ? Math.min(dur, 12) : 12);
    }

    if (bufferedSec < 0.2 && !(perfBytes > 4096) && !forceFullOnEnd) return;
    lastBrowserCacheSampleAt[track.id] = now;

    const bps = estimateAudioBytesPerSec(normU);
    const computedBytes = perfBytes > 4096 ? perfBytes : Math.max(24576, Math.round(bufferedSec * bps));
    const pct = dur > 0 ? Math.min(100, Math.round((bufferedSec / dur) * 100)) : (forceFullOnEnd ? 100 : 80);

    const nextBytes = Math.max(prevBytes, computedBytes);
    const nextPct = forceFullOnEnd ? 100 : Math.max(prevPct, pct);

    const significantChange =
      !wasCached ||
      (forceFullOnEnd && prevPct < 100) ||
      nextBytes - prevBytes >= 131072 ||
      (nextPct >= 99 && prevPct < 99);

    if (!significantChange) return;
    await markTrackBrowserCachedBytes(track, nextBytes, nextPct, onTracksUpdated);
  }

  /**
   * 容量上限 LRU 淘汰（默认 200 MB）：按最久未收听优先释放，跳过当前正在播放的歌曲，完整保留歌单与外链
   */
  async function enforceUrlBrowserCacheCapacityLimit(showToastOnPurge = false, onTracksUpdated = null) {
    if (capEvictLock) return 0;
    const st = store.getState();
    if (!st.settings || st.settings.enableUrlCacheCap === false) return 0;
    const capMb = clampSettingNumber(st.settings.maxUrlBrowserCacheMb, 20, 4096, 200, true);
    const maxCapBytes = capMb * 1024 * 1024;

    capEvictLock = true;
    let evictedCount = 0;
    let freedBytes = 0;

    try {
      const all = await trackRepo.getAllTracks();
      const curPlayingNormUrl =
        st.currentTrack && isUrlOriginTrack(st.currentTrack) && st.isPlaying
          ? normalizeAudioUrl(st.currentTrack.url || st.currentTrack.originalUrl || '')
          : '';

      const byNormUrl = new Map();
      for (let i = 0; i < all.length; i++) {
        const t = all[i];
        if (!isUrlOriginTrack(t)) continue;
        const normU = normalizeAudioUrl(t.url || t.originalUrl || '');
        if (!normU) continue;
        if (!byNormUrl.has(normU)) {
          byNormUrl.set(normU, {
            normUrl: normU,
            tracks: [],
            cachedBytes: 0,
            latestTs: 0,
            isCurrent: normU === curPlayingNormUrl
          });
        }
        const grp = byNormUrl.get(normU);
        grp.tracks.push(t);
        if (isBrowserCachedUrlTrack(t)) {
          grp.cachedBytes = Math.max(grp.cachedBytes, Number(t.browserCacheBytes) || 0);
        }
        const ts = Math.max(
          Number(t.lastPlayedAt) || 0,
          Number(t.lastSharedUrlPlayedAt) || 0,
          Number(t.lastCachedAt) || 0,
          Number(t.addedAt) || 0
        );
        if (ts > grp.latestTs) grp.latestTs = ts;
      }

      let totalBytes = 0;
      const evictCandidates = [];
      for (const grp of byNormUrl.values()) {
        if (!(grp.cachedBytes > 0)) continue;
        totalBytes += grp.cachedBytes;
        if (!grp.isCurrent) evictCandidates.push(grp);
      }

      if (totalBytes > maxCapBytes && evictCandidates.length > 0) {
        evictCandidates.sort((a, b) => a.latestTs - b.latestTs);
        const urlsToEvict = [];
        for (let ci = 0; ci < evictCandidates.length && totalBytes > maxCapBytes; ci++) {
          const targetGrp = evictCandidates[ci];
          totalBytes -= targetGrp.cachedBytes;
          freedBytes += targetGrp.cachedBytes;
          evictedCount++;
          urlsToEvict.push(targetGrp.normUrl);
          if (onEvictMemoryBuffer) onEvictMemoryBuffer('', [targetGrp.normUrl]);
          for (let ti = 0; ti < targetGrp.tracks.length; ti++) {
            const trkItem = targetGrp.tracks[ti];
            delete lastBrowserCacheSampleAt[trkItem.id];
            await trackRepo.updateTrackMeta(
              trkItem.id,
              (rec) => {
                rec.autoCached = false;
                delete rec.corsStreamOnly;
                rec.browserCached = false;
                rec.browserCacheBytes = 0;
                rec.browserCachePct = 0;
              },
              { browserCacheOnly: true }
            );
          }
        }
        if (urlsToEvict.length > 0) {
          await purgeBrowserCacheForUrls(urlsToEvict);
        }
      }
    } catch (_) {}
    capEvictLock = false;

    if (evictedCount > 0) {
      if (onTracksUpdated) await onTracksUpdated();
      if (showToastOnPurge && notify) {
        notify(
          `🧹 URL 缓存超出 ${capMb}MB 上限，已自动释放最早听过的 ${evictedCount} 首旧缓存（释放 ${formatBytes(freedBytes)}，歌单完整保留）`,
          'info'
        );
      }
    }
    return evictedCount;
  }

  /**
   * 按闲置天数自动清理长期未播放的 URL 缓存（默认 15 天），并联动执行容量上限检查
   */
  async function autoPurgeExpiredUrlBrowserCaches(showToastOnPurge = false, onTracksUpdated = null) {
    if (autoPurgeLock) return 0;
    const st = store.getState();
    if (!st.settings || st.settings.enableAutoPurgeUrlCache === false) {
      return enforceUrlBrowserCacheCapacityLimit(showToastOnPurge, onTracksUpdated);
    }
    const limitDays = clampSettingNumber(st.settings.autoPurgeUrlCacheDays, 1, 3650, 15, true);
    const maxIdleMs = limitDays * 86400 * 1000;
    const now = Date.now();

    autoPurgeLock = true;
    let purgedUrlCount = 0;
    let freedBytes = 0;

    try {
      const all = await trackRepo.getAllTracks();
      const byNormUrl = new Map();
      for (let i = 0; i < all.length; i++) {
        const t = all[i];
        if (!isUrlOriginTrack(t)) continue;
        const normU = normalizeAudioUrl(t.url || t.originalUrl || '');
        if (!normU) continue;
        if (!byNormUrl.has(normU)) {
          byNormUrl.set(normU, { normUrl: normU, tracks: [], hasCached: false, latestActivityTs: 0, maxBytes: 0 });
        }
        const grp = byNormUrl.get(normU);
        grp.tracks.push(t);
        if (isBrowserCachedUrlTrack(t)) {
          grp.hasCached = true;
          grp.maxBytes = Math.max(grp.maxBytes, Number(t.browserCacheBytes) || 0);
        }
        const actTs = Math.max(
          Number(t.lastPlayedAt) || 0,
          Number(t.lastSharedUrlPlayedAt) || 0,
          Number(t.lastCachedAt) || 0,
          Number(t.addedAt) || 0
        );
        if (actTs > grp.latestActivityTs) grp.latestActivityTs = actTs;
      }

      const curPlayingNorm =
        st.currentTrack && isUrlOriginTrack(st.currentTrack) && st.isPlaying
          ? normalizeAudioUrl(st.currentTrack.url || st.currentTrack.originalUrl || '')
          : '';

      const urlsToPurge = [];
      for (const grp of byNormUrl.values()) {
        if (curPlayingNorm && grp.normUrl === curPlayingNorm) continue;
        let physicallyCached = grp.hasCached;
        if (!physicallyCached) {
          const idbHit = await idb.getBlobRaw(URL_AUDIO_CACHE_PREFIX + grp.normUrl);
          if (idbHit) {
            physicallyCached = true;
            grp.maxBytes = Math.max(grp.maxBytes, Number(idbHit.size) || 0);
          }
        }
        if (!physicallyCached) continue;
        if (grp.latestActivityTs > 0 && now - grp.latestActivityTs > maxIdleMs) {
          urlsToPurge.push(grp.normUrl);
          purgedUrlCount++;
          freedBytes += grp.maxBytes;
          if (onEvictMemoryBuffer) onEvictMemoryBuffer('', [grp.normUrl]);
          for (let ti = 0; ti < grp.tracks.length; ti++) {
            const trkItem = grp.tracks[ti];
            delete lastBrowserCacheSampleAt[trkItem.id];
            await trackRepo.updateTrackMeta(
              trkItem.id,
              (rec) => {
                rec.autoCached = false;
                delete rec.corsStreamOnly;
                rec.browserCached = false;
                rec.browserCacheBytes = 0;
                rec.browserCachePct = 0;
              },
              { browserCacheOnly: true }
            );
          }
        }
      }

      if (urlsToPurge.length > 0) {
        await purgeBrowserCacheForUrls(urlsToPurge);
      }
    } catch (_) {}
    autoPurgeLock = false;

    if (purgedUrlCount > 0) {
      if (onTracksUpdated) await onTracksUpdated();
      if (showToastOnPurge && notify) {
        notify(
          `🧹 已自动清理 ${purgedUrlCount} 首超过 ${limitDays} 天未播放的 URL 浏览器缓存（释放 ${formatBytes(freedBytes)}，歌单完整保留）`,
          'info'
        );
      }
    }
    const capPurged = await enforceUrlBrowserCacheCapacityLimit(showToastOnPurge, onTracksUpdated);
    return purgedUrlCount + capPurged;
  }

  return {
    readCachedUrlAudioBlob,
    writeCachedUrlAudioBlob,
    purgeBrowserCacheForUrls,
    markTrackBrowserCachedBytes,
    recordBrowserStreamCacheProgress,
    enforceUrlBrowserCacheCapacityLimit,
    autoPurgeExpiredUrlBrowserCaches
  };
}
