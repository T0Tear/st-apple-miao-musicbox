/**
 * @module src/storage/track-repository
 * @layer Storage (Layer 2B)
 * @responsibility 曲目元数据 CRUD、跨 tracks/blobs/settings 单事务原子写入与兜底音频块同步管理、
 *   12 字段组版本戳（fieldStamps）、G-Counter 原子播放递增、引用计数安全删除、Pre-Flight 先行同步染色与单调来源保护
 * @dependencies ../core/constants.js, ../core/utils.js, ../security/url-normalizer.js, ./tavern-disk-store.js, ./idb-adapter.js, ./folder-repository.js
 * @publicExports mergeTrackPlayCountersLosslessSync, upsertTrackRecordInTxSync, deleteTrackRecordInTxSync, createTrackRepository
 */

import {
  SETTING_KEYS,
  URL_AUDIO_CACHE_PREFIX
} from '../core/constants.js?v=1.2.16';
import { isUnsafeObjKey } from '../core/utils.js?v=1.2.16';
import { normalizeAudioUrl } from '../security/url-normalizer.js?v=1.2.16';
import {
  getSafeCanonicalDiskFileName,
  getSafeCanonicalDiskPath,
  isUrlOriginTrack,
  isTrueLocalOriginalLinkTrack,
  getLocalRefKeyForTrack,
  getSharedBlobKeyForTrack
} from './tavern-disk-store.js?v=1.2.16';
import {
  TRACK_SYNC_FIELD_GROUPS,
  cloneIdbValue,
  sanitizeLogicalTs,
  ensureTombstonesStructure,
  ensureSyncMetaStructure,
  advanceHybridLamportClock,
  computeMonotonicProvenance,
  normalizeProvenance,
  extractTrackFieldGroupValue,
  compactPendingMutationsLosslessInTx
} from './idb-adapter.js?v=1.2.16';
import {
  applyTrackFieldEditInTxSync,
  applyFolderStateDiffInTxSync
} from './folder-repository.js?v=1.2.16';

export function sumPlayByClientMap(mapObj) {
  if (!mapObj || typeof mapObj !== 'object') return 0;
  let sum = 0;
  const keys = Object.keys(mapObj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!k || isUnsafeObjKey(k)) continue;
    const v = Math.floor(Number(mapObj[k]) || 0);
    if (v > 0) sum += v;
  }
  return sum;
}

export function normalizeTrackPlayVector(rec) {
  if (!rec || typeof rec !== 'object') {
    return { playBaseCount: 0, playByClient: {}, playCount: 0 };
  }
  if (rec.playByClient && typeof rec.playByClient === 'object' && !Array.isArray(rec.playByClient)) {
    const cleanMap = {};
    Object.keys(rec.playByClient).forEach((cid) => {
      if (!cid || isUnsafeObjKey(cid)) return;
      const cnt = Math.floor(Number(rec.playByClient[cid]) || 0);
      if (cnt > 0) cleanMap[String(cid).slice(0, 96)] = cnt;
    });
    const vecSum = sumPlayByClientMap(cleanMap);
    const rawTotal = Math.max(0, Math.floor(Number(rec.playCount) || 0));
    const base =
      rec.playBaseCount !== undefined
        ? Math.max(0, Math.floor(Number(rec.playBaseCount) || 0))
        : Math.max(0, rawTotal - vecSum);
    return {
      playBaseCount: base,
      playByClient: cleanMap,
      playCount: Math.max(rawTotal, base + vecSum)
    };
  }
  const scalar = Math.max(0, Math.floor(Number(rec.playCount) || 0));
  return {
    playBaseCount: scalar,
    playByClient: {},
    playCount: scalar
  };
}

/**
 * 同一本地曲库内两条重复曲目（如孤儿角色重绑去重合并）的播放统计无损合并：
 * - 若均具备分客户端 G-Counter，对同一 clientId 取 Math.max，若为同一角色历史迁移前后两条独立累计曲目，
 *   对基数相加、对分客户端同源增量合并，确保绝不因简单 Math.max(playCount) 丢失另一条曲目的独立播放次数。
 */
export function mergeTrackPlayCountersLosslessSync(targetRec, donorRec, additiveIndependentTracks = false) {
  const tNorm = normalizeTrackPlayVector(targetRec);
  const dNorm = normalizeTrackPlayVector(donorRec);
  const mergedMap = Object.assign({}, tNorm.playByClient);
  Object.keys(dNorm.playByClient).forEach((cid) => {
    const prev = Number(mergedMap[cid]) || 0;
    const add = Number(dNorm.playByClient[cid]) || 0;
    mergedMap[cid] = additiveIndependentTracks ? prev + add : Math.max(prev, add);
  });
  const mergedBase = additiveIndependentTracks
    ? tNorm.playBaseCount + dNorm.playBaseCount
    : Math.max(tNorm.playBaseCount, dNorm.playBaseCount);
  const total = mergedBase + sumPlayByClientMap(mergedMap);
  targetRec.playBaseCount = mergedBase;
  targetRec.playByClient = mergedMap;
  targetRec.playCount = total;
  targetRec.lastPlayedAt = Math.max(Number(targetRec.lastPlayedAt) || 0, Number(donorRec && donorRec.lastPlayedAt) || 0);
}

