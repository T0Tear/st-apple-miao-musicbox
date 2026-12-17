/**
 * @module src/domain/library-service
 * @layer Domain Services (Layer 3B)
 * @responsibility 曲库核心业务编排：有效播放池与多模式排序、本地/外链批量导入（含 Bug 5 inspectCharOverride 目标作用域修复）、
 *   收藏至全局、单曲直链下载、单曲/分类/本地导入批量清理、孤儿角色歌单重绑定
 * @dependencies ../core/constants.js, ../core/utils.js, ../security/url-normalizer.js, ../security/url-policy-guard.js,
 *   ../storage/tavern-disk-store.js, ../storage/folder-repository.js, ../storage/track-repository.js
 * @publicExports resolveActiveTargetScope, sortTracksListByMode, parseBatchUrlInput, createLibraryService
 */

import {
  SETTING_KEYS,
  BUILTIN_FOLDERS,
  LEGACY_BUILTIN_REMAP,
  CHAR_SORT_MODES,
  GLOBAL_CHAR_FAV_FOLDER_ID,
  GLOBAL_CHAR_FAV_FOLDER_LABEL,
  MAX_IMPORT_AUDIO_BYTES,
  MAX_LOCAL_DIRECT_UPLOAD_BYTES
} from '../core/constants.js?v=1.1.1';
import {
  isUnsafeObjKey,
  sanitizeScopedFolderId,
  sanitizeBuiltinOverridesMap,
  cleanTrackTitle,
  extractTitleFromUrl,
  guessFolderIdFromFilename,
  resolveFolderIdByText,
  guessExtFromMimeOrName,
  sanitizeDownloadFileName,
  formatBytes,
  compareTextByInitialAndPinyin,
  getTrackCollectOrAddTimestamp
} from '../core/utils.js?v=1.1.1';
import { normalizeAudioUrl } from '../security/url-normalizer.js?v=1.1.1';
import {
  isValidAudioUrl,
  classifyCardShareAudioUrl,
  isTrustedPublicCardAudioUrl
} from '../security/url-policy-guard.js?v=1.1.1';
import {
  readBlobAsArrayBuffer,
  getSafeCanonicalDiskFileName,
  getSafeCanonicalDiskPath,
  getPackTavernDiskPath,
  isUrlOriginTrack,
  isTrueLocalOriginalLinkTrack,
  isBrowserCachedUrlTrack,
  getLocalRefKeyForTrack,
  getSharedBlobKeyForTrack
} from '../storage/tavern-disk-store.js?v=1.1.1';
import {
  buildFolderContentSignature,
  getFoldersVisibleForScope
} from '../storage/folder-repository.js?v=1.1.1';
import { mergeTrackPlayCountersLosslessSync } from '../storage/track-repository.js?v=1.1.1';

/**
 * 【Bug 5 关键修复】统一解析当前曲库操作的作用域目标：
 * 当用户从「缓存页 -> 曲库编辑」跳转到非当前聊天的角色卡（`state.inspectCharOverride`）时，
 * 本地导入、URL 导入、新建分类与编辑列表全部精准作用于当前正在检视的目标角色卡，绝不误写到后台聊天角色。
 */
export function resolveActiveTargetScope(st) {
  if (!st || st.viewScopeKey === '__GLOBAL__') {
    return { isGlobal: true, key: '__GLOBAL__', name: '全局音乐：通用', isCharacter: false };
  }
  const activeChar =
    st.inspectCharOverride && st.inspectCharOverride.key && st.inspectCharOverride.key !== '__GLOBAL__'
      ? st.inspectCharOverride
      : st.currentChar;
  if (!activeChar || !activeChar.isCharacter || !activeChar.key || activeChar.key === '__GLOBAL__') {
    return { isGlobal: true, key: '__GLOBAL__', name: '全局音乐：通用', isCharacter: false };
  }
  return {
    isGlobal: false,
    key: activeChar.key,
    name: activeChar.name || activeChar.key,
    avatar: activeChar.avatar || '',
    isCharacter: true
  };
}

export function sortTracksListByMode(tracks, mode, visibleFoldersOpt = []) {
  if (!Array.isArray(tracks) || tracks.length <= 1) {
    return Array.isArray(tracks) ? tracks.slice() : [];
  }
  const arr = tracks.slice();
  const byDefaultOrder = (a, b) => (Number(a.order) || 0) - (Number(b.order) || 0);

  if (mode === 'default') return arr.sort(byDefaultOrder);

  if (mode === 'char_card') {
    return arr.sort((a, b) => {
      const ca = String(a.favFromCharName || '').trim();
      const cb = String(b.favFromCharName || '').trim();
      if (Boolean(ca) !== Boolean(cb)) return ca ? -1 : 1;
      if (ca && cb && ca !== cb) {
        const cmp = compareTextByInitialAndPinyin(ca, cb);
        if (cmp !== 0) return cmp;
      }
      if (!ca && !cb) {
        const ma = String(a.mood || 'default');
        const mb = String(b.mood || 'default');
        if (ma !== mb) return ma < mb ? -1 : 1;
      }
      return byDefaultOrder(a, b);
    });
  }

  if (mode === 'play_desc') {
    return arr.sort((a, b) => {
      const diff = (Number(b.playCount) || 0) - (Number(a.playCount) || 0);
      if (diff !== 0) return diff;
      const lDiff = (Number(b.lastPlayedAt) || 0) - (Number(a.lastPlayedAt) || 0);
      if (lDiff !== 0) return lDiff;
      return byDefaultOrder(a, b);
    });
  }

  if (mode === 'play_asc') {
    return arr.sort((a, b) => {
      const diff = (Number(a.playCount) || 0) - (Number(b.playCount) || 0);
      return diff !== 0 ? diff : byDefaultOrder(a, b);
    });
  }

  if (mode === 'recent_play') {
    return arr.sort((a, b) => {
      const ta = Number(a.lastPlayedAt) || Number(a.lastSharedUrlPlayedAt) || 0;
      const tb = Number(b.lastPlayedAt) || Number(b.lastSharedUrlPlayedAt) || 0;
      if (tb !== ta) return tb - ta;
      return byDefaultOrder(a, b);
    });
  }

  if (mode === 'time_desc') {
    return arr.sort((a, b) => {
      const diff = getTrackCollectOrAddTimestamp(b) - getTrackCollectOrAddTimestamp(a);
      return diff !== 0 ? diff : (Number(b.order) || 0) - (Number(a.order) || 0);
    });
  }

  if (mode === 'time_asc') {
    return arr.sort((a, b) => {
      const diff = getTrackCollectOrAddTimestamp(a) - getTrackCollectOrAddTimestamp(b);
      return diff !== 0 ? diff : byDefaultOrder(a, b);
    });
  }

  if (mode === 'category') {
    const idxMap = Object.create(null);
    (visibleFoldersOpt || []).forEach((f, idx) => {
      if (f && f.id) idxMap[f.id] = idx;
    });
    return arr.sort((a, b) => {
      const ma = a.mood || 'default';
      const mb = b.mood || 'default';
      const ia = Object.prototype.hasOwnProperty.call(idxMap, ma) ? idxMap[ma] : 9999;
      const ib = Object.prototype.hasOwnProperty.call(idxMap, mb) ? idxMap[mb] : 9999;
      if (ia !== ib) return ia - ib;
      if (ma !== mb) return ma < mb ? -1 : 1;
      return byDefaultOrder(a, b);
    });
  }

  return arr.sort(byDefaultOrder);
}

export function parseBatchUrlInput(rawText, singleTitle, defaultFolderId, visibleFolders = []) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^#|^\/\//.test(l));

  const results = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let title = '';
    let folderId = '';
    let rawUrl = '';

    if (line.includes('|')) {
      const parts = line
        .split('|')
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.length >= 3) {
        title = parts[0];
        folderId = resolveFolderIdByText(parts[1], visibleFolders) || '';
        rawUrl = parts.slice(2).join('|');
      } else if (parts.length === 2) {
        if (isValidAudioUrl(normalizeAudioUrl(parts[0]), true) && !isValidAudioUrl(normalizeAudioUrl(parts[1]), true)) {
          rawUrl = parts[0];
          title = parts[1];
        } else {
          title = parts[0];
          rawUrl = parts[1];
        }
      } else if (parts.length === 1) {
        rawUrl = parts[0];
      }
    } else {
      rawUrl = line;
    }

    const normUrl = normalizeAudioUrl(rawUrl);
    if (!isValidAudioUrl(normUrl, true)) continue;

    if (!title && lines.length === 1 && singleTitle && singleTitle.trim()) {
      title = singleTitle.trim();
    }
    if (!title) {
      title = extractTitleFromUrl(normUrl, results.length + 1);
    }

    const finalFolder =
      folderId ||
      (defaultFolderId && defaultFolderId !== 'auto' ? defaultFolderId : '') ||
      guessFolderIdFromFilename(`${title} ${normUrl}`, visibleFolders);

    const matchedFolder = visibleFolders.find((f) => f.id === finalFolder);
    const fallbackFid = (visibleFolders[0] && visibleFolders[0].id) || 'default';
    results.push({
      title,
      mood: matchedFolder ? matchedFolder.id : fallbackFid,
      url: normUrl
    });
  }
  return results;
}