export function upsertTrackRecordInTxSync({
  meta,
  prevTrack,
  syncMeta,
  tombs,
  fromServerSync = false,
  creationSource = ''
}) {
  const rec = cloneIdbValue(meta);
  const tid = String(rec.id);
  const prevPending = syncMeta.pendingMutations.tracks[tid];
  const prevTombTs = sanitizeLogicalTs(tombs.tracks[tid], 0);
  const hadTomb =
    prevTombTs > 0 ||
    Boolean(prevPending && prevPending.lifecycle && prevPending.lifecycle.op === 'delete');
  const existedBefore = Boolean(prevTrack);

  rec._provenance = computeMonotonicProvenance({
    id: tid,
    isFolder: false,
    prevEntityProv: prevTrack ? prevTrack._provenance : rec._provenance,
    prevPendingProv: prevPending ? prevPending.provenance : undefined,
    hadTombstone: !fromServerSync && hadTomb,
    existedBefore,
    creationSource,
    fromServerSync,
    currentClientId: syncMeta.clockState.clientId
  });

  // 标准化播放计数向量
  const pVec = normalizeTrackPlayVector(rec);
  if (rec.playByClient || pVec.playCount > 0 || rec.playBaseCount !== undefined) {
    rec.playBaseCount = pVec.playBaseCount;
    rec.playByClient = pVec.playByClient;
    rec.playCount = pVec.playBaseCount + sumPlayByClientMap(pVec.playByClient);
  }

  if (fromServerSync) {
    if (!rec.updatedAt) {
      rec.updatedAt = Number(rec.addedAt) || Date.now();
    }
    return { savedRec: rec, syncedChanged: false };
  }

  if (existedBefore && !hadTomb) {
    // 已存在存活同 ID 曲目的覆盖保存：仅对发生变更的字段组推进版本戳，保留未改字段原有戳
    const changed = applyTrackFieldEditInTxSync({
      beforeRec: prevTrack,
      afterRec: rec,
      syncMeta,
      tombs,
      fromServerSync: false
    });
    if (!rec.updatedAt) rec.updatedAt = Number(prevTrack.updatedAt) || Date.now();
    return { savedRec: rec, syncedChanged: changed };
  }

  let maxKnownTs = sanitizeLogicalTs(rec.updatedAt || rec.addedAt, 0);
  if (prevTrack && prevTrack.fieldStamps) {
    Object.keys(prevTrack.fieldStamps).forEach((fg) => {
      const fts = sanitizeLogicalTs(prevTrack.fieldStamps[fg]?.ts, 0);
      if (fts > maxKnownTs) maxKnownTs = fts;
    });
  }

  const stamp = advanceHybridLamportClock(syncMeta, maxKnownTs, prevTombTs);
  rec.updatedAt = stamp.ts;
  rec.fieldStamps = {};
  const fieldsPending = {};
  for (let i = 0; i < TRACK_SYNC_FIELD_GROUPS.length; i++) {
    const fg = TRACK_SYNC_FIELD_GROUPS[i];
    rec.fieldStamps[fg] = cloneIdbValue(stamp);
    fieldsPending[fg] = {
      prevValue: null,
      value: cloneIdbValue(extractTrackFieldGroupValue(rec, fg)),
      stamp: cloneIdbValue(stamp),
      uploadedToken: ''
    };
  }

  if (tombs.tracks[tid]) {
    delete tombs.tracks[tid];
  }

  const curCid = syncMeta.clockState.clientId;
  const myClientPlays = rec.playByClient && Number(rec.playByClient[curCid]) > 0 ? Number(rec.playByClient[curCid]) : 0;

  syncMeta.pendingMutations.tracks[tid] = {
    lifecycle: {
      op: hadTomb ? 'restore' : 'upsert',
      stamp: cloneIdbValue(stamp),
      uploadedToken: ''
    },
    fields: fieldsPending,
    playStat:
      myClientPlays > 0
        ? {
            clientId: curCid,
            targetClientCount: myClientPlays,
            lastPlayedAt: Math.max(0, Number(rec.lastPlayedAt) || 0),
            stamp: cloneIdbValue(stamp),
            uploadedToken: ''
          }
        : null,
    provenance: cloneIdbValue(rec._provenance)
  };

  return { savedRec: rec, syncedChanged: true };
}

export function deleteTrackRecordInTxSync({
  trk,
  otherTracks,
  tracksStore,
  blobsStore,
  syncMeta,
  tombs,
  fromServerSync = false
}) {
  const tid = String(trk.id);
  const localRefKey = getLocalRefKeyForTrack(trk);
  const localRefStillUsed = otherTracks.some(
    (o) => isTrueLocalOriginalLinkTrack(o) && getLocalRefKeyForTrack(o) === localRefKey
  );
  const sharedBlobKey = getSharedBlobKeyForTrack(trk);
  const blobStillUsed = otherTracks.some(
    (o) => !isUrlOriginTrack(o) && !isTrueLocalOriginalLinkTrack(o) && getSharedBlobKeyForTrack(o) === sharedBlobKey
  );

  const preserveTrackIdBlob =
    (blobStillUsed && sharedBlobKey === tid) || (localRefStillUsed && localRefKey === tid);

  tracksStore.delete(tid);
  if (blobsStore) {
    if (!preserveTrackIdBlob) {
      blobsStore.delete(tid);
    }
    if (!blobStillUsed && sharedBlobKey && sharedBlobKey !== tid) {
      blobsStore.delete(sharedBlobKey);
    }
    if (!localRefStillUsed && localRefKey && localRefKey !== tid) {
      blobsStore.delete(localRefKey);
    }
  }

  if (!fromServerSync && syncMeta && tombs) {
    const prevPm = syncMeta.pendingMutations.tracks[tid];
    const inheritedProv = normalizeProvenance(
      trk._provenance !== undefined ? trk._provenance : prevPm ? prevPm.provenance : null
    );

    let maxKnownTs = sanitizeLogicalTs(trk.updatedAt || trk.addedAt, 0);
    if (trk.fieldStamps && typeof trk.fieldStamps === 'object') {
      Object.keys(trk.fieldStamps).forEach((fg) => {
        const fts = sanitizeLogicalTs(trk.fieldStamps[fg]?.ts, 0);
        if (fts > maxKnownTs) maxKnownTs = fts;
      });
    }
    const stamp = advanceHybridLamportClock(syncMeta, maxKnownTs, sanitizeLogicalTs(tombs.tracks[tid], 0));
    tombs.tracks[tid] = stamp.ts;

    syncMeta.pendingMutations.tracks[tid] = {
      lifecycle: {
        op: 'delete',
        stamp: cloneIdbValue(stamp),
        uploadedToken: ''
      },
      fields: {},
      playStat: null,
      provenance: inheritedProv
    };
  }

  return {
    localRefKey,
    localRefStillUsed,
    sharedBlobKey,
    blobStillUsed,
    preserveTrackIdBlob
  };
}

function applyInlineBlobOpsInTx(blobsStore, opts) {
  if (!blobsStore || !opts) return;
  if (Array.isArray(opts.deleteBlobKeys)) {
    for (let i = 0; i < opts.deleteBlobKeys.length; i++) {
      const k = opts.deleteBlobKeys[i];
      if (k) blobsStore.delete(k);
    }
  }
  if (opts.putBlob && opts.putBlob.key && opts.putBlob.blob) {
    blobsStore.put({
      id: opts.putBlob.key,
      blob: opts.putBlob.blob,
      mime: opts.putBlob.mime || 'audio/mpeg',
      updatedAt: Date.now()
    });
  }
}

export function createTrackRepository({ idb, diskStore }) {
  let mutationHook = null;

  function setMutationHook(fn) {
    mutationHook = typeof fn === 'function' ? fn : null;
  }

  function emitMutation(payload) {
    if (mutationHook) {
      try {
        mutationHook(payload);
      } catch (_) {}
    }
  }

  async function getAllTracks() {
    const raw = await idb.getAllTracksRaw();
    const list = raw.filter((t) => t && (!t.layer || t.layer === 'bgm'));
    list.sort((a, b) => (a.order || 0) - (b.order || 0));
    return list;
  }

  async function getTracksByChar(charKey, charName = '') {
    const all = await getAllTracks();
    const exact = all.filter((t) => t.charKey === charKey);
    if (exact.length > 0 || !charName || charKey === '__GLOBAL__') return exact;
    return all.filter((t) => t.charName && t.charName === charName && t.charKey !== '__GLOBAL__');
  }

  async function getTrackById(trackId) {
    return idb.getTrackRaw(trackId);
  }

  async function getSyncClientId() {
    const res = await idb.runReadwriteTx(['settings'], ({ settings }, _tx, setResult) => {
      const req = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);
      req.onsuccess = () => {
        const raw = req.result && req.result.value;
        if (raw && raw.clockState && typeof raw.clockState.clientId === 'string' && raw.clockState.clientId) {
          setResult(raw.clockState.clientId);
          return;
        }
        const syncMeta = ensureSyncMetaStructure(raw);
        settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });
        setResult(syncMeta.clockState.clientId);
      };
    });
    return String(res || '');
  }

  /**
   * 同步/打包/导出前的 Pre-Flight 先行染色单事务：
   * 在任何网络请求（uploadServerJsonCatalog、/api/characters/merge-attributes）或 libraryMirror 赋值或文件下载前，
   * 将所涉曲目与自定义分类在本地 IDB 中的 _provenance.everEnteredSync 原子持久化为 true（单向不可逆）。
   */
  async function markEntitiesEnteredSyncPreFlight(trackIds = [], customFolderIds = []) {
    const tSet = new Set((Array.isArray(trackIds) ? trackIds : []).map((x) => String(x || '')).filter(Boolean));
    const fSet = new Set((Array.isArray(customFolderIds) ? customFolderIds : []).map((x) => String(x || '')).filter(Boolean));
    if (tSet.size === 0 && fSet.size === 0) return false;

    return idb.runReadwriteTx(['tracks', 'settings'], ({ tracks, settings }, _tx, setResult) => {
      const reqAllTracks = tSet.size > 0 ? tracks.getAll() : null;
      const reqCustoms = fSet.size > 0 ? settings.get(SETTING_KEYS.CUSTOM_FOLDERS) : null;
      const reqSyncMeta = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSyncMeta.onsuccess = () => {
        const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);
        let dirtyMeta = false;

        const taintProv = (rawProv) => {
          const norm = normalizeProvenance(rawProv);
          const nextRemote =
            norm.remotePresence === 'CONFIRMED_ON_SERVER'
              ? 'CONFIRMED_ON_SERVER'
              : 'SYNC_PREFLIGHT_OR_ATTEMPTED';
          if (norm.everEnteredSync === true && norm.remotePresence === nextRemote) {
            return { changed: false, prov: norm };
          }
          return {
            changed: true,
            prov: {
              originKind: norm.originKind,
              remotePresence: nextRemote,
              createdByClientId: norm.createdByClientId,
              everEnteredSync: true
            }
          };
        };

        if (reqAllTracks) {
          const allTrks = reqAllTracks.result || [];
          for (let i = 0; i < allTrks.length; i++) {
            const trk = allTrks[i];
            if (trk && trk.id && tSet.has(String(trk.id))) {
              const res = taintProv(trk._provenance);
              if (res.changed || !trk._provenance) {
                const copy = cloneIdbValue(trk);
                copy._provenance = res.prov;
                tracks.put(copy);
              }
            }
          }
        }

        tSet.forEach((tid) => {
          const pm = syncMeta.pendingMutations.tracks[tid];
          if (pm) {
            const res = taintProv(pm.provenance);
            if (res.changed || !pm.provenance) {
              pm.provenance = res.prov;
              dirtyMeta = true;
            }
          }
        });

        if (reqCustoms) {
          const rawList = (reqCustoms.result && reqCustoms.result.value) || [];
          if (Array.isArray(rawList)) {
            let customChanged = false;
            const nextList = rawList.map((cf) => {
              if (!cf || !cf.id || !fSet.has(String(cf.id))) return cf;
              const res = taintProv(cf._provenance);
              if (res.changed || !cf._provenance) {
                customChanged = true;
                return Object.assign({}, cloneIdbValue(cf), { _provenance: res.prov });
              }
              return cf;
            });
            if (customChanged) {
              settings.put({ key: SETTING_KEYS.CUSTOM_FOLDERS, value: nextList });
            }
          }
        }

        fSet.forEach((fid) => {
          const fpm = syncMeta.pendingMutations.folders.custom[fid];
          if (fpm) {
            const res = taintProv(fpm.provenance);
            if (res.changed || !fpm.provenance) {
              fpm.provenance = res.prov;
              dirtyMeta = true;
            }
          }
        });

        if (dirtyMeta || !reqSyncMeta.result) {
          settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });
        }
        setResult(true);
      };
    });
  }

  async function saveTrackMeta(meta, opts = {}) {
    if (!meta || !meta.id) return meta;
    const fromServerSync = Boolean(opts.fromServerSync);
    const hasBlobOps = Boolean(
      (opts.putBlob && opts.putBlob.key && opts.putBlob.blob) ||
      (Array.isArray(opts.deleteBlobKeys) && opts.deleteBlobKeys.length > 0)
    );
    const storeNames = hasBlobOps ? ['tracks', 'blobs', 'settings'] : ['tracks', 'settings'];

    const txOut = await idb.runReadwriteTx(storeNames, (stores, _tx, setResult) => {
      const reqPrev = stores.tracks.get(meta.id);
      const reqTombs = stores.settings.get(SETTING_KEYS.DELETED_TRACK_TOMBSTONES);
      const reqSyncMeta = stores.settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSyncMeta.onsuccess = () => {
        const prevTrack = reqPrev.result || null;
        const tombs = ensureTombstonesStructure(reqTombs.result && reqTombs.result.value);
        const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);

        const { savedRec, syncedChanged } = upsertTrackRecordInTxSync({
          meta,
          prevTrack,
          syncMeta,
          tombs,
          fromServerSync,
          creationSource: String(opts.creationSource || '')
        });

        stores.tracks.put(savedRec);
        if (hasBlobOps) {
          applyInlineBlobOpsInTx(stores.blobs, opts);
        }
        if (!fromServerSync) {
          stores.settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: tombs });
        }
        stores.settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });

        // 保持调用方对象引用同步获得最新 updatedAt / fieldStamps
        meta.updatedAt = savedRec.updatedAt;
        if (savedRec.fieldStamps) meta.fieldStamps = cloneIdbValue(savedRec.fieldStamps);
        setResult({ savedRec, syncedChanged });
      };
    });

    if (!fromServerSync && txOut && txOut.syncedChanged) {
      emitMutation({ kind: 'upsert', trackId: meta.id });
    }
    return (txOut && txOut.savedRec) || meta;
  }

  async function updateTrackMeta(trackId, mutatorFn, opts = {}) {
    if (!trackId || typeof mutatorFn !== 'function') return null;

    if (opts.browserCacheOnly) {
      return idb.updateTrackRaw(trackId, mutatorFn);
    }

    const fromServerSync = Boolean(opts.fromServerSync);
    const hasBlobOps = Boolean(
      (opts.putBlob && opts.putBlob.key && opts.putBlob.blob) ||
      (Array.isArray(opts.deleteBlobKeys) && opts.deleteBlobKeys.length > 0)
    );
    const storeNames = hasBlobOps ? ['tracks', 'blobs', 'settings'] : ['tracks', 'settings'];

    const txOut = await idb.runReadwriteTx(storeNames, (stores, _tx, setResult) => {
      const reqPrev = stores.tracks.get(trackId);
      const reqTombs = stores.settings.get(SETTING_KEYS.DELETED_TRACK_TOMBSTONES);
      const reqSyncMeta = stores.settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSyncMeta.onsuccess = () => {
        const beforeRec = reqPrev.result || null;
        if (!beforeRec) {
          setResult(null);
          return;
        }
        const tombs = ensureTombstonesStructure(reqTombs.result && reqTombs.result.value);
        const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);

        const copy = cloneIdbValue(beforeRec);
        const r = mutatorFn(copy);
        if (r === false) {
          setResult(null);
          return;
        }
        copy.id = trackId;

        let coreChanged = false;
        let statChanged = false;

        if (!fromServerSync) {
          coreChanged = applyTrackFieldEditInTxSync({
            beforeRec,
            afterRec: copy,
            syncMeta,
            tombs,
            fromServerSync: false
          });

          const beforePlayCnt = Math.max(0, Math.floor(Number(beforeRec.playCount) || 0));
          const afterPlayCnt = Math.max(0, Math.floor(Number(copy.playCount) || 0));
          const beforeLastPlayed = Math.max(0, Number(beforeRec.lastPlayedAt) || 0);
          const afterLastPlayed = Math.max(0, Number(copy.lastPlayedAt) || 0);

          if (afterPlayCnt !== beforePlayCnt || afterLastPlayed !== beforeLastPlayed) {
            const curCid = syncMeta.clockState.clientId;
            if (!copy.playByClient || typeof copy.playByClient !== 'object') {
              const baseBefore = beforePlayCnt;
              const delta = Math.max(0, afterPlayCnt - baseBefore);
              copy.playBaseCount = baseBefore;
              copy.playByClient = delta > 0 ? { [curCid]: delta } : {};
              copy.playCount = copy.playBaseCount + sumPlayByClientMap(copy.playByClient);
            } else {
              const vec = normalizeTrackPlayVector(copy);
              copy.playBaseCount = vec.playBaseCount;
              copy.playByClient = vec.playByClient;
              const vecTotal = copy.playBaseCount + sumPlayByClientMap(copy.playByClient);
              if (afterPlayCnt > vecTotal) {
                copy.playByClient[curCid] = (Number(copy.playByClient[curCid]) || 0) + (afterPlayCnt - vecTotal);
              }
              copy.playCount = copy.playBaseCount + sumPlayByClientMap(copy.playByClient);
            }
            const stamp = advanceHybridLamportClock(syncMeta, afterLastPlayed, 0);
            let pmEntry = syncMeta.pendingMutations.tracks[trackId];
            if (!pmEntry || typeof pmEntry !== 'object') {
              pmEntry = {
                lifecycle: null,
                fields: {},
                playStat: null,
                provenance: cloneIdbValue(copy._provenance)
              };
              syncMeta.pendingMutations.tracks[trackId] = pmEntry;
            }
            pmEntry.playStat = {
              clientId: curCid,
              targetClientCount: Math.max(0, Number(copy.playByClient[curCid]) || 0),
              lastPlayedAt: afterLastPlayed,
              stamp: cloneIdbValue(stamp),
              uploadedToken: ''
            };
            statChanged = true;
          }
        } else {
          applyTrackFieldEditInTxSync({
            beforeRec,
            afterRec: copy,
            syncMeta,
            tombs,
            fromServerSync: true
          });
        }

        stores.tracks.put(copy);
        if (hasBlobOps) {
          applyInlineBlobOpsInTx(stores.blobs, opts);
        }
        if (!fromServerSync) {
          stores.settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: tombs });
        }
        stores.settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });

        setResult({
          updatedRec: copy,
          coreChanged,
          statChanged
        });
      };
    });

    if (!txOut) return null;
    if (!fromServerSync) {
      if (txOut.coreChanged) emitMutation({ kind: 'upsert', trackId });
      else if (txOut.statChanged) emitMutation({ kind: 'play_stat', trackId });
    }
    return txOut.updatedRec;
  }

  /**
   * 播放计数单事务原子递增（支持同浏览器多标签页共享持久化 clientId 无损并发递增 + 兄弟外链播放时间同步）
   */
  async function incrementTrackPlayCountAtomic({
    trackId,
    siblingUrlTrackIds = [],
    playedAt = Date.now(),
    incrementCount = true
  }) {
    if (!trackId) return null;
    const sibIds = Array.from(
      new Set((Array.isArray(siblingUrlTrackIds) ? siblingUrlTrackIds : []).filter((id) => id && id !== trackId))
    );

    const txOut = await idb.runReadwriteTx(['tracks', 'settings'], ({ tracks, settings }, _tx, setResult) => {
      const reqPrimary = tracks.get(trackId);
      const sibReqs = sibIds.map((sid) => ({ sid, req: tracks.get(sid) }));
      const reqSyncMeta = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSyncMeta.onsuccess = () => {
        const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);
        const curCid = syncMeta.clockState.clientId;
        settings.put({ key: SETTING_KEYS.LAST_PLAYED_TRACK_ID, value: String(trackId) });

        const prevRec = reqPrimary.result || null;
        if (!prevRec) {
          settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });
          setResult({ updatedTrack: null, clientId: curCid });
          return;
        }

        const rec = cloneIdbValue(prevRec);
        const prevPending = syncMeta.pendingMutations.tracks[trackId];
        rec._provenance = computeMonotonicProvenance({
          id: trackId,
          isFolder: false,
          prevEntityProv: prevRec._provenance,
          prevPendingProv: prevPending ? prevPending.provenance : undefined,
          hadTombstone: false,
          existedBefore: true,
          fromServerSync: false,
          currentClientId: curCid
        });

        const vec = normalizeTrackPlayVector(rec);
        rec.playBaseCount = vec.playBaseCount;
        rec.playByClient = Object.assign({}, vec.playByClient);
        if (incrementCount) {
          rec.playByClient[curCid] = Math.max(0, Math.floor(Number(rec.playByClient[curCid]) || 0)) + 1;
        }
        const sumVec = sumPlayByClientMap(rec.playByClient);
        rec.playCount = Math.max(incrementCount ? 1 : 0, rec.playBaseCount + sumVec);
        const safePlayedAt = Math.max(Number(rec.lastPlayedAt) || 0, Number(playedAt) || Date.now());
        rec.lastPlayedAt = safePlayedAt;

        const stamp = advanceHybridLamportClock(syncMeta, safePlayedAt, 0);
        let pmEntry = syncMeta.pendingMutations.tracks[trackId];
        if (!pmEntry || typeof pmEntry !== 'object') {
          pmEntry = {
            lifecycle: null,
            fields: {},
            playStat: null,
            provenance: cloneIdbValue(rec._provenance)
          };
          syncMeta.pendingMutations.tracks[trackId] = pmEntry;
        } else {
          pmEntry.provenance = cloneIdbValue(rec._provenance);
        }

        pmEntry.playStat = {
          clientId: curCid,
          targetClientCount: Math.max(0, Math.floor(Number(rec.playByClient[curCid]) || 0)),
          lastPlayedAt: safePlayedAt,
          stamp: cloneIdbValue(stamp),
          uploadedToken: ''
        };

        tracks.put(rec);

        for (let i = 0; i < sibReqs.length; i++) {
          const sibRec = sibReqs[i].req.result;
          if (sibRec) {
            const sibCopy = cloneIdbValue(sibRec);
            sibCopy.lastSharedUrlPlayedAt = Math.max(Number(sibCopy.lastSharedUrlPlayedAt) || 0, safePlayedAt);
            tracks.put(sibCopy);
          }
        }

        settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });
        setResult({ updatedTrack: rec, clientId: curCid });
      };
    });

    if (txOut && txOut.updatedTrack) {
      emitMutation({ kind: 'play_stat', trackId });
    }
    return txOut;
  }

  /**
   * 跨 tracks/blobs/settings 单笔原子复合事务：
   * 供批量外链导入、收藏（同步自动建收藏夹）、切换默认曲目、排序、同名本地文件批量重绑、孤儿角色迁移重绑使用。
   */
  async function mutateTracksAtomic(batchFn, opts = {}) {
    const includeBlobs = Boolean(opts.includeBlobs);
    const includeFolders = Boolean(opts.includeFolders);
    const fromServerSync = Boolean(opts.fromServerSync);
    const storeNames = includeBlobs ? ['tracks', 'blobs', 'settings'] : ['tracks', 'settings'];

    const txOut = await idb.runReadwriteTx(storeNames, (stores, _tx, setResult) => {
      const reqAllTracks = stores.tracks.getAll();
      const reqCustoms = includeFolders ? stores.settings.get(SETTING_KEYS.CUSTOM_FOLDERS) : null;
      const reqOverrides = includeFolders ? stores.settings.get(SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES) : null;
      const reqDeleted = includeFolders ? stores.settings.get(SETTING_KEYS.DELETED_BUILTINS_SCOPED) : null;
      const reqCharBound = includeFolders ? stores.settings.get(SETTING_KEYS.CHAR_BOUND_FOLDERS) : null;
      const reqTombs = stores.settings.get(SETTING_KEYS.DELETED_TRACK_TOMBSTONES);
      const reqSyncMeta = stores.settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSyncMeta.onsuccess = () => {
        const rawTracks = reqAllTracks.result || [];
        const allBgmTracks = rawTracks.filter((t) => t && (!t.layer || t.layer === 'bgm'));
        const trackMap = new Map();
        rawTracks.forEach((t) => {
          if (t && t.id) trackMap.set(String(t.id), t);
        });

        const tombs = ensureTombstonesStructure(reqTombs.result && reqTombs.result.value);
        const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);

        const prevCustoms = reqCustoms ? (reqCustoms.result && reqCustoms.result.value) || [] : [];
        const prevOverrides = reqOverrides ? (reqOverrides.result && reqOverrides.result.value) || {} : {};
        const prevDeleted = reqDeleted ? (reqDeleted.result && reqDeleted.result.value) || {} : {};
        const prevCharBound = reqCharBound ? (reqCharBound.result && reqCharBound.result.value) || {} : {};

        const folderDraft = includeFolders
          ? {
              customFolders: cloneIdbValue(prevCustoms),
              scopedOverridesAll: cloneIdbValue(prevOverrides),
              deletedBuiltinsAll: cloneIdbValue(prevDeleted),
              charBoundFoldersAll: cloneIdbValue(prevCharBound),
              touchedCustoms: false,
              touchedOverrides: false,
              touchedDeletedBuiltins: false,
              touchedCharBound: false,
              creationSource: '',
              newlyCreatedLocalFolderId: ''
            }
          : null;

        let anyTrackSyncedChange = false;
        let anyPlayStatChange = false;

        const helpers = {
          allTracks: allBgmTracks.map(cloneIdbValue),
          syncMeta,
          tombs,
          folderDraft,
          upsertTrack(metaObj, creationSource = '') {
            if (!metaObj || !metaObj.id) return null;
            const prev = trackMap.get(String(metaObj.id)) || null;
            const { savedRec, syncedChanged } = upsertTrackRecordInTxSync({
              meta: metaObj,
              prevTrack: prev,
              syncMeta,
              tombs,
              fromServerSync,
              creationSource
            });
            stores.tracks.put(savedRec);
            trackMap.set(String(savedRec.id), savedRec);
            if (syncedChanged) anyTrackSyncedChange = true;
            return savedRec;
          },
          updateTrack(tid, mutFn) {
            const prev = trackMap.get(String(tid));
            if (!prev) return null;
            const copy = cloneIdbValue(prev);
            const r = mutFn(copy);
            if (r === false) return null;
            copy.id = String(tid);
            const changed = applyTrackFieldEditInTxSync({
              beforeRec: prev,
              afterRec: copy,
              syncMeta,
              tombs,
              fromServerSync
            });
            if (!fromServerSync) {
              const bCnt = Math.max(0, Math.floor(Number(prev.playCount) || 0));
              const aCnt = Math.max(0, Math.floor(Number(copy.playCount) || 0));
              const bLast = Math.max(0, Number(prev.lastPlayedAt) || 0);
              const aLast = Math.max(0, Number(copy.lastPlayedAt) || 0);
              if (aCnt !== bCnt || aLast !== bLast) {
                const curCid = syncMeta.clockState.clientId;
                const vec = normalizeTrackPlayVector(copy);
                copy.playBaseCount = vec.playBaseCount;
                copy.playByClient = vec.playByClient;
                copy.playCount = copy.playBaseCount + sumPlayByClientMap(copy.playByClient);
                const myVal = Math.max(0, Number(copy.playByClient[curCid]) || 0);
                const stamp = advanceHybridLamportClock(syncMeta, aLast, 0);
                let pmEntry = syncMeta.pendingMutations.tracks[copy.id];
                if (!pmEntry) {
                  pmEntry = { lifecycle: null, fields: {}, playStat: null, provenance: cloneIdbValue(copy._provenance) };
                  syncMeta.pendingMutations.tracks[copy.id] = pmEntry;
                }
                if (myVal > 0 || aLast > bLast) {
                  pmEntry.playStat = {
                    clientId: curCid,
                    targetClientCount: myVal,
                    lastPlayedAt: aLast,
                    stamp: cloneIdbValue(stamp),
                    uploadedToken: ''
                  };
                }
                anyPlayStatChange = true;
                anyTrackSyncedChange = true;
              }
            }
            stores.tracks.put(copy);
            trackMap.set(copy.id, copy);
            if (changed) anyTrackSyncedChange = true;
            return copy;
          },
          deleteTrack(tid) {
            const target = trackMap.get(String(tid));
            if (!target) return null;
            const others = [];
            trackMap.forEach((v, k) => {
              if (k !== String(tid) && v && (!v.layer || v.layer === 'bgm')) others.push(v);
            });
            const delInfo = deleteTrackRecordInTxSync({
              trk: target,
              otherTracks: others,
              tracksStore: stores.tracks,
              blobsStore: includeBlobs ? stores.blobs : null,
              syncMeta,
              tombs,
              fromServerSync
            });
            trackMap.delete(String(tid));
            if (!fromServerSync) anyTrackSyncedChange = true;
            return delInfo;
          },
          putBlob(blobKey, blob, mime = 'audio/mpeg') {
            if (includeBlobs && stores.blobs && blobKey && blob) {
              stores.blobs.put({ id: blobKey, blob, mime, updatedAt: Date.now() });
            }
          },
          deleteBlob(blobKey) {
            if (includeBlobs && stores.blobs && blobKey) {
              stores.blobs.delete(blobKey);
            }
          }
        };

        const userOut = batchFn(helpers);
        if (userOut === false) {
          setResult({ abortedLogical: true, result: null });
          return;
        }

        let anyFolderChanged = false;
        const liveTrackIdsSet = new Set();
        trackMap.forEach((v, k) => {
          if (v && (!v.layer || v.layer === 'bgm')) liveTrackIdsSet.add(k);
        });

        if (includeFolders && folderDraft) {
          const fDiff = applyFolderStateDiffInTxSync({
            prevCustoms,
            nextCustoms: folderDraft.touchedCustoms ? folderDraft.customFolders : undefined,
            prevOverrides,
            nextOverrides: folderDraft.touchedOverrides ? folderDraft.scopedOverridesAll : undefined,
            prevDeletedBuiltins: prevDeleted,
            nextDeletedBuiltins: folderDraft.touchedDeletedBuiltins ? folderDraft.deletedBuiltinsAll : undefined,
            prevCharBound,
            nextCharBound: folderDraft.touchedCharBound ? folderDraft.charBoundFoldersAll : undefined,
            tombs,
            syncMeta,
            fromServerSync,
            creationSource: folderDraft.creationSource,
            newlyCreatedLocalFolderId: folderDraft.newlyCreatedLocalFolderId,
            liveTrackIdsSet
          });
          if (folderDraft.touchedCustoms) {
            stores.settings.put({ key: SETTING_KEYS.CUSTOM_FOLDERS, value: fDiff.finalCustoms });
          }
          if (folderDraft.touchedOverrides) {
            stores.settings.put({ key: SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES, value: fDiff.finalOverrides });
          }
          if (folderDraft.touchedDeletedBuiltins) {
            stores.settings.put({ key: SETTING_KEYS.DELETED_BUILTINS_SCOPED, value: fDiff.finalDeletedBuiltins });
          }
          if (folderDraft.touchedCharBound) {
            stores.settings.put({ key: SETTING_KEYS.CHAR_BOUND_FOLDERS, value: fDiff.finalCharBound });
          }
          anyFolderChanged = fDiff.anySyncedFolderChanged;
        } else if (!fromServerSync && anyTrackSyncedChange) {
          compactPendingMutationsLosslessInTx(syncMeta, tombs, liveTrackIdsSet, null, null, false);
        }

        if (!fromServerSync) {
          stores.settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: tombs });
        }
        stores.settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });

        setResult({
          result: userOut,
          anyTrackSyncedChange,
          anyPlayStatChange,
          anyFolderChanged
        });
      };
    });

    if (!fromServerSync && txOut && !txOut.abortedLogical) {
      if (txOut.anyTrackSyncedChange || txOut.anyFolderChanged) {
        emitMutation({ kind: 'upsert' });
      } else if (txOut.anyPlayStatChange) {
        emitMutation({ kind: 'play_stat' });
      }
    }
    return txOut ? txOut.result : null;
  }

  async function deleteTrackLocalOnlyFromSync(trackId) {
    if (!trackId) return;
    await idb.runReadwriteTx(['tracks', 'blobs'], ({ tracks, blobs }) => {
      const reqAll = tracks.getAll();
      reqAll.onsuccess = () => {
        const all = (reqAll.result || []).filter((t) => t && (!t.layer || t.layer === 'bgm'));
        const trk = all.find((x) => x.id === trackId);
        if (!trk) {
          tracks.delete(trackId);
          return;
        }
        const otherTracks = all.filter((x) => x.id !== trackId);
        deleteTrackRecordInTxSync({
          trk,
          otherTracks,
          tracksStore: tracks,
          blobsStore: blobs,
          syncMeta: null,
          tombs: null,
          fromServerSync: true
        });
      };
    });
  }

  async function saveFallbackBlob(blobKey, blob, mime) {
    return idb.putBlobRaw(blobKey, blob, mime);
  }

  async function getFallbackBlob(blobKey) {
    return idb.getBlobRaw(blobKey);
  }

  async function deleteFallbackBlob(blobKey) {
    return idb.deleteBlobRaw(blobKey);
  }

  async function getAllNonUrlBlobIdsMap() {
    const keys = await idb.getAllBlobKeysRaw();
    const map = {};
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k && !k.startsWith(URL_AUDIO_CACHE_PREFIX)) {
        map[k] = 1;
      }
    }
    return map;
  }

  async function deleteTrackWithRefCleanup(trackId, opts = {}) {
    const onlyClearOfflineCacheKeepUrl = Boolean(opts.onlyClearOfflineCacheKeepUrl);
    const onPurgeUrls = typeof opts.onPurgeUrls === 'function' ? opts.onPurgeUrls : null;
    const onEvictMemoryBuffer = typeof opts.onEvictMemoryBuffer === 'function' ? opts.onEvictMemoryBuffer : null;

    if (onlyClearOfflineCacheKeepUrl) {
      const all = await getAllTracks();
      const trk = all.find((x) => x.id === trackId);
      if (!trk) return { deleted: false, freedBytes: 0, updatedCurrentTrack: null };
      const hasExternalUrl = Boolean(trk.originalUrl || trk.url);
      const u1 = trk.url ? normalizeAudioUrl(trk.url) : '';
      const u2 = trk.originalUrl ? normalizeAudioUrl(trk.originalUrl) : '';
      let freed = 0;
      let updatedSelf = null;
      if (isUrlOriginTrack(trk) && hasExternalUrl) {
        const sharedClearUrls = [u1, u2].filter(Boolean);
        if (onEvictMemoryBuffer) onEvictMemoryBuffer(trackId, sharedClearUrls);
        const affected = all.filter((item) => {
          if (!item || !isUrlOriginTrack(item)) return false;
          const iu = normalizeAudioUrl(item.url || item.originalUrl || '');
          return item.id === trackId || (iu && sharedClearUrls.includes(iu));
        });
        for (let ai = 0; ai < affected.length; ai++) {
          const at = affected[ai];
          freed = Math.max(freed, Number(at.browserCacheBytes) || Number(at.size) || 0);
          const updatedTrk = await updateTrackMeta(
            at.id,
            (rec) => {
              const cleanU = normalizeAudioUrl(rec.originalUrl || rec.url || at.originalUrl || at.url);
              if (!cleanU) return false;
              rec.originType = 'url';
              rec.originalUrl = cleanU;
              rec.url = cleanU;
              rec.autoCached = false;
              delete rec.corsStreamOnly;
              rec.browserCached = false;
              rec.browserCacheBytes = 0;
              rec.browserCachePct = 0;
              rec.sourceType = 'url';
              rec.serverFileName = '';
              rec.serverPath = '';
              rec.size = 0;
            },
            { browserCacheOnly: true }
          );
          if (at.id === trackId && updatedTrk) updatedSelf = updatedTrk;
        }
        if (sharedClearUrls.length > 0 && onPurgeUrls) {
          await onPurgeUrls(sharedClearUrls);
        }
      }
      return { deleted: false, freedBytes: freed, updatedCurrentTrack: updatedSelf };
    }

    // 彻底删除分支：第一步先执行单次 ['tracks', 'blobs', 'settings'] 原子事务落盘删除记录、墓碑与待同步日志（共享 Blob 原地保留）
    const fromServerSync = Boolean(opts.fromServerSync);
    const txRes = await idb.runReadwriteTx(
      ['tracks', 'blobs', 'settings'],
      ({ tracks, blobs, settings }, _tx, setResult) => {
        const reqAllTracks = tracks.getAll();
        const reqCustoms = settings.get(SETTING_KEYS.CUSTOM_FOLDERS);
        const reqCharBound = settings.get(SETTING_KEYS.CHAR_BOUND_FOLDERS);
        const reqTombs = settings.get(SETTING_KEYS.DELETED_TRACK_TOMBSTONES);
        const reqSyncMeta = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

        reqSyncMeta.onsuccess = () => {
          const all = (reqAllTracks.result || []).filter((t) => t && (!t.layer || t.layer === 'bgm'));
          const trk = all.find((x) => x.id === trackId);
          if (!trk) {
            setResult({ deleted: false });
            return;
          }
          const otherTracks = all.filter((x) => x.id !== trackId);
          const isUrlSharedWithOthers = (normU) => {
            if (!normU) return false;
            return otherTracks.some(
              (o) => normalizeAudioUrl(o.url || '') === normU || normalizeAudioUrl(o.originalUrl || '') === normU
            );
          };
          const safeDiskPath = getSafeCanonicalDiskPath(trk);
          const isDiskSharedWithOthers =
            Boolean(safeDiskPath) && otherTracks.some((o) => getSafeCanonicalDiskPath(o) === safeDiskPath);
          const u1 = trk.url ? normalizeAudioUrl(trk.url) : '';
          const u2 = trk.originalUrl ? normalizeAudioUrl(trk.originalUrl) : '';

          const urlsForCachePurge = [];
          if (u1 && !isUrlSharedWithOthers(u1)) urlsForCachePurge.push(u1);
          if (u2 && u2 !== u1 && !isUrlSharedWithOthers(u2)) urlsForCachePurge.push(u2);
          if (safeDiskPath && !isDiskSharedWithOthers) urlsForCachePurge.push(safeDiskPath);

          const tombs = ensureTombstonesStructure(reqTombs.result && reqTombs.result.value);
          const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);

          const delRefInfo = deleteTrackRecordInTxSync({
            trk,
            otherTracks,
            tracksStore: tracks,
            blobsStore: blobs,
            syncMeta,
            tombs,
            fromServerSync
          });

          if (!fromServerSync) {
            const liveTrackIdsSet = new Set(otherTracks.map((o) => o.id));
            const rawCustoms = (reqCustoms.result && reqCustoms.result.value) || [];
            const liveCustomIdsSet = new Set(
              (Array.isArray(rawCustoms) ? rawCustoms : []).map((f) => f && f.id).filter(Boolean)
            );
            const charBoundMap = (reqCharBound.result && reqCharBound.result.value) || {};
            compactPendingMutationsLosslessInTx(
              syncMeta,
              tombs,
              liveTrackIdsSet,
              liveCustomIdsSet,
              charBoundMap,
              false
            );
            settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: tombs });
            settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });
          }

          setResult({
            deleted: true,
            deletedTrack: Object.assign({}, trk),
            freedBytes: Number(trk.size) || Number(trk.browserCacheBytes) || 0,
            urlsForCachePurge,
            shouldDeleteDiskFile: Boolean(safeDiskPath && !isDiskSharedWithOthers),
            canonicalDiskFileName: getSafeCanonicalDiskFileName(trk),
            localRefKey: delRefInfo.localRefKey,
            localRefStillUsed: delRefInfo.localRefStillUsed
          });
        };
      }
    );

    if (!txRes || !txRes.deleted) {
      return { deleted: false, freedBytes: 0, updatedCurrentTrack: null };
    }

    // 第二步：IDB 原子事务已成功持久化，再安全执行内存缓冲驱逐、浏览器 URL 缓存释放与酒馆磁盘文件清理
    if (onEvictMemoryBuffer) {
      onEvictMemoryBuffer(trackId, txRes.urlsForCachePurge);
    }
    if (!txRes.localRefStillUsed && diskStore) {
      diskStore.removeLiveSessionRef(txRes.localRefKey);
    }
    if (txRes.urlsForCachePurge.length > 0 && onPurgeUrls) {
      await onPurgeUrls(txRes.urlsForCachePurge);
    }
    if (txRes.shouldDeleteDiskFile && diskStore && txRes.canonicalDiskFileName) {
      await diskStore.deleteDiskAudioByName(txRes.canonicalDiskFileName);
    }
    if (!fromServerSync) {
      emitMutation({ kind: 'delete', trackId });
    }

    return {
      deleted: true,
      deletedTrack: txRes.deletedTrack || null,
      freedBytes: txRes.freedBytes,
      updatedCurrentTrack: null
    };
  }

  return {
    setMutationHook,
    getSyncClientId,
    markEntitiesEnteredSyncPreFlight,
    getAllTracks,
    getTracksByChar,
    getTrackById,
    saveTrackMeta,
    updateTrackMeta,
    incrementTrackPlayCountAtomic,
    mutateTracksAtomic,
    deleteTrackLocalOnlyFromSync,
    saveFallbackBlob,
    getFallbackBlob,
    deleteFallbackBlob,
    getAllNonUrlBlobIdsMap,
    deleteTrackWithRefCleanup
  };
}