export function createLibraryService({
  store,
  trackRepo,
  folderRepo,
  diskStore,
  urlCacheManager,
  audioFetcher,
  notify,
  resolveLiveCharCardDisplayName,
  collectAliveCharKeySet,
  getCurrentCharacterInfo,
  onSyncAiDirectorPrompt,
  onPlayTrack,
  onHandleActiveTracksDeleted,
  onEvictMemoryBuffer,
  onPrefetchUrlTracks,
  onImportJsonMusicPackFile,
  fetchFn: customFetchFn
}) {
  const fetchFn = typeof customFetchFn === 'function'
    ? customFetchFn
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  let purgingDeletedCharsLock = false;

  async function materializePersistentAudioBlob(fileOrBlob, mime) {
    if (!fileOrBlob) return null;
    try {
      const ab = await readBlobAsArrayBuffer(fileOrBlob);
      if (ab && ab.byteLength > 0 && typeof Blob === 'function') {
        return new Blob([ab], { type: mime || fileOrBlob.type || 'audio/mpeg' });
      }
    } catch (_) {}
    return fileOrBlob;
  }

  function buildFoldersForScopeSync(scopeKey) {
    const st = store.getState();
    const effScope = !scopeKey || isUnsafeObjKey(scopeKey) ? '__GLOBAL__' : scopeKey;
    const delMap = st.deletedBuiltinsMap || {};
    const deletedSet = new Set(Array.isArray(delMap[effScope]) ? delMap[effScope] : []);
    const scopeOv = (st.scopedBuiltinOverridesMap && st.scopedBuiltinOverridesMap[effScope]) || {};
    const builtins = BUILTIN_FOLDERS.filter((bf) => !deletedSet.has(bf.id)).map((bf) => {
      const ov = Object.prototype.hasOwnProperty.call(scopeOv, bf.id) ? scopeOv[bf.id] : null;
      return ov
        ? Object.assign({}, bf, sanitizeBuiltinOverridesMap({ [bf.id]: ov })[bf.id] || {}, { id: bf.id, builtin: true })
        : Object.assign({}, bf);
    });
    const customs =
      Array.isArray(st.customFoldersRaw) && st.customFoldersRaw.length > 0
        ? st.customFoldersRaw
        : (st.allFolders || []).filter((f) => f && !f.builtin);
    return builtins.concat(customs);
  }

  function sortGlobalTracksList(tracks, visibleFoldersOpt) {
    const mode = (store.getState().settings && store.getState().settings.globalSortMode) || 'default';
    return sortTracksListByMode(tracks, mode, visibleFoldersOpt);
  }

  function sortCharTracksList(tracks, visibleFoldersOpt) {
    const rawMode = (store.getState().settings && store.getState().settings.charSortMode) || 'default';
    const validMode = CHAR_SORT_MODES.some((m) => m.id === rawMode) ? rawMode : 'default';
    return sortTracksListByMode(tracks, validMode, visibleFoldersOpt);
  }

  function computeEffectivePoolFromList(allTracks) {
    const st = store.getState();
    const list = Array.isArray(allTracks) ? allTracks : [];
    const charInfo = st.currentChar || { key: '__GLOBAL__', name: '', isCharacter: false };
    let charTracks = [];

    if (charInfo.key !== '__GLOBAL__') {
      charTracks = list.filter((t) => t.charKey === charInfo.key);
      if (charTracks.length === 0 && charInfo.name) {
        charTracks = list.filter((t) => t.charName && t.charName === charInfo.name && t.charKey !== '__GLOBAL__');
      }
      if (charTracks.length > 1) {
        const charFolders = getFoldersVisibleForScope(
          buildFoldersForScopeSync(charInfo.key),
          charInfo.key,
          st.charBoundFoldersMap,
          charTracks
        );
        charTracks = sortCharTracksList(charTracks, charFolders);
      }
    }

    const globalRaw = list.filter((t) => t.charKey === '__GLOBAL__');
    const globalFolders = getFoldersVisibleForScope(
      buildFoldersForScopeSync('__GLOBAL__'),
      '__GLOBAL__',
      st.charBoundFoldersMap,
      globalRaw
    );
    const globalTracks = sortGlobalTracksList(globalRaw, globalFolders);

    const useExplicitGlobalPool =
      st.activePlayScopeKey === '__GLOBAL__' ||
      (!st.currentTrack && st.viewScopeKey === '__GLOBAL__');

    if (useExplicitGlobalPool && globalTracks.length > 0) {
      if (charTracks.length > 0 && st.settings.includeGlobalFoldersInChar) {
        return globalTracks.concat(charTracks);
      }
      return globalTracks;
    }
    if (charTracks.length > 0) {
      if (st.settings.includeGlobalFoldersInChar && globalTracks.length > 0) {
        return charTracks.concat(globalTracks);
      }
      return charTracks;
    }
    if (st.settings.fallbackToGlobal) {
      return globalTracks;
    }
    return [];
  }

  function getEffectiveBgmPoolSync() {
    return computeEffectivePoolFromList(store.getState().allTracksCache || []);
  }

  async function getEffectiveBgmPool() {
    const all = await trackRepo.getAllTracks();
    store.setState({ allTracksCache: all }, 'library:cache_sync');
    return computeEffectivePoolFromList(all);
  }

  async function getCharacterPrimaryOrFallbackTracks() {
    const st = store.getState();
    const charInfo = st.currentChar;
    if (charInfo && charInfo.key !== '__GLOBAL__') {
      const ct = await trackRepo.getTracksByChar(charInfo.key, charInfo.name);
      if (ct.length > 0) return ct;
    }
    if (st.settings.fallbackToGlobal) {
      return trackRepo.getTracksByChar('__GLOBAL__');
    }
    return [];
  }

  async function reloadViewTracks() {
    const st = store.getState();
    const target = resolveActiveTargetScope(st);
    const [folderCfg, rawAll, blobSizeMap] = await Promise.all([
      folderRepo.loadFolderConfigState(target.key),
      trackRepo.getAllTracks(),
      trackRepo.getAllNonUrlBlobIdsMap()
    ]);

    const exact = rawAll.filter((t) => t.charKey === target.key);
    const viewTracks =
      exact.length > 0 || !target.name || target.key === '__GLOBAL__'
        ? exact
        : rawAll.filter((t) => t.charName && t.charName === target.name && t.charKey !== '__GLOBAL__');

    store.setState({
      allFolders: folderCfg.allFolders,
      charBoundFoldersMap: folderCfg.charBoundFoldersAll,
      scopedBuiltinOverridesMap: folderCfg.scopedOverridesAll,
      deletedBuiltinsMap: folderCfg.deletedBuiltinsAll,
      customFoldersRaw: folderCfg.customs,
      allTracksCache: rawAll,
      blobSizeMap,
      tracks: viewTracks
    }, 'library:reload');

    return viewTracks;
  }

  async function importLocalAudioFiles(fileEntries) {
    if (!fileEntries || fileEntries.length === 0) return 0;
    const st = store.getState();
    const target = resolveActiveTargetScope(st);
    const bindKey = target.key;
    const bindName = target.name;
    const existing = await trackRepo.getTracksByChar(bindKey, target.isGlobal ? '' : bindName);
    const visibleFolders = getFoldersVisibleForScope(st.allFolders, bindKey, st.charBoundFoldersMap, existing);
    const allTracksSnapshot = await trackRepo.getAllTracks();

    let addedLocalRef = 0;
    let relinkedLocalRef = 0;
    let fallbackBrowserOnlyCount = 0;
    let firstRelinkedTrackId = '';
    let packImported = 0;

    for (let i = 0; i < fileEntries.length; i++) {
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
      const rawEntry = fileEntries[i];
      if (!rawEntry) continue;
      const fileHandle =
        rawEntry.handle && typeof rawEntry.handle.getFile === 'function'
          ? rawEntry.handle
          : typeof rawEntry.getFile === 'function'
          ? rawEntry
          : null;
      const file = rawEntry.file ? rawEntry.file : fileHandle ? await fileHandle.getFile() : rawEntry;
      if (!file || !file.name) continue;

      if (/\.json$/i.test(file.name) && onImportJsonMusicPackFile) {
        const count = await onImportJsonMusicPackFile(file, 'keep');
        packImported += count;
        continue;
      }

      if (Number(file.size) > MAX_LOCAL_DIRECT_UPLOAD_BYTES) {
        if (notify) {
          notify(
            `文件「${file.name}」体积（${formatBytes(file.size)}）超过本地单曲 120MB 安全上限，已自动跳过以防浏览器内存溢出`,
            'warning'
          );
        }
        continue;
      }

      const title = cleanTrackTitle(file.name);
      const normPickName = String(file.name).trim().toLowerCase();
      const normPickTitle = String(title).trim().toLowerCase();

      const matchMissingFn = (cand) => {
        if (!cand || !isTrueLocalOriginalLinkTrack(cand)) return false;
        const hasDisk = Boolean(getPackTavernDiskPath(cand)) && !diskStore.isLocalTrackMarkedMissing(cand);
        if (hasDisk) return false;
        const candFn = String(cand.localFileName || '').trim().toLowerCase();
        const candTitle = String(cand.title || '').trim().toLowerCase();
        if (candFn && candFn === normPickName) return true;
        return Boolean(candTitle && candTitle === normPickTitle);
      };

      const existingMissing = existing.find(matchMissingFn) || allTracksSnapshot.find(matchMissingFn);
      if (existingMissing) {
        const refKey = getLocalRefKeyForTrack(existingMissing);
        const mime = file.type || existingMissing.mime || 'audio/mpeg';
        const upRes = await diskStore.uploadLocalAudio(refKey, file, mime, file.name);
        const fSize = Number(file.size) || existingMissing.size || 0;
        let fallbackBlobToCommit = null;
        if (!upRes.ok) {
          fallbackBrowserOnlyCount++;
          const safeBlob = await materializePersistentAudioBlob(file, mime);
          fallbackBlobToCommit = safeBlob || file;
        }
        await trackRepo.mutateTracksAtomic(
          ({ allTracks, updateTrack, putBlob, deleteBlob }) => {
            if (upRes.ok) {
              deleteBlob(refKey);
            } else if (fallbackBlobToCommit) {
              putBlob(refKey, fallbackBlobToCommit, mime);
            }
            for (let si = 0; si < allTracks.length; si++) {
              const sib = allTracks[si];
              if (sib && isTrueLocalOriginalLinkTrack(sib) && getLocalRefKeyForTrack(sib) === refKey) {
                updateTrack(sib.id, (rec) => {
                  rec.hasFileHandle = false;
                  rec.localFileName = String(file.name).slice(0, 180);
                  if (file.webkitRelativePath) rec.localRelPath = String(file.webkitRelativePath).slice(0, 260);
                  if (upRes.ok) {
                    rec.serverFileName = upRes.serverFileName;
                    rec.serverPath = upRes.serverPath;
                  }
                  rec.size = fSize;
                  rec.mime = mime;
                });
              }
            }
          },
          { includeBlobs: true }
        );
        diskStore.removeLiveSessionRef(refKey);
        diskStore.setLocalTrackMissing(refKey, false);
        if (!upRes.ok && fallbackBlobToCommit) {
          diskStore.registerLiveSessionFile(refKey, fallbackBlobToCommit);
        }
        if (onEvictMemoryBuffer) {
          onEvictMemoryBuffer(existingMissing.id, upRes.serverPath ? [upRes.serverPath] : []);
        }
        if (!firstRelinkedTrackId) firstRelinkedTrackId = existingMissing.id;
        relinkedLocalRef++;
        continue;
      }

      const chosenFolderId =
        st.selectedFolderFilter && st.selectedFolderFilter !== '__ALL__'
          ? st.selectedFolderFilter
          : guessFolderIdFromFilename(file.name, visibleFolders);
      const fMeta = visibleFolders.find((f) => f.id === chosenFolderId) || visibleFolders[0] || BUILTIN_FOLDERS[0];

      const trackId = `loc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}_${i}`;
      const mime = file.type || 'audio/mpeg';
      const upRes = await diskStore.uploadLocalAudio(trackId, file, mime, file.name);
      const meta = {
        id: trackId,
        layer: 'bgm',
        originType: 'local',
        sourceType: 'local_file',
        localFileName: String(file.name).slice(0, 180),
        localRelPath: String(file.webkitRelativePath || '').slice(0, 260),
        hasFileHandle: false,
        serverFileName: upRes.ok ? upRes.serverFileName : '',
        serverPath: upRes.ok ? upRes.serverPath : '',
        url: '',
        charKey: bindKey,
        charName: bindName,
        title,
        mood: fMeta.id,
        keywords: fMeta.keywords || '',
        sceneRule: '',
        gainPct: 100,
        startSec: 0,
        isDefault: false,
        mime,
        size: Number(file.size) || 0,
        order: existing.length + addedLocalRef,
        addedAt: Date.now() + i,
        playCount: 0
      };

      let newFallbackBlob = null;
      if (!upRes.ok) {
        fallbackBrowserOnlyCount++;
        const safeBlob = await materializePersistentAudioBlob(file, mime);
        newFallbackBlob = safeBlob || file;
      }
      await trackRepo.saveTrackMeta(meta, {
        creationSource: 'LOCAL_USER_CREATED',
        putBlob: !upRes.ok && newFallbackBlob ? { key: trackId, blob: newFallbackBlob, mime } : undefined
      });
      diskStore.setLocalTrackMissing(trackId, false);
      if (!upRes.ok && newFallbackBlob) {
        diskStore.registerLiveSessionFile(trackId, newFallbackBlob);
      }
      addedLocalRef++;
    }

    await reloadViewTracks();
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);

    if (addedLocalRef > 0 || relinkedLocalRef > 0) {
      if (notify) {
        if (fallbackBrowserOnlyCount > 0) {
          notify(
            `已导入 ${addedLocalRef + relinkedLocalRef} 首本地音乐（其中 ${fallbackBrowserOnlyCount} 首暂未写入酒馆 user/files/，已暂存本机缓存并将自动重试同步）`,
            'warning'
          );
        } else if (addedLocalRef > 0 && relinkedLocalRef > 0) {
          notify(`成功导入 ${addedLocalRef} 首新歌并补齐 ${relinkedLocalRef} 首本地音乐至酒馆目录（0 浏览器缓存）`, 'success');
        } else if (relinkedLocalRef > 0) {
          notify(`✅ 已将 ${relinkedLocalRef} 首本地音乐存入酒馆目录并恢复关联（原歌单配置完整保留）`, 'success');
        } else {
          notify(`成功导入 ${addedLocalRef} 首本地音乐到「${bindName}」（已存入酒馆本地目录 user/files/，全浏览器互通）`, 'success');
        }
      }
      if (!store.getState().isPlaying && pool.length > 0 && onPlayTrack) {
        const relinkedTrk = firstRelinkedTrackId
          ? pool.find((t) => t.id === firstRelinkedTrackId) || store.getState().tracks.find((t) => t.id === firstRelinkedTrackId)
          : null;
        const def = relinkedTrk || pool.find((t) => t.isDefault) || pool[0];
        if (def) await onPlayTrack(def, relinkedTrk ? '恢复本地播放' : '导入试听', { forceReplay: true, _forceFreshLoad: true });
      }
    }
    if (packImported > 0 && notify) {
      notify(`成功从音乐包导入 ${packImported} 首曲目`, 'success');
    }
    return addedLocalRef + relinkedLocalRef + packImported;
  }

  async function replaceSingleLocalTrackFile(trackId, file) {
    if (!trackId || !file) return false;
    if (Number(file.size) > MAX_LOCAL_DIRECT_UPLOAD_BYTES) {
      if (notify) {
        notify(
          `文件「${file.name}」体积（${formatBytes(file.size)}）超过本地单曲 120MB 安全上限，已取消替换`,
          'warning'
        );
      }
      return false;
    }
    const all = await trackRepo.getAllTracks();
    const trk = all.find((t) => t && t.id === trackId);
    if (!trk || isUrlOriginTrack(trk)) return false;

    const refKey = getLocalRefKeyForTrack(trk, trackId);
    const prevDiskFn = getSafeCanonicalDiskFileName(trk);
    const prevDiskPath = getSafeCanonicalDiskPath(trk);
    const newUploadId = `${trackId}_${Date.now().toString(36)}`;
    const mime = file.type || trk.mime || 'audio/mpeg';
    const upRes = await diskStore.uploadLocalAudio(newUploadId, file, mime, file.name);
    const fSize = Number(file.size) || trk.size || 0;

    if (upRes.ok) {
      await trackRepo.mutateTracksAtomic(
        ({ allTracks, updateTrack, deleteBlob }) => {
          deleteBlob(refKey);
          if (trackId !== refKey) deleteBlob(trackId);
          for (let si = 0; si < allTracks.length; si++) {
            const sib = allTracks[si];
            const sharesOld =
              sib &&
              !isUrlOriginTrack(sib) &&
              (sib.id === trackId ||
                (isTrueLocalOriginalLinkTrack(sib) && getLocalRefKeyForTrack(sib) === refKey) ||
                (prevDiskPath && getSafeCanonicalDiskPath(sib) === prevDiskPath));
            if (sharesOld) {
              updateTrack(sib.id, (rec) => {
                rec.originType = 'local';
                rec.sourceType = 'local_file';
                rec.hasFileHandle = false;
                rec.localFileName = String(file.name).slice(0, 180);
                if (file.webkitRelativePath) rec.localRelPath = String(file.webkitRelativePath).slice(0, 260);
                rec.serverFileName = upRes.serverFileName;
                rec.serverPath = upRes.serverPath;
                rec.size = fSize;
                rec.mime = mime;
              });
            }
          }
        },
        { includeBlobs: true }
      );
      diskStore.removeLiveSessionRef(refKey);
      diskStore.setLocalTrackMissing(refKey, false);
      if (typeof diskStore.clearLocalTrackPlayFailureReason === 'function') {
        diskStore.clearLocalTrackPlayFailureReason(trk);
      }
      if (prevDiskFn && prevDiskFn !== upRes.serverFileName) {
        await diskStore.deleteDiskAudioByName(prevDiskFn);
      }
      if (onEvictMemoryBuffer) {
        onEvictMemoryBuffer(trackId, prevDiskPath ? [prevDiskPath, upRes.serverPath] : [upRes.serverPath]);
      }
    } else {
      const safeBlob = await materializePersistentAudioBlob(file, mime);
      const fallbackBlob = safeBlob || file;
      await trackRepo.mutateTracksAtomic(
        ({ updateTrack, putBlob }) => {
          putBlob(refKey, fallbackBlob, mime);
          updateTrack(trackId, (rec) => {
            rec.localFileName = String(file.name).slice(0, 180);
            rec.size = fSize;
            rec.mime = mime;
          });
        },
        { includeBlobs: true }
      );
      diskStore.registerLiveSessionFile(refKey, fallbackBlob);
      if (typeof diskStore.clearLocalTrackPlayFailureReason === 'function') {
        diskStore.clearLocalTrackPlayFailureReason(trk);
      }
      if (onEvictMemoryBuffer) onEvictMemoryBuffer(trackId, []);
    }

    await reloadViewTracks();
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);

    const st = store.getState();
    if (st.currentTrack && st.currentTrack.id === trackId) {
      const refreshed = (st.allTracksCache || []).find((t) => t && t.id === trackId);
      if (refreshed) {
        store.setState({ currentTrack: refreshed }, 'library:replaced_local');
        if (st.isPlaying && onPlayTrack) {
          await onPlayTrack(refreshed, '更换本地音频', { forceReplay: true, inPlace: true, _forceFreshLoad: true });
        }
      }
    }
    return true;
  }

  async function addExternalUrlTracks(rawText, singleTitle = '', defaultMood = 'auto', opts = {}) {
    const st = store.getState();
    const target = resolveActiveTargetScope(st);
    const bindKey = target.key;
    const bindName = target.name;
    const curScopeTracks = await trackRepo.getTracksByChar(bindKey, target.isGlobal ? '' : bindName);
    const visibleFolders = getFoldersVisibleForScope(st.allFolders, bindKey, st.charBoundFoldersMap, curScopeTracks);

    const fallbackMood =
      defaultMood && defaultMood !== 'auto'
        ? defaultMood
        : st.selectedFolderFilter && st.selectedFolderFilter !== '__ALL__'
        ? st.selectedFolderFilter
        : 'auto';

    const parsed = parseBatchUrlInput(rawText, singleTitle, fallbackMood, visibleFolders);
    if (parsed.length === 0) {
      if (notify) notify('未识别到有效的音频直链 URL（需以 https://、http:// 或 / 开头）', 'warning');
      return 0;
    }

    const baseAddedTs = Date.now();
    const newlyCreatedTracks = [];
    await trackRepo.mutateTracksAtomic(({ upsertTrack }) => {
      for (let i = 0; i < parsed.length; i++) {
        const item = parsed[i];
        const fMeta = visibleFolders.find((f) => f.id === item.mood) || visibleFolders[0] || BUILTIN_FOLDERS[0];
        const trackId = `trk_url_${baseAddedTs}_${Math.random().toString(36).slice(2, 8)}_${i}`;
        const meta = {
          id: trackId,
          layer: 'bgm',
          originType: 'url',
          originalUrl: item.url,
          sourceType: 'url',
          serverFileName: '',
          serverPath: '',
          url: item.url,
          charKey: bindKey,
          charName: bindName,
          title: item.title,
          mood: fMeta.id,
          keywords: fMeta.keywords || '',
          sceneRule: '',
          gainPct: 100,
          startSec: 0,
          isDefault: false,
          mime: 'audio/mpeg',
          size: 0,
          order: curScopeTracks.length + i,
          addedAt: baseAddedTs + i,
          playCount: 0
        };
        upsertTrack(meta, 'LOCAL_USER_CREATED');
        newlyCreatedTracks.push(meta);
      }
    });

    const nextFilter =
      fallbackMood && fallbackMood !== 'auto' && st.selectedFolderFilter !== '__ALL__' && st.selectedFolderFilter !== fallbackMood
        ? fallbackMood
        : st.selectedFolderFilter;

    store.setState({
      selectedFolderFilter: nextFilter,
      urlDrawerOpen: false,
      urlNewFolderOpen: false,
      urlDraftTitle: '',
      urlDraftText: ''
    }, 'library:url_imported');

    await reloadViewTracks();
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);

    if (notify) notify(`成功添加 ${parsed.length} 首外链音乐（听第一遍自动缓存，第二遍起免流量）`, 'success');
    const fromUiImport = Boolean(opts && opts.fromUiImport);
    if (!store.getState().isPlaying && pool.length > 0 && onPlayTrack) {
      const def = pool.find((t) => t.isDefault) || pool[0];
      if (fromUiImport) {
        Promise.resolve(onPlayTrack(def, '外链试听')).catch(() => {});
        if (onPrefetchUrlTracks) {
          const restNew = newlyCreatedTracks.filter((t) => !def || t.id !== def.id);
          if (restNew.length > 0) {
            Promise.resolve(onPrefetchUrlTracks(restNew)).catch(() => {});
          }
        }
      } else {
        await onPlayTrack(def, '外链试听');
      }
    } else if (fromUiImport && onPrefetchUrlTracks && newlyCreatedTracks.length > 0) {
      Promise.resolve(onPrefetchUrlTracks(newlyCreatedTracks)).catch(() => {});
    }
    return parsed.length;
  }

  function doesTracksShareUnderlyingAudioSource(a, b) {
    if (!a || !b) return false;
    const aOrigin = a.favOriginTrackId || a.collectedFromTrackId || '';
    const bOrigin = b.favOriginTrackId || b.collectedFromTrackId || '';
    if ((aOrigin && (aOrigin === b.id || (bOrigin && aOrigin === bOrigin))) || (bOrigin && bOrigin === a.id)) {
      return true;
    }
    const normA = normalizeAudioUrl(a.url || a.originalUrl || '');
    const normB = normalizeAudioUrl(b.url || b.originalUrl || '');
    if (normA && normB && normA === normB) return true;
    const fnA = getSafeCanonicalDiskFileName(a) || a.serverFileName || '';
    const fnB = getSafeCanonicalDiskFileName(b) || b.serverFileName || '';
    if (fnA && fnB && fnA === fnB) return true;
    const pathA = getPackTavernDiskPath(a) || a.serverPath || '';
    const pathB = getPackTavernDiskPath(b) || b.serverPath || '';
    if (pathA && pathB && pathA === pathB) return true;
    if (isTrueLocalOriginalLinkTrack(a) && isTrueLocalOriginalLinkTrack(b)) {
      const refA = getLocalRefKeyForTrack(a);
      const refB = getLocalRefKeyForTrack(b);
      if (refA && refB && refA === refB) return true;
    } else if (!isUrlOriginTrack(a) && !isUrlOriginTrack(b) && !isTrueLocalOriginalLinkTrack(a) && !isTrueLocalOriginalLinkTrack(b)) {
      const blobA = getSharedBlobKeyForTrack(a);
      const blobB = getSharedBlobKeyForTrack(b);
      if (blobA && blobB && blobA === blobB) return true;
    }
    return false;
  }

  function doesGlobalTrackMatchCharacterTrack(gt, track) {
    if (!gt || gt.charKey !== '__GLOBAL__' || !track || track.charKey === '__GLOBAL__') return false;
    return doesTracksShareUnderlyingAudioSource(gt, track);
  }

  function isTrackCollectedInGlobalSync(track) {
    if (!track || track.charKey === '__GLOBAL__') return false;
    const all = store.getState().allTracksCache || [];
    return all.some((gt) => doesGlobalTrackMatchCharacterTrack(gt, track));
  }

  function resolveActiveSingleCharacterTargetSync(stateSnap) {
    const st = stateSnap || store.getState();
    if (
      st.inspectCharOverride &&
      st.inspectCharOverride.isCharacter &&
      st.inspectCharOverride.key &&
      st.inspectCharOverride.key !== '__GLOBAL__' &&
      !String(st.inspectCharOverride.key).startsWith('group::')
    ) {
      return st.inspectCharOverride;
    }
    if (
      st.currentChar &&
      st.currentChar.isCharacter &&
      st.currentChar.key &&
      st.currentChar.key !== '__GLOBAL__' &&
      !String(st.currentChar.key).startsWith('group::')
    ) {
      return st.currentChar;
    }
    return null;
  }

  function findCharacterTrackMatchingGlobalSync(globalTrack, targetCharKey = '') {
    if (!globalTrack || (globalTrack.charKey && globalTrack.charKey !== '__GLOBAL__')) return null;
    const st = store.getState();
    const effCharKey =
      targetCharKey ||
      (resolveActiveSingleCharacterTargetSync(st) && resolveActiveSingleCharacterTargetSync(st).key) ||
      '';
    if (!effCharKey || effCharKey === '__GLOBAL__') return null;
    const all = st.allTracksCache || [];
    return (
      all.find((ct) => ct && ct.charKey === effCharKey && doesTracksShareUnderlyingAudioSource(ct, globalTrack)) ||
      null
    );
  }

  async function addGlobalTrackToCharacter(globalTrackId, targetFolderId = 'default') {
    const st = store.getState();
    const trk =
      (st.tracks || []).find((t) => t && t.id === globalTrackId) ||
      (st.allTracksCache || []).find((t) => t && t.id === globalTrackId);
    if (!trk || (trk.charKey && trk.charKey !== '__GLOBAL__')) {
      return { ok: false, reason: 'not_found' };
    }

    const targetChar = resolveActiveSingleCharacterTargetSync(st);
    if (!targetChar) {
      if (notify) notify('请先打开一张单人角色卡的聊天窗口，再将全局歌曲加入该角色音乐', 'warning');
      return { ok: false, reason: 'no_character' };
    }

    const all = await trackRepo.getAllTracks();
    const charTracks = all.filter((ct) => ct && ct.charKey === targetChar.key);
    const allowedCharFolders = getFoldersVisibleForScope(
      buildFoldersForScopeSync(targetChar.key),
      targetChar.key,
      st.charBoundFoldersMap,
      charTracks
    );
    const chosenFolder =
      allowedCharFolders.find((f) => f && f.id === targetFolderId) ||
      allowedCharFolders[0] ||
      BUILTIN_FOLDERS[0];

    const charDisplayName = resolveLiveCharCardDisplayName
      ? resolveLiveCharCardDisplayName(targetChar.key, targetChar.name)
      : targetChar.name || '当前角色';

    const existingCharTrk = charTracks.find((ct) => doesTracksShareUnderlyingAudioSource(ct, trk));
    if (existingCharTrk) {
      if ((existingCharTrk.mood || 'default') === chosenFolder.id) {
        if (notify) {
          notify(`「${trk.title || '该歌曲'}」已在「${charDisplayName} → ${chosenFolder.label}」中，无需重复添加`, 'info');
        }
        return { ok: true, action: 'already_in_folder', trackId: existingCharTrk.id };
      }
      const curKw = String(existingCharTrk.keywords || '').trim();
      const isDefaultKw =
        !curKw ||
        allowedCharFolders.some((f) => String(f.keywords || '').trim() === curKw) ||
        BUILTIN_FOLDERS.some((bf) => String(bf.keywords || '').trim() === curKw);
      const nextKw = isDefaultKw && chosenFolder.keywords ? chosenFolder.keywords : existingCharTrk.keywords;
      const savedExisting = await trackRepo.updateTrackMeta(existingCharTrk.id, (rec) => {
        rec.mood = chosenFolder.id;
        rec.keywords = nextKw;
      });
      if (st.currentTrack && st.currentTrack.id === existingCharTrk.id && savedExisting) {
        store.setState({ currentTrack: savedExisting }, 'library:move_cat_cur');
      }
      await reloadViewTracks();
      const pool = await getEffectiveBgmPool();
      if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);
      if (notify) {
        notify(`📁「${trk.title || '该歌曲'}」已在「${charDisplayName}」曲库中，已移入分类「${chosenFolder.label}」（零额外内存占用）`, 'success');
      }
      return { ok: true, action: 'moved_existing', trackId: existingCharTrk.id };
    }

    const isLocalLinkTrk = isTrueLocalOriginalLinkTrack(trk);
    const isEmbeddedBlobTrk = Boolean(!isUrlOriginTrack(trk) && !isLocalLinkTrk);
    const globalFolders = buildFoldersForScopeSync('__GLOBAL__');
    const rawTrkKw = String(trk.keywords || '').trim();
    const isGenericFolderKw =
      !rawTrkKw ||
      globalFolders.some((gf) => String(gf.keywords || '').trim() === rawTrkKw) ||
      BUILTIN_FOLDERS.some((bf) => String(bf.keywords || '').trim() === rawTrkKw);
    const inheritedKeywords = isGenericFolderKw && chosenFolder.keywords ? chosenFolder.keywords : rawTrkKw;

    const newCharTrackId = `cadd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const clonedCharMeta = {
      id: newCharTrackId,
      layer: 'bgm',
      originType: trk.originType || (trk.url || trk.originalUrl ? 'url' : 'local'),
      originalUrl: trk.originalUrl || trk.url || '',
      sourceType: trk.sourceType || (trk.url || trk.originalUrl ? 'url' : 'local_file'),
      localFileName: trk.localFileName || '',
      localRelPath: trk.localRelPath || '',
      hasFileHandle: false,
      sharedLocalRefId: isLocalLinkTrk ? getLocalRefKeyForTrack(trk) : '',
      sharedBlobId: isEmbeddedBlobTrk ? getSharedBlobKeyForTrack(trk) : '',
      serverFileName: trk.serverFileName || '',
      serverPath: trk.serverPath || '',
      url: trk.url || '',
      autoCached: Boolean(trk.autoCached),
      browserCached: Boolean(trk.browserCached),
      browserCacheBytes: Number(trk.browserCacheBytes) || 0,
      browserCachePct: Number(trk.browserCachePct) || 0,
      lastCachedAt: Number(trk.lastCachedAt) || 0,
      lastPlayedAt: 0,
      charKey: targetChar.key,
      charName: charDisplayName,
      title: trk.title || '未命名曲目',
      mood: chosenFolder.id,
      keywords: inheritedKeywords,
      sceneRule: trk.sceneRule || '',
      gainPct: trk.gainPct !== undefined ? Number(trk.gainPct) : 100,
      startSec: trk.startSec !== undefined ? Number(trk.startSec) : 0,
      isDefault: false,
      mime: trk.mime || 'audio/mpeg',
      size: Number(trk.size) || 0,
      order: charTracks.length,
      fromEmbeddedCard: Boolean(trk.fromEmbeddedCard),
      favOriginTrackId: trk.favOriginTrackId || trk.id,
      addedAt: Date.now(),
      playCount: 0
    };

    await trackRepo.mutateTracksAtomic(
      ({ upsertTrack }) => {
        upsertTrack(clonedCharMeta, 'LOCAL_USER_CREATED');
      },
      { includeFolders: false }
    );

    await reloadViewTracks();
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);
    if (notify) {
      notify(
        `✅ 已将「${trk.title || '该歌曲'}」加入「${charDisplayName} → ${chosenFolder.label}」（共用同一份音频，零额外内存占用）`,
        'success'
      );
    }
    return { ok: true, action: 'added', trackId: newCharTrackId };
  }

  async function collectCharacterTrackToGlobal(trackId) {
    const st = store.getState();
    const trk = (st.tracks || []).find((t) => t.id === trackId) || (st.allTracksCache || []).find((t) => t.id === trackId);
    if (!trk || trk.charKey === '__GLOBAL__') return false;

    const all = await trackRepo.getAllTracks();
    const alreadyMatches = all.filter((gt) => doesGlobalTrackMatchCharacterTrack(gt, trk));
    if (alreadyMatches.length > 0) {
      for (let i = 0; i < alreadyMatches.length; i++) {
        await deleteSingleTrackAndCache(alreadyMatches[i].id, false);
      }
      if (notify) notify(`已取消「${trk.title || '该曲目'}」的全局收藏`, 'info');
      return { action: 'uncollected', count: alreadyMatches.length };
    }

    const globalTracks = all.filter((gt) => gt && gt.charKey === '__GLOBAL__');
    const newGlobalId = `trk_fav_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const fromCharName = resolveLiveCharCardDisplayName
      ? resolveLiveCharCardDisplayName(trk.charKey, trk.charName)
      : (trk.charName || '角色卡');

    const isLocalLinkTrk = isTrueLocalOriginalLinkTrack(trk);
    const isEmbeddedBlobTrk = Boolean(!isUrlOriginTrack(trk) && !isLocalLinkTrk);

    const clonedMeta = {
      id: newGlobalId,
      layer: 'bgm',
      originType: trk.originType || (trk.url || trk.originalUrl ? 'url' : 'local'),
      originalUrl: trk.originalUrl || trk.url || '',
      sourceType: trk.sourceType || (trk.url || trk.originalUrl ? 'url' : 'local_file'),
      localFileName: trk.localFileName || '',
      localRelPath: trk.localRelPath || '',
      hasFileHandle: false,
      sharedLocalRefId: isLocalLinkTrk ? getLocalRefKeyForTrack(trk) : '',
      sharedBlobId: isEmbeddedBlobTrk ? getSharedBlobKeyForTrack(trk) : '',
      serverFileName: trk.serverFileName || '',
      serverPath: trk.serverPath || '',
      url: trk.url || '',
      autoCached: Boolean(trk.autoCached),
      browserCached: Boolean(trk.browserCached),
      browserCacheBytes: Number(trk.browserCacheBytes) || 0,
      browserCachePct: Number(trk.browserCachePct) || 0,
      lastCachedAt: Number(trk.lastCachedAt) || 0,
      lastPlayedAt: Number(trk.lastPlayedAt) || 0,
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: trk.title || '未命名曲目',
      mood: GLOBAL_CHAR_FAV_FOLDER_ID,
      keywords: trk.keywords || '',
      sceneRule: trk.sceneRule || '',
      gainPct: trk.gainPct !== undefined ? Number(trk.gainPct) : 100,
      startSec: trk.startSec !== undefined ? Number(trk.startSec) : 0,
      isDefault: false,
      mime: trk.mime || 'audio/mpeg',
      size: Number(trk.size) || 0,
      order: globalTracks.length,
      fromEmbeddedCard: Boolean(trk.fromEmbeddedCard),
      favOriginTrackId: trk.id,
      favFromCharName: fromCharName,
      addedAt: Date.now(),
      collectedAt: Date.now(),
      playCount: Number(trk.playCount) || 0
    };

    await trackRepo.mutateTracksAtomic(
      ({ upsertTrack, folderDraft }) => {
        if (folderDraft && !folderDraft.customFolders.some((f) => f && f.id === GLOBAL_CHAR_FAV_FOLDER_ID)) {
          folderDraft.customFolders.push({
            id: GLOBAL_CHAR_FAV_FOLDER_ID,
            label: GLOBAL_CHAR_FAV_FOLDER_LABEL,
            color: '#f472b6',
            scopeKey: '__GLOBAL__',
            builtin: false,
            keywords: ''
          });
          folderDraft.touchedCustoms = true;
          folderDraft.creationSource = 'LOCAL_USER_CREATED';
          folderDraft.newlyCreatedLocalFolderId = GLOBAL_CHAR_FAV_FOLDER_ID;
        }
        upsertTrack(clonedMeta, 'LOCAL_USER_CREATED');
      },
      { includeFolders: true }
    );
    await reloadViewTracks();
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);
    if (notify) notify(`💖 已将「${clonedMeta.title}」收藏至「全局音乐：通用 -> ${GLOBAL_CHAR_FAV_FOLDER_LABEL}」！`, 'success');
    return true;
  }

  async function saveTrackEdit(trackId, patch) {
    if (!trackId || !patch) return false;
    const allFolders = store.getState().allFolders || [];
    let cleanUrl = undefined;
    if (patch.url !== undefined) {
      const rawU = String(patch.url || '').trim();
      if (rawU) {
        const normU = normalizeAudioUrl(rawU);
        if (!isValidAudioUrl(normU, true)) {
          if (notify) notify('保存失败：输入的外链不是有效的公网音频直链或酒馆安全路径', 'warning');
          return false;
        }
        cleanUrl = normU;
      }
    }

    let updated = null;
    let evictedUrlPair = null;
    await trackRepo.updateTrackMeta(trackId, (rec) => {
      if (typeof patch.title === 'string' && patch.title.trim()) {
        rec.title = patch.title.trim().slice(0, 160);
      }
      if (typeof patch.mood === 'string' && patch.mood.trim()) {
        const prevMood = rec.mood;
        rec.mood = patch.mood.trim();
        if (patch.keywords === undefined && prevMood !== rec.mood) {
          const fObj = allFolders.find((f) => f.id === rec.mood);
          if (fObj) rec.keywords = fObj.keywords || '';
        }
      }
      if (typeof patch.keywords === 'string') {
        rec.keywords = patch.keywords.trim().slice(0, 800);
      }
      if (typeof patch.sceneRule === 'string') {
        rec.sceneRule = patch.sceneRule.trim().slice(0, 400);
      }
      if (patch.gainPct !== undefined) {
        const g = Number(patch.gainPct);
        rec.gainPct = Number.isFinite(g) ? Math.max(10, Math.min(200, Math.round(g))) : 100;
      }
      if (patch.startSec !== undefined) {
        const s = Number(patch.startSec);
        rec.startSec = Number.isFinite(s) && s >= 0 ? Math.round(s * 10) / 10 : 0;
      }
      if (cleanUrl !== undefined && isUrlOriginTrack(rec)) {
        const oldU = normalizeAudioUrl(rec.url || rec.originalUrl || '');
        if (oldU !== cleanUrl) {
          rec.url = cleanUrl;
          rec.originalUrl = cleanUrl;
          rec.fromEmbeddedCard = false;
          delete rec.corsStreamOnly;
          rec.browserCached = false;
          rec.browserCacheBytes = 0;
          rec.browserCachePct = 0;
          evictedUrlPair = [oldU, cleanUrl];
        }
      }
      updated = rec;
    });
    if (evictedUrlPair && onEvictMemoryBuffer) {
      onEvictMemoryBuffer(trackId, evictedUrlPair);
    }

    store.setState({ editingTrackId: null, editUrlTipOpenId: null }, 'library:track_saved');
    if (updated && store.getState().currentTrack && store.getState().currentTrack.id === trackId) {
      store.setState({ currentTrack: updated }, 'library:current_track_edited');
    }
    await reloadViewTracks();
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);
    if (notify) notify('✅ 已保存曲目设置', 'success');
    return true;
  }

  async function toggleTrackDefault(trackId) {
    const st = store.getState();
    const targetTrk = (st.tracks || []).find((t) => t.id === trackId) || (st.allTracksCache || []).find((t) => t.id === trackId);
    if (!targetTrk) return;
    const nextDefault = !targetTrk.isDefault;
    const targetCharKey = targetTrk.charKey || '__GLOBAL__';
    const targetCharName = targetTrk.charName || '';
    await trackRepo.mutateTracksAtomic(({ allTracks, updateTrack }) => {
      const exact = allTracks.filter((t) => t.charKey === targetCharKey);
      const scopeTracks =
        exact.length > 0 || !targetCharName || targetCharKey === '__GLOBAL__'
          ? exact
          : allTracks.filter((t) => t.charName && t.charName === targetCharName && t.charKey !== '__GLOBAL__');
      for (let i = 0; i < scopeTracks.length; i++) {
        const item = scopeTracks[i];
        const wantDef = item.id === trackId ? nextDefault : false;
        if (Boolean(item.isDefault) !== wantDef) {
          updateTrack(item.id, (rec) => {
            rec.isDefault = wantDef;
          });
        }
      }
    });
    await reloadViewTracks();
    if (notify) {
      notify(nextDefault ? `⭐ 已将「${targetTrk.title}」设为默认开场曲` : '已取消默认开场曲标记', 'info');
    }
  }

  async function moveTrackOrder(trackId, delta) {
    const st = store.getState();
    const list = (st.tracks || []).slice().sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const idx = list.findIndex((t) => t.id === trackId);
    const swapIdx = idx + delta;
    if (idx < 0 || swapIdx < 0 || swapIdx >= list.length) return;
    const tmp = list[idx];
    list[idx] = list[swapIdx];
    list[swapIdx] = tmp;
    await trackRepo.mutateTracksAtomic(({ updateTrack }) => {
      for (let i = 0; i < list.length; i++) {
        updateTrack(list[i].id, (rec) => {
          rec.order = i;
        });
      }
    });
    if (st.viewScopeKey === '__GLOBAL__' && st.settings.globalSortMode !== 'default') {
      store.updateSettings({ globalSortMode: 'default' }, 'library:reset_sort');
    } else if (st.viewScopeKey !== '__GLOBAL__' && st.settings.charSortMode !== 'default') {
      store.updateSettings({ charSortMode: 'default' }, 'library:reset_sort');
    }
    await reloadViewTracks();
  }

  async function downloadUrlTrackToUserDevice(trackId) {
    const st = store.getState();
    const trk = (st.allTracksCache || []).find((t) => t && t.id === trackId) || (st.tracks || []).find((t) => t && t.id === trackId);
    if (!trk || !isUrlOriginTrack(trk)) return;
    const normU = normalizeAudioUrl(trk.url || trk.originalUrl || '');
    if (!normU || !isValidAudioUrl(normU, true)) {
      if (notify) notify('当前曲目没有有效的外链 URL', 'warning');
      return;
    }
    if (st.downloadingTrackId) return;
    store.setState({ downloadingTrackId: trackId }, 'library:download_start');

    try {
      let blob = null;
      if (normU.startsWith('/')) {
        if (!fetchFn) throw new Error('当前环境不支持下载');
        const localResp = await fetchFn(normU, { credentials: 'same-origin' });
        if (localResp && localResp.ok) blob = await localResp.blob();
      } else {
        if (trk.fromEmbeddedCard && !isTrustedPublicCardAudioUrl(normU)) {
          const dlCls = classifyCardShareAudioUrl(normU);
          throw new Error(dlCls.reason || '该随卡外链不在公共白名单内或不符合安全规范');
        }
        blob = await audioFetcher.fetchExternalAudioBlobWithFallback(
          normU,
          trk.id,
          MAX_IMPORT_AUDIO_BYTES,
          Boolean(trk.fromEmbeddedCard)
        );
      }
      if (!blob || !(blob.size > 0)) {
        throw new Error('未能获取到有效的音频文件数据');
      }
      await urlCacheManager.markTrackBrowserCachedBytes(trk, blob.size, 100);
      const ext = guessExtFromMimeOrName(blob.type || trk.mime || '', normU.split('?')[0] || `${trk.title}.mp3`);
      const dlName = sanitizeDownloadFileName(trk.title, ext);

      const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
      if (doc && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const objUrl = URL.createObjectURL(blob);
        const a = doc.createElement('a');
        a.href = objUrl;
        a.download = dlName;
        a.style.display = 'none';
        (doc.body || doc.documentElement).appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => {
          try { URL.revokeObjectURL(objUrl); } catch (_) {}
        }, 20000);
      }
      store.setState({ downloadingTrackId: null }, 'library:download_done');
      await reloadViewTracks();
      if (notify) notify(`⬇️ 已直接下载「${dlName}」（${formatBytes(blob.size)}）！`, 'success');
    } catch (err) {
      store.setState({ downloadingTrackId: null }, 'library:download_err');
      if (notify) {
        notify(
          `下载失败：${(err && err.message) || '该外链无法直接拉取音频数据（可在酒馆 config.yaml 开启 enableCorsProxy: true 增强直连下载）'}`,
          'warning'
        );
      }
    }
  }

  async function deleteSingleTrackAndCache(trackId, onlyClearOfflineCacheKeepUrl = false) {
    const res = await trackRepo.deleteTrackWithRefCleanup(trackId, {
      onlyClearOfflineCacheKeepUrl,
      onPurgeUrls: (urls) => urlCacheManager.purgeBrowserCacheForUrls(urls),
      onEvictMemoryBuffer
    });

    if (onlyClearOfflineCacheKeepUrl) {
      if (res.updatedCurrentTrack && store.getState().currentTrack && store.getState().currentTrack.id === trackId) {
        store.setState({ currentTrack: res.updatedCurrentTrack }, 'library:cache_cleared_current');
      }
      await reloadViewTracks();
      return res.freedBytes;
    }

    await reloadViewTracks();
    // Bug 2 修复联动：若删除的是正在播放的歌曲，自动在剩余歌单中平滑续播下一首，绝不误锁启动自播！
    if (onHandleActiveTracksDeleted) {
      await onHandleActiveTracksDeleted(new Set([trackId]));
    }
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);
    return res.freedBytes;
  }

  async function executeBatchDeleteLocalImportTracks(trackIds) {
    if (!Array.isArray(trackIds) || trackIds.length === 0) return 0;
    const latestAll = await trackRepo.getAllTracks();
    const idLookup = new Map();
    latestAll.forEach((t) => {
      if (t && t.id) idLookup.set(t.id, t);
    });

    const deletedSet = new Set();
    let deletedCnt = 0;
    for (let i = 0; i < trackIds.length; i++) {
      const tid = trackIds[i];
      const trk = idLookup.get(tid);
      // 硬安全锁：仅允许删除「本地导入」曲目，绝不误删 URL 外链或音乐包导入曲目！
      if (trk && isTrueLocalOriginalLinkTrack(trk)) {
        await trackRepo.deleteTrackWithRefCleanup(tid, {
          onlyClearOfflineCacheKeepUrl: false,
          onPurgeUrls: (urls) => urlCacheManager.purgeBrowserCacheForUrls(urls),
          onEvictMemoryBuffer
        });
        deletedSet.add(tid);
        deletedCnt++;
      }
    }

    await reloadViewTracks();
    if (deletedSet.size > 0 && onHandleActiveTracksDeleted) {
      await onHandleActiveTracksDeleted(deletedSet);
    }
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);
    if (notify) {
      notify(`🗑️ 已彻底删除 ${deletedCnt} 首本地导入歌曲及对应酒馆目录源文件`, 'info');
    }
    return deletedCnt;
  }

  async function clearOnlyUrlOfflineCaches() {
    const all = await trackRepo.getAllTracks();
    let clearedCnt = 0;
    let freedBytes = 0;
    const allUrls = [];
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      if (!isUrlOriginTrack(t)) continue;
      if (t.url) allUrls.push(normalizeAudioUrl(t.url));
      if (t.originalUrl) allUrls.push(normalizeAudioUrl(t.originalUrl));
      if (isBrowserCachedUrlTrack(t) || t.url || t.originalUrl) {
        if (isBrowserCachedUrlTrack(t)) clearedCnt++;
        const res = await trackRepo.deleteTrackWithRefCleanup(t.id, {
          onlyClearOfflineCacheKeepUrl: true,
          onPurgeUrls: (urls) => urlCacheManager.purgeBrowserCacheForUrls(urls),
          onEvictMemoryBuffer
        });
        freedBytes += res.freedBytes;
      }
    }
    await urlCacheManager.purgeBrowserCacheForUrls(allUrls);
    await reloadViewTracks();
    const curAfterAll = store.getState().currentTrack;
    if (curAfterAll) {
      const refreshedCur = (store.getState().allTracksCache || []).find((x) => x && x.id === curAfterAll.id);
      if (refreshedCur) store.setState({ currentTrack: refreshedCur }, 'library:cache_cleared_current');
    }
    if (notify) {
      notify(
        clearedCnt > 0
          ? `已清除 ${clearedCnt} 首外链歌曲的浏览器/本地缓存（释放约 ${formatBytes(freedBytes)}），所有歌曲链接完好保留！`
          : '已清除全部浏览器流式音频缓冲缓存（所有歌曲链接完好保留）',
        'success'
      );
    }
  }

  async function clearCharacterMusicCache(targetCharKey) {
    const all = await trackRepo.getAllTracks();
    const cardTracks = all.filter((t) => (t.charKey || '__GLOBAL__') === targetCharKey);
    let freedBytes = 0;
    let cachedCnt = 0;
    for (let i = 0; i < cardTracks.length; i++) {
      const t = cardTracks[i];
      if (isBrowserCachedUrlTrack(t)) cachedCnt++;
      const res = await trackRepo.deleteTrackWithRefCleanup(t.id, {
        onlyClearOfflineCacheKeepUrl: true,
        onPurgeUrls: (urls) => urlCacheManager.purgeBrowserCacheForUrls(urls),
        onEvictMemoryBuffer
      });
      freedBytes += res.freedBytes;
    }
    await reloadViewTracks();
    const curAfterChar = store.getState().currentTrack;
    if (curAfterChar) {
      const refreshedCur = (store.getState().allTracksCache || []).find((x) => x && x.id === curAfterChar.id);
      if (refreshedCur) store.setState({ currentTrack: refreshedCur }, 'library:cache_cleared_current');
    }
    const scopeDesc = targetCharKey === '__GLOBAL__' ? '全局音乐：通用' : '该角色音乐';
    if (notify) {
      notify(
        cachedCnt > 0
          ? `已清除${scopeDesc} ${cachedCnt} 首已缓存歌曲（释放约 ${formatBytes(freedBytes)}），歌曲链接与歌单完整保留！`
          : `已重置${scopeDesc} ${cardTracks.length} 首歌的浏览器音频缓冲，歌曲链接与歌单完整保留！`,
        'success'
      );
    }
  }

  async function clearGlobalCategoryMusicCache(targetFolderId, getFolderMetaForGlobal) {
    if (!targetFolderId) return;
    const all = await trackRepo.getAllTracks();
    const catMeta = getFolderMetaForGlobal ? getFolderMetaForGlobal(targetFolderId) : { id: targetFolderId, label: '该分类' };
    const catLabel = (catMeta && catMeta.label) || '该分类';
    const catTracks = all.filter((t) => {
      if ((t.charKey || '__GLOBAL__') !== '__GLOBAL__') return false;
      const resolvedMeta = getFolderMetaForGlobal ? getFolderMetaForGlobal(t.mood || 'default') : null;
      const fid = (resolvedMeta && resolvedMeta.id) || t.mood || 'default';
      return fid === targetFolderId;
    });
    let freedBytes = 0;
    let cachedCnt = 0;
    for (let i = 0; i < catTracks.length; i++) {
      const t = catTracks[i];
      if (isBrowserCachedUrlTrack(t)) cachedCnt++;
      const res = await trackRepo.deleteTrackWithRefCleanup(t.id, {
        onlyClearOfflineCacheKeepUrl: true,
        onPurgeUrls: (urls) => urlCacheManager.purgeBrowserCacheForUrls(urls),
        onEvictMemoryBuffer
      });
      freedBytes += res.freedBytes;
    }
    await reloadViewTracks();
    const curAfterCat = store.getState().currentTrack;
    if (curAfterCat) {
      const refreshedCur = (store.getState().allTracksCache || []).find((x) => x && x.id === curAfterCat.id);
      if (refreshedCur) store.setState({ currentTrack: refreshedCur }, 'library:cache_cleared_current');
    }
    if (notify) {
      notify(
        cachedCnt > 0
          ? `已清除全局「${catLabel}」分类 ${cachedCnt} 首已缓存歌曲（释放约 ${formatBytes(freedBytes)}），歌曲链接与歌单完整保留！`
          : `已重置全局「${catLabel}」分类 ${catTracks.length} 首歌的浏览器音频缓冲，歌曲链接与歌单完整保留！`,
        'success'
      );
    }
  }

  async function addPresetBuiltinFolderToScope(builtinId, fromUrlDrawer = false) {
    const bf = BUILTIN_FOLDERS.find((b) => b.id === builtinId);
    if (!bf) return;
    const st = store.getState();
    const target = resolveActiveTargetScope(st);
    const targetScope = target.key;
    const curVisible = getFoldersVisibleForScope(st.allFolders, targetScope, st.charBoundFoldersMap, st.tracks);
    if (curVisible.some((f) => f.id === builtinId)) {
      if (notify) notify('该默认分类已存在，无需重复添加', 'info');
      return;
    }

    const visibleIdsBefore = curVisible.map((f) => f.id);
    await folderRepo.mutateFolderStateAtomic(
      (draft) => {
        if (Array.isArray(draft.deletedBuiltinsAll[targetScope]) && draft.deletedBuiltinsAll[targetScope].includes(builtinId)) {
          draft.deletedBuiltinsAll[targetScope] = draft.deletedBuiltinsAll[targetScope].filter((x) => x !== builtinId);
        }
        if (targetScope !== '__GLOBAL__') {
          const baseList = Array.isArray(draft.charBoundFoldersAll[targetScope])
            ? draft.charBoundFoldersAll[targetScope].slice()
            : visibleIdsBefore.slice();
          if (!baseList.includes(builtinId)) baseList.push(builtinId);
          draft.charBoundFoldersAll[targetScope] = baseList;
        }
      },
      {
        touchCustoms: false,
        touchOverrides: false,
        touchDeletedBuiltins: true,
        touchCharBound: targetScope !== '__GLOBAL__'
      }
    );

    if (fromUrlDrawer) {
      store.setState({ urlDraftMood: builtinId, urlNewFolderOpen: false }, 'library:builtin_folder_added_url');
    } else {
      store.setState({ selectedFolderFilter: builtinId, folderDrawerOpen: false, editingFolderId: null }, 'library:builtin_folder_added');
    }
    await reloadViewTracks();
    if (notify) notify(`已添加默认分类「${bf.label}」${fromUrlDrawer ? '并已选中！' : ''}`, 'success');
  }

  async function saveCustomOrEditedFolder(fromUrlDrawer = false) {
    const st = store.getState();
    const label = String(st.folderDraftLabel || '').trim();
    if (!label) {
      if (notify) notify('请输入风格分类名称', 'warning');
      return '';
    }
    const keywords = String(st.folderDraftKeywords || '').trim();
    const color = st.folderDraftColor || '#a78bfa';
    const target = resolveActiveTargetScope(st);
    const targetScope = target.key;
    const curVisible = getFoldersVisibleForScope(st.allFolders, targetScope, st.charBoundFoldersMap, st.tracks);

    const isEditing = Boolean(!fromUrlDrawer && st.editingFolderId);
    const isBuiltin = isEditing && BUILTIN_FOLDERS.some((b) => b.id === st.editingFolderId);
    const candidateSig = buildFolderContentSignature({ label, color, keywords });

    if (!isEditing) {
      const exactIdentical = curVisible.find((f) => f && buildFolderContentSignature(f) === candidateSig);
      if (exactIdentical) {
        if (fromUrlDrawer) {
          store.setState({
            urlDraftMood: exactIdentical.id,
            urlNewFolderOpen: false,
            folderDraftLabel: '',
            folderDraftKeywords: ''
          }, 'library:folder_deduped_url');
        } else {
          store.setState({
            selectedFolderFilter: exactIdentical.id,
            folderDrawerOpen: false,
            editingFolderId: null,
            folderDraftLabel: '',
            folderDraftKeywords: ''
          }, 'library:folder_deduped');
        }
        await reloadViewTracks();
        if (notify) notify(`检测到同名且颜色与 Tag 完全相同的分类「${label}」，已自动合并并选中！`, 'info');
        return exactIdentical.id;
      }
      if (curVisible.some((f) => String(f.label || '').trim() === label)) {
        if (notify) notify(`当前列表已存在同名分类「${label}」，可直接在「已有分类」中修改`, 'warning');
        return '';
      }
    }

    let createdOrEditedId = st.editingFolderId || '';
    if (isBuiltin) {
      await folderRepo.mutateFolderStateAtomic(
        (draft) => {
          draft.scopedOverridesAll[targetScope] = Object.assign({}, draft.scopedOverridesAll[targetScope] || {}, {
            [st.editingFolderId]: { label, color, keywords }
          });
        },
        {
          touchCustoms: false,
          touchOverrides: true,
          touchDeletedBuiltins: false,
          touchCharBound: false
        }
      );
    } else if (isEditing) {
      await folderRepo.mutateFolderStateAtomic(
        (draft) => {
          const idx = draft.customFolders.findIndex((c) => c && c.id === st.editingFolderId);
          if (idx >= 0) {
            draft.customFolders[idx] = Object.assign({}, draft.customFolders[idx], {
              label,
              color,
              keywords,
              scopeKey: targetScope
            });
          }
        },
        {
          touchCustoms: true,
          touchOverrides: false,
          touchDeletedBuiltins: false,
          touchCharBound: false
        }
      );
    } else {
      const newId = `${targetScope !== '__GLOBAL__' ? `${targetScope}::` : ''}cf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      createdOrEditedId = newId;
      const visibleIdsBefore = curVisible.map((f) => f.id);
      await folderRepo.mutateFolderStateAtomic(
        (draft) => {
          draft.customFolders.push({
            id: newId,
            label,
            color,
            keywords,
            scopeKey: targetScope,
            builtin: false
          });
          if (targetScope !== '__GLOBAL__') {
            const baseList = Array.isArray(draft.charBoundFoldersAll[targetScope])
              ? draft.charBoundFoldersAll[targetScope].slice()
              : visibleIdsBefore.slice();
            if (!baseList.includes(newId)) baseList.push(newId);
            draft.charBoundFoldersAll[targetScope] = baseList;
          }
        },
        {
          touchCustoms: true,
          touchOverrides: false,
          touchDeletedBuiltins: false,
          touchCharBound: targetScope !== '__GLOBAL__',
          creationSource: 'LOCAL_USER_CREATED',
          newlyCreatedLocalFolderId: newId
        }
      );
    }

    const dedupeRes = await folderRepo.dedupeIdenticalFolders(targetScope);
    const scopeMap = (dedupeRes && dedupeRes.remapByScope && dedupeRes.remapByScope[targetScope]) || {};
    if (createdOrEditedId && scopeMap[createdOrEditedId]) createdOrEditedId = scopeMap[createdOrEditedId];

    const nextPatch = {
      folderDraftLabel: '',
      folderDraftKeywords: ''
    };
    if (fromUrlDrawer) {
      nextPatch.urlNewFolderOpen = false;
      nextPatch.urlDraftMood = createdOrEditedId || st.urlDraftMood;
    } else {
      nextPatch.folderDrawerOpen = false;
      nextPatch.editingFolderId = null;
      if (!isEditing && createdOrEditedId) nextPatch.selectedFolderFilter = createdOrEditedId;
      else if (st.selectedFolderFilter && scopeMap[st.selectedFolderFilter]) {
        nextPatch.selectedFolderFilter = scopeMap[st.selectedFolderFilter];
      }
    }
    store.setState(nextPatch, 'library:folder_saved');
    await reloadViewTracks();
    if (notify) {
      if (dedupeRes && dedupeRes.mergedCount > 0) {
        notify(`检测到同名且颜色、Tag 完全一致的分类，已自动合并为「${label}」！`, 'success');
      } else {
        notify(isEditing ? `已保存分类「${label}」及触发词库！` : `已新建分类「${label}」${fromUrlDrawer ? '并自动选中！' : '！'}`, 'success');
      }
    }
    return createdOrEditedId;
  }

  async function deleteCustomFolder(folderId) {
    if (!folderId) return;
    const st = store.getState();
    const target = resolveActiveTargetScope(st);
    const targetScope = target.key;
    const isBuiltin = BUILTIN_FOLDERS.some((b) => b.id === folderId);
    const curVisibleBefore =
      targetScope !== '__GLOBAL__'
        ? getFoldersVisibleForScope(st.allFolders, targetScope, st.charBoundFoldersMap, st.tracks).map((f) => f.id)
        : [];

    await folderRepo.deleteFolderAndRemapTracksAtomic({
      targetScope,
      folderId,
      isBuiltin,
      visibleFolderIdsBefore: curVisibleBefore
    });

    store.setState({
      selectedFolderFilter: st.selectedFolderFilter === folderId ? '__ALL__' : st.selectedFolderFilter,
      folderDrawerOpen: false,
      editingFolderId: null
    }, 'library:folder_deleted');
    await reloadViewTracks();
    if (notify) notify('已删除该分类（可在「设置 -> 恢复默认配置」中随时恢复默认分类）', 'info');
  }

  async function executePurgeForDeadCharKeySet(deadCharKeys, quietToast = false) {
    if (!deadCharKeys || deadCharKeys.size === 0) return 0;
    let removedTrackCount = 0;
    let cleanedMeta = false;
    const deletedIdsSet = new Set();

    if (typeof folderRepo.addPendingPurgeCharKeys === 'function') {
      await folderRepo.addPendingPurgeCharKeys(Array.from(deadCharKeys));
    }

    const allTracks = await trackRepo.getAllTracks();
    for (let i = 0; i < allTracks.length; i++) {
      const trk = allTracks[i];
      if (trk && deadCharKeys.has(trk.charKey)) {
        await trackRepo.deleteTrackWithRefCleanup(trk.id, {
          onlyClearOfflineCacheKeepUrl: false,
          onPurgeUrls: (urls) => urlCacheManager.purgeBrowserCacheForUrls(urls),
          onEvictMemoryBuffer
        });
        deletedIdsSet.add(trk.id);
        removedTrackCount++;
      }
    }

    const prevPending =
      typeof folderRepo.getPendingPurgeCharKeys === 'function'
        ? await folderRepo.getPendingPurgeCharKeys()
        : [];
    const remainingPending = prevPending.filter((k) => !deadCharKeys.has(k));

    await folderRepo.mutateFolderStateAtomic(
      (draft) => {
        const beforeCustomLen = draft.customFolders.length;
        draft.customFolders = draft.customFolders.filter((f) => !(f && deadCharKeys.has(f.scopeKey)));
        if (draft.customFolders.length !== beforeCustomLen) cleanedMeta = true;

        deadCharKeys.forEach((dk) => {
          if (Object.prototype.hasOwnProperty.call(draft.charBoundFoldersAll, dk)) {
            delete draft.charBoundFoldersAll[dk];
            cleanedMeta = true;
          }
          if (Object.prototype.hasOwnProperty.call(draft.deletedBuiltinsAll, dk)) {
            delete draft.deletedBuiltinsAll[dk];
            cleanedMeta = true;
          }
          if (Object.prototype.hasOwnProperty.call(draft.scopedOverridesAll, dk)) {
            delete draft.scopedOverridesAll[dk];
            cleanedMeta = true;
          }
        });
      },
      {
        extraSettingsToPut: [{ key: SETTING_KEYS.PENDING_PURGE_CHAR_KEYS, value: remainingPending }]
      }
    );

    const st = store.getState();
    if (st.currentChar && deadCharKeys.has(st.currentChar.key) && getCurrentCharacterInfo) {
      store.setState({ currentChar: getCurrentCharacterInfo() }, 'library:dead_char_reset');
    }
    if (st.inspectCharOverride && deadCharKeys.has(st.inspectCharOverride.key)) {
      store.setState({ inspectCharOverride: null }, 'library:dead_override_reset');
    }

    if (removedTrackCount > 0 || cleanedMeta) {
      await reloadViewTracks();
      if (deletedIdsSet.size > 0 && onHandleActiveTracksDeleted) {
        await onHandleActiveTracksDeleted(deletedIdsSet);
      }
      if (!quietToast && removedTrackCount > 0 && notify) {
        notify(`🧹 已清理该角色卡的 ${removedTrackCount} 首角色音乐与缓存`, 'info');
      }
    }
    return removedTrackCount;
  }

  async function purgeDeletedCharacterCardsData(explicitDeletedPayload, allowForceManual = false) {
    if (purgingDeletedCharsLock || explicitDeletedPayload == null) return 0;

    const deadCharKeys = new Set();
    if (typeof explicitDeletedPayload === 'string' && explicitDeletedPayload.trim()) {
      const s = explicitDeletedPayload.trim();
      if (s !== '__GLOBAL__' && !isUnsafeObjKey(s)) {
        deadCharKeys.add(s.startsWith('char::') || s.startsWith('group::') ? s : `char::${s}`);
      }
    } else if (typeof explicitDeletedPayload === 'object') {
      if (Array.isArray(explicitDeletedPayload)) {
        explicitDeletedPayload.forEach((item) => {
          const s = String(item || '').trim();
          if (s && s !== '__GLOBAL__' && !isUnsafeObjKey(s)) {
            deadCharKeys.add(s.startsWith('char::') || s.startsWith('group::') ? s : `char::${s}`);
          }
        });
      } else {
        const chObj = explicitDeletedPayload.character || explicitDeletedPayload;
        if (chObj && typeof chObj === 'object' && typeof chObj.avatar === 'string' && chObj.avatar.trim()) {
          deadCharKeys.add(`char::${chObj.avatar.trim()}`);
        }
        if (typeof explicitDeletedPayload.avatar === 'string' && explicitDeletedPayload.avatar.trim()) {
          deadCharKeys.add(`char::${explicitDeletedPayload.avatar.trim()}`);
        }
      }
    }

    if (!allowForceManual && collectAliveCharKeySet) {
      const aliveNow = collectAliveCharKeySet();
      Array.from(deadCharKeys).forEach((k) => {
        if (aliveNow.has(k)) deadCharKeys.delete(k);
      });
    }
    if (deadCharKeys.size === 0) return 0;

    purgingDeletedCharsLock = true;
    let removedTrackCount = 0;
    try {
      removedTrackCount = await executePurgeForDeadCharKeySet(deadCharKeys, false);
    } catch (err) {
      console.warn('[苹果喵音乐盒] 清理已删除角色卡配乐异常:', err);
    } finally {
      purgingDeletedCharsLock = false;
    }
    return removedTrackCount;
  }

  async function resumePendingDeletedCharacterPurges() {
    if (purgingDeletedCharsLock || typeof folderRepo.getPendingPurgeCharKeys !== 'function') return 0;
    const pending = await folderRepo.getPendingPurgeCharKeys();
    if (!pending || pending.length === 0) return 0;

    const aliveNow = collectAliveCharKeySet ? collectAliveCharKeySet() : new Set();
    const deadSet = new Set();
    const revivedSet = new Set();
    pending.forEach((k) => {
      if (!k || k === '__GLOBAL__' || isUnsafeObjKey(k)) return;
      if (aliveNow.has(k)) revivedSet.add(k);
      else deadSet.add(k);
    });

    purgingDeletedCharsLock = true;
    try {
      if (deadSet.size === 0 && revivedSet.size > 0) {
        await folderRepo.mutateFolderStateAtomic(() => {}, {
          touchCustoms: false,
          touchOverrides: false,
          touchDeletedBuiltins: false,
          touchCharBound: false,
          extraSettingsToPut: [{ key: SETTING_KEYS.PENDING_PURGE_CHAR_KEYS, value: [] }]
        });
        return 0;
      }
      const cnt = await executePurgeForDeadCharKeySet(deadSet, true);
      if (revivedSet.size > 0) {
        await folderRepo.mutateFolderStateAtomic(() => {}, {
          touchCustoms: false,
          touchOverrides: false,
          touchDeletedBuiltins: false,
          touchCharBound: false,
          extraSettingsToPut: [{ key: SETTING_KEYS.PENDING_PURGE_CHAR_KEYS, value: [] }]
        });
      }
      return cnt;
    } catch (err) {
      console.warn('[苹果喵音乐盒] 恢复未完成角色卡清理任务异常:', err);
      return 0;
    } finally {
      purgingDeletedCharsLock = false;
    }
  }

  async function rebindOrphanedCharacterMusicToCurrent(oldCharKey) {
    const st = store.getState();
    const isGroupContext = Boolean(st.currentChar && String(st.currentChar.key || '').startsWith('group::'));
    if (!oldCharKey || oldCharKey === '__GLOBAL__' || !st.currentChar || !st.currentChar.isCharacter || isGroupContext) {
      if (notify) notify('请先进入目标单人角色卡的聊天窗口，再执行歌单迁移绑定', 'warning');
      return 0;
    }
    const newKey = st.currentChar.key;
    const newName = st.currentChar.name;
    if (oldCharKey === newKey) return 0;

    const makeRebindTrackSig = (t) => {
      const u = normalizeAudioUrl(t.url || t.originalUrl || '');
      const fn = getSafeCanonicalDiskFileName(t);
      const titleLow = String(t.title || '').trim().toLowerCase();
      if (u) return `url||${u}`;
      if (fn) return `disk||${fn}`;
      return `title||${titleLow}||${Number(t.size) || 0}`;
    };

    const txSummary = await trackRepo.mutateTracksAtomic(
      ({ allTracks, updateTrack, deleteTrack, folderDraft }) => {
        const folderRemap = {};
        if (folderDraft) {
          const existingNewFolderIds = new Set(
            folderDraft.customFolders.filter((cf) => cf && cf.scopeKey === newKey && cf.id).map((cf) => cf.id)
          );
          const nextCustoms = [];
          folderDraft.customFolders.forEach((cf) => {
            if (!cf) return;
            if (cf.scopeKey === oldCharKey) {
              const nextId = sanitizeScopedFolderId(cf.id, newKey, '');
              if (nextId) {
                folderRemap[cf.id] = nextId;
                folderDraft.touchedCustoms = true;
                if (!existingNewFolderIds.has(nextId)) {
                  existingNewFolderIds.add(nextId);
                  nextCustoms.push(Object.assign({}, cf, { id: nextId, scopeKey: newKey }));
                }
                return;
              }
            }
            nextCustoms.push(cf);
          });
          if (folderDraft.touchedCustoms) {
            folderDraft.customFolders = nextCustoms;
          }

          if (Array.isArray(folderDraft.charBoundFoldersAll[oldCharKey])) {
            const mappedBounds = folderDraft.charBoundFoldersAll[oldCharKey].map((fid) => folderRemap[fid] || fid);
            folderDraft.charBoundFoldersAll[newKey] = Array.from(
              new Set([].concat(folderDraft.charBoundFoldersAll[newKey] || [], mappedBounds))
            );
            delete folderDraft.charBoundFoldersAll[oldCharKey];
            folderDraft.touchedCharBound = true;
          }

          if (folderDraft.scopedOverridesAll[oldCharKey]) {
            folderDraft.scopedOverridesAll[newKey] = Object.assign(
              {},
              folderDraft.scopedOverridesAll[oldCharKey],
              folderDraft.scopedOverridesAll[newKey] || {}
            );
            delete folderDraft.scopedOverridesAll[oldCharKey];
            folderDraft.touchedOverrides = true;
          }

          if (Array.isArray(folderDraft.deletedBuiltinsAll[oldCharKey])) {
            const validDelIds = folderDraft.deletedBuiltinsAll[oldCharKey].filter((bid) =>
              BUILTIN_FOLDERS.some((bf) => bf.id === bid)
            );
            if (validDelIds.length > 0) {
              folderDraft.deletedBuiltinsAll[newKey] = Array.from(
                new Set([].concat(folderDraft.deletedBuiltinsAll[newKey] || [], validDelIds))
              );
            }
            delete folderDraft.deletedBuiltinsAll[oldCharKey];
            folderDraft.touchedDeletedBuiltins = true;
          }
        }

        const existingNewBySig = new Map();
        allTracks.forEach((t) => {
          if (t && t.charKey === newKey) existingNewBySig.set(makeRebindTrackSig(t), t);
        });

        let moved = 0;
        let mergedDups = 0;
        let nextCurrentTrack = null;
        const postCommitCleanups = [];

        for (let i = 0; i < allTracks.length; i++) {
          const oldTrk = allTracks[i];
          if (!oldTrk || oldTrk.charKey !== oldCharKey) continue;
          const sig = makeRebindTrackSig(oldTrk);
          const dupTarget = existingNewBySig.get(sig);

          if (dupTarget && dupTarget.id !== oldTrk.id) {
            const mergedTarget = updateTrack(dupTarget.id, (rec) => {
              mergeTrackPlayCountersLosslessSync(rec, oldTrk, true);
              if (oldTrk.isDefault && !rec.isDefault) rec.isDefault = true;
            });
            if (store.getState().currentTrack && store.getState().currentTrack.id === oldTrk.id) {
              nextCurrentTrack = mergedTarget || dupTarget;
            }
            const delInfo = deleteTrack(oldTrk.id);
            postCommitCleanups.push({ oldTrk, delInfo });
            mergedDups++;
          } else {
            const updatedTrk = updateTrack(oldTrk.id, (rec) => {
              rec.charKey = newKey;
              rec.charName = newName;
              if (rec.mood && folderRemap[rec.mood]) rec.mood = folderRemap[rec.mood];
            });
            if (updatedTrk) existingNewBySig.set(sig, updatedTrk);
            if (store.getState().currentTrack && store.getState().currentTrack.id === oldTrk.id && updatedTrk) {
              nextCurrentTrack = updatedTrk;
            }
            moved++;
          }
        }

        return { moved, mergedDups, nextCurrentTrack, postCommitCleanups };
      },
      { includeBlobs: true, includeFolders: true }
    );

    const moved = (txSummary && txSummary.moved) || 0;
    const mergedDups = (txSummary && txSummary.mergedDups) || 0;
    if (txSummary && txSummary.nextCurrentTrack) {
      store.setState({ currentTrack: txSummary.nextCurrentTrack }, 'library:rebind_cur');
    }

    if (txSummary && Array.isArray(txSummary.postCommitCleanups) && txSummary.postCommitCleanups.length > 0) {
      const remainingAll = await trackRepo.getAllTracks();
      for (let i = 0; i < txSummary.postCommitCleanups.length; i++) {
        const { oldTrk, delInfo } = txSummary.postCommitCleanups[i];
        if (!oldTrk) continue;
        if (onEvictMemoryBuffer) {
          onEvictMemoryBuffer(
            oldTrk.id,
            [oldTrk.url, oldTrk.originalUrl, getSafeCanonicalDiskPath(oldTrk)].filter(Boolean)
          );
        }
        if (delInfo && !delInfo.localRefStillUsed && delInfo.localRefKey) {
          diskStore.removeLiveSessionRef(delInfo.localRefKey);
          diskStore.setLocalTrackMissing(delInfo.localRefKey, false);
        }
        const diskFn = getSafeCanonicalDiskFileName(oldTrk);
        if (diskFn && !remainingAll.some((o) => getSafeCanonicalDiskFileName(o) === diskFn)) {
          await diskStore.deleteDiskAudioByName(diskFn);
        }
        const normU = normalizeAudioUrl(oldTrk.url || oldTrk.originalUrl || '');
        if (normU && !remainingAll.some((o) => normalizeAudioUrl(o.url || o.originalUrl || '') === normU)) {
          await urlCacheManager.purgeBrowserCacheForUrls([oldTrk.url, oldTrk.originalUrl].filter(Boolean));
        }
      }
    }

    await reloadViewTracks();
    const pool = await getEffectiveBgmPool();
    if (onSyncAiDirectorPrompt) onSyncAiDirectorPrompt(pool);
    const mergeHint = mergedDups > 0 ? `（另有 ${mergedDups} 首同名已解包曲目自动合并去重）` : '';
    if (notify) notify(`✅ 已将 ${moved} 首音乐及专属分类重新绑定至「${newName}」${mergeHint}！`, 'success');
    return moved + mergedDups;
  }

  return {
    buildFoldersForScopeSync,
    sortGlobalTracksList,
    sortCharTracksList,
    getEffectiveBgmPoolSync,
    getEffectiveBgmPool,
    getCharacterPrimaryOrFallbackTracks,
    reloadViewTracks,
    importLocalAudioFiles,
    replaceSingleLocalTrackFile,
    addExternalUrlTracks,
    isTrackCollectedInGlobalSync,
    collectCharacterTrackToGlobal,
    findCharacterTrackMatchingGlobalSync,
    addGlobalTrackToCharacter,
    saveTrackEdit,
    toggleTrackDefault,
    moveTrackOrder,
    downloadUrlTrackToUserDevice,
    deleteSingleTrackAndCache,
    executeBatchDeleteLocalImportTracks,
    clearOnlyUrlOfflineCaches,
    clearCharacterMusicCache,
    clearGlobalCategoryMusicCache,
    addPresetBuiltinFolderToScope,
    saveCustomOrEditedFolder,
    deleteCustomFolder,
    purgeDeletedCharacterCardsData,
    resumePendingDeletedCharacterPurges,
    rebindOrphanedCharacterMusicToCurrent
  };
}
