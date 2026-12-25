/**
 * @module src/storage/folder-repository
 * @layer Storage (Layer 2B)
 * @responsibility 8大内置分类、作用域级覆写/软删除、角色专属自定义分类、签名去重合并、可见性计算、
 *   以及跨 settings/tracks 单事务原子状态戳（folderItemStamps）、单调来源追踪（_provenance）与待同步日志提交
 * @dependencies ../core/constants.js, ../core/utils.js, ./idb-adapter.js
 * @publicExports normalizeFolderKeywordsForCompare, buildFolderContentSignature,
 *   dedupeFolderListBySignatureSync, getFoldersVisibleForScope, applyFolderStateDiffInTxSync,
 *   applyTrackFieldEditInTxSync, createFolderRepository
 */

import {
  BUILTIN_FOLDERS,
  LEGACY_BUILTIN_REMAP,
  GLOBAL_CHAR_FAV_FOLDER_ID,
  SETTING_KEYS
} from '../core/constants.js?v=1.2.16';
import {
  isUnsafeObjKey,
  safeCssColor,
  sanitizeScopeKey,
  sanitizeBuiltinOverridesMap,
  sanitizeCustomFolderForExport
} from '../core/utils.js?v=1.2.16';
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
  deepEqualSyncVal,
  compactPendingMutationsLosslessInTx
} from './idb-adapter.js?v=1.2.16';

export function normalizeFolderKeywordsForCompare(rawKw) {
  const tokens = String(rawKw || '')
    .split(/[,，、;；\r\n]+/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(tokens)).sort().join(', ');
}

export function buildFolderContentSignature(folderObj) {
  if (!folderObj) return '';
  const lbl = String(folderObj.label || '').trim();
  const col = safeCssColor(folderObj.color, '#a78bfa').trim().toLowerCase();
  const kw = normalizeFolderKeywordsForCompare(folderObj.keywords || '');
  return `${lbl}||${col}||${kw}`;
}

export function dedupeFolderListBySignatureSync(foldersList) {
  const seenSigs = new Set();
  const out = [];
  (foldersList || []).forEach((f) => {
    if (!f || !f.id) return;
    const sig = buildFolderContentSignature(f);
    if (sig && seenSigs.has(sig)) return;
    if (sig) seenSigs.add(sig);
    out.push(f);
  });
  return out;
}

export function getFoldersVisibleForScope(allFolders, scopeKey, charBoundFoldersMap, scopeTracks) {
  const isGlobalView = !scopeKey || scopeKey === '__GLOBAL__';
  if (isGlobalView) {
    return dedupeFolderListBySignatureSync(
      (allFolders || []).filter((f) => {
        if (!f || f.id === GLOBAL_CHAR_FAV_FOLDER_ID) return false;
        if (f.builtin) return true;
        return f.scopeKey === '__GLOBAL__' || f.scopeKey === '__ALL__' || !f.scopeKey;
      })
    );
  }

  const hasExplicitBound = Boolean(charBoundFoldersMap && Array.isArray(charBoundFoldersMap[scopeKey]));
  const allowedIds = new Set(hasExplicitBound ? charBoundFoldersMap[scopeKey] : ['default']);

  if (Array.isArray(scopeTracks)) {
    scopeTracks.forEach((t) => {
      if (t && t.mood) {
        const normMood = LEGACY_BUILTIN_REMAP[t.mood] || t.mood;
        allowedIds.add(normMood);
      }
    });
  }

  return dedupeFolderListBySignatureSync(
    (allFolders || []).filter((f) => {
      if (!f.builtin && f.scopeKey === scopeKey) return true;
      if (f.builtin && allowedIds.has(f.id)) return true;
      return false;
    })
  );
}

function cleanScopedOverridesMapLocal(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  Object.keys(rawMap).forEach((sk) => {
    if (!sk || isUnsafeObjKey(sk)) return;
    const val = rawMap[sk];
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const cleanSk = sanitizeBuiltinOverridesMap(val);
      if (Object.keys(cleanSk).length > 0) {
        out[sk] = cleanSk;
      }
    }
  });
  return out;
}

function cleanScopedStringArraysMapLocal(rawMap, preserveEmptyArrays = true) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  Object.keys(rawMap).forEach((sk) => {
    if (!sk || isUnsafeObjKey(sk)) return;
    const arr = rawMap[sk];
    if (Array.isArray(arr)) {
      const uniq = Array.from(
        new Set(arr.map((x) => String(x || '').trim()).filter((x) => x && !isUnsafeObjKey(x)))
      ).sort();
      if (uniq.length > 0 || preserveEmptyArrays) {
        out[sk] = uniq;
      }
    }
  });
  return out;
}

export function applyTrackFieldEditInTxSync({
  beforeRec,
  afterRec,
  syncMeta,
  tombs,
  fromServerSync = false
}) {
  if (!afterRec || !afterRec.id) return false;
  const tid = String(afterRec.id);
  const prevPending = syncMeta.pendingMutations.tracks[tid];
  const hadTomb = Boolean(tombs.tracks[tid]) || Boolean(prevPending && prevPending.lifecycle && prevPending.lifecycle.op === 'delete');

  // 单调保护 _provenance：编辑操作绝不允许重置 everEnteredSync 或篡改来源
  afterRec._provenance = computeMonotonicProvenance({
    id: tid,
    isFolder: false,
    prevEntityProv: beforeRec ? beforeRec._provenance : afterRec._provenance,
    prevPendingProv: prevPending ? prevPending.provenance : undefined,
    hadTombstone: hadTomb,
    existedBefore: true,
    fromServerSync,
    currentClientId: syncMeta.clockState.clientId
  });

  if (fromServerSync) {
    if (!afterRec.updatedAt) {
      afterRec.updatedAt = Number(afterRec.addedAt) || Date.now();
    }
    return false;
  }

  if (!afterRec.fieldStamps || typeof afterRec.fieldStamps !== 'object') {
    afterRec.fieldStamps = beforeRec && beforeRec.fieldStamps ? cloneIdbValue(beforeRec.fieldStamps) : {};
  }

  const changedGroups = [];
  let maxKnownFieldTs = sanitizeLogicalTs(beforeRec && beforeRec.updatedAt, 0);
  for (let i = 0; i < TRACK_SYNC_FIELD_GROUPS.length; i++) {
    const fg = TRACK_SYNC_FIELD_GROUPS[i];
    const prevVal = extractTrackFieldGroupValue(beforeRec, fg);
    const nextVal = extractTrackFieldGroupValue(afterRec, fg);
    if (!deepEqualSyncVal(prevVal, nextVal)) {
      changedGroups.push({ fg, prevVal, nextVal });
      const oldFgTs = sanitizeLogicalTs(beforeRec && beforeRec.fieldStamps && beforeRec.fieldStamps[fg]?.ts, 0);
      if (oldFgTs > maxKnownFieldTs) maxKnownFieldTs = oldFgTs;
    }
  }

  if (changedGroups.length === 0) {
    return false;
  }

  const stamp = advanceHybridLamportClock(syncMeta, maxKnownFieldTs, sanitizeLogicalTs(tombs.tracks[tid], 0));
  afterRec.updatedAt = Math.max(sanitizeLogicalTs(afterRec.updatedAt, 0), stamp.ts);

  let pmEntry = syncMeta.pendingMutations.tracks[tid];
  if (!pmEntry || typeof pmEntry !== 'object') {
    pmEntry = {
      lifecycle: null,
      fields: {},
      playStat: null,
      provenance: cloneIdbValue(afterRec._provenance)
    };
    syncMeta.pendingMutations.tracks[tid] = pmEntry;
  } else {
    pmEntry.provenance = cloneIdbValue(afterRec._provenance);
    if (!pmEntry.fields || typeof pmEntry.fields !== 'object') pmEntry.fields = {};
  }

  if (pmEntry.lifecycle && (pmEntry.lifecycle.op === 'upsert' || pmEntry.lifecycle.op === 'restore')) {
    pmEntry.lifecycle.stamp = cloneIdbValue(stamp);
    pmEntry.lifecycle.uploadedToken = '';
  }

  for (let i = 0; i < changedGroups.length; i++) {
    const { fg, prevVal, nextVal } = changedGroups[i];
    afterRec.fieldStamps[fg] = cloneIdbValue(stamp);
    const existingFieldPending = pmEntry.fields[fg];
    // 连续多次修改同一字段时，原地折叠并严格保留最初未确认前的 prevValue
    const basePrevVal =
      existingFieldPending && Object.prototype.hasOwnProperty.call(existingFieldPending, 'prevValue')
        ? existingFieldPending.prevValue
        : cloneIdbValue(prevVal);
    pmEntry.fields[fg] = {
      prevValue: basePrevVal,
      value: cloneIdbValue(nextVal),
      stamp: cloneIdbValue(stamp),
      uploadedToken: ''
    };
  }

  return true;
}

export function applyFolderStateDiffInTxSync({
  prevCustoms,
  nextCustoms,
  prevOverrides,
  nextOverrides,
  prevDeletedBuiltins,
  nextDeletedBuiltins,
  prevCharBound,
  nextCharBound,
  tombs,
  syncMeta,
  fromServerSync = false,
  creationSource = '',
  newlyCreatedLocalFolderId = '',
  liveTrackIdsSet = null
}) {
  const prevCustomArr = Array.isArray(prevCustoms) ? prevCustoms : [];
  const prevCustomMap = new Map();
  prevCustomArr.forEach((f) => {
    if (f && typeof f === 'object' && f.id && !isUnsafeObjKey(String(f.id))) {
      prevCustomMap.set(String(f.id), f);
    }
  });

  const cleanNextCustoms = [];
  const nextCustomMap = new Map();
  if (nextCustoms !== undefined) {
    (Array.isArray(nextCustoms) ? nextCustoms : []).forEach((f) => {
      const cleanExport = sanitizeCustomFolderForExport(f);
      if (!cleanExport || nextCustomMap.has(cleanExport.id)) return;
      const fid = cleanExport.id;
      const prevF = prevCustomMap.get(fid);
      const prevPending = syncMeta.pendingMutations.folders.custom[fid];
      const prevStamp = syncMeta.folderItemStamps.custom[fid];
      const hadTomb =
        Boolean(tombs.folders[fid]) ||
        Boolean(prevPending && prevPending.active === false) ||
        Boolean(prevStamp && prevStamp.active === false);

      const effCreationSource =
        !prevF && !prevPending && !hadTomb && creationSource === 'LOCAL_USER_CREATED' && fid === newlyCreatedLocalFolderId
          ? 'LOCAL_USER_CREATED'
          : (creationSource === 'PACK_OR_CARD_IMPORT' ? 'PACK_OR_CARD_IMPORT' : '');

      const prov = computeMonotonicProvenance({
        id: fid,
        isFolder: true,
        prevEntityProv: prevF ? prevF._provenance : undefined,
        prevPendingProv: prevPending ? prevPending.provenance : undefined,
        hadTombstone: hadTomb,
        existedBefore: Boolean(prevF),
        creationSource: effCreationSource,
        fromServerSync,
        currentClientId: syncMeta.clockState.clientId
      });

      const storedItem = Object.assign({}, cleanExport, { _provenance: prov });
      cleanNextCustoms.push(storedItem);
      nextCustomMap.set(fid, storedItem);
    });
  }

  const finalCustoms = nextCustoms !== undefined ? cleanNextCustoms : prevCustomArr;
  const finalOverrides =
    nextOverrides !== undefined ? cleanScopedOverridesMapLocal(nextOverrides) : cleanScopedOverridesMapLocal(prevOverrides);
  const finalDeletedBuiltins =
    nextDeletedBuiltins !== undefined
      ? cleanScopedStringArraysMapLocal(nextDeletedBuiltins, false)
      : cleanScopedStringArraysMapLocal(prevDeletedBuiltins, false);
  const finalCharBound =
    nextCharBound !== undefined
      ? cleanScopedStringArraysMapLocal(nextCharBound, true)
      : cleanScopedStringArraysMapLocal(prevCharBound, true);

  let anySyncedFolderChanged = false;

  if (!fromServerSync) {
    // 1) 自定义分类新增、编辑与删除状态戳（注意：folderItemStamps 绝不挂载 _provenance！）
    if (nextCustoms !== undefined) {
      nextCustomMap.forEach((nextF, fid) => {
        const prevF = prevCustomMap.get(fid);
        const prevClean = prevF ? sanitizeCustomFolderForExport(prevF) : null;
        const nextClean = sanitizeCustomFolderForExport(nextF);
        const prevStamp = syncMeta.folderItemStamps.custom[fid];
        const prevTombTs = sanitizeLogicalTs(tombs.folders[fid], 0);
        const wasDeleted = prevTombTs > 0 || Boolean(prevStamp && prevStamp.active === false);

        if (!prevClean || wasDeleted || !deepEqualSyncVal(prevClean, nextClean)) {
          const stamp = advanceHybridLamportClock(syncMeta, prevStamp ? prevStamp.ts : 0, prevTombTs);
          const createdTs = (prevStamp && sanitizeLogicalTs(prevStamp.createdTs, 0)) || stamp.ts;
          // 严格物理隔离：folderItemStamps 仅含 { ts, clientId, opSeq, active, value, createdTs }
          syncMeta.folderItemStamps.custom[fid] = {
            ts: stamp.ts,
            clientId: stamp.cid,
            opSeq: stamp.opSeq,
            active: true,
            value: nextClean,
            createdTs
          };
          if (tombs.folders[fid]) {
            delete tombs.folders[fid];
          }
          const existingPm = syncMeta.pendingMutations.folders.custom[fid];
          syncMeta.pendingMutations.folders.custom[fid] = {
            active: true,
            prevActive: existingPm && existingPm.prevActive !== undefined ? existingPm.prevActive : Boolean(prevClean && !wasDeleted),
            prevValue: existingPm && existingPm.prevValue !== undefined ? existingPm.prevValue : prevClean,
            value: nextClean,
            stamp: cloneIdbValue(stamp),
            uploadedToken: '',
            provenance: cloneIdbValue(nextF._provenance)
          };
          anySyncedFolderChanged = true;
        }
      });

      prevCustomMap.forEach((prevF, fid) => {
        if (nextCustomMap.has(fid)) return;
        const prevClean = sanitizeCustomFolderForExport(prevF);
        const existingPm = syncMeta.pendingMutations.folders.custom[fid];
        const inheritedProv = normalizeProvenance(
          prevF._provenance !== undefined ? prevF._provenance : existingPm ? existingPm.provenance : null
        );
        const prevStamp = syncMeta.folderItemStamps.custom[fid];
        const prevTombTs = sanitizeLogicalTs(tombs.folders[fid], 0);
        const stamp = advanceHybridLamportClock(syncMeta, prevStamp ? prevStamp.ts : 0, prevTombTs);

        tombs.folders[fid] = stamp.ts;
        syncMeta.folderItemStamps.custom[fid] = {
          ts: stamp.ts,
          clientId: stamp.cid,
          opSeq: stamp.opSeq,
          active: false,
          value: null
        };
        syncMeta.pendingMutations.folders.custom[fid] = {
          active: false,
          prevActive: existingPm && existingPm.prevActive !== undefined ? existingPm.prevActive : true,
          prevValue: existingPm && existingPm.prevValue !== undefined ? existingPm.prevValue : prevClean,
          value: null,
          stamp: cloneIdbValue(stamp),
          uploadedToken: '',
          provenance: inheritedProv
        };
        anySyncedFolderChanged = true;
      });
    }

    // 2) 作用域级内置分类覆写（含恢复出厂清空为 {} 时的 active: false 状态戳）
    if (nextOverrides !== undefined) {
      const cleanPrevOv = cleanScopedOverridesMapLocal(prevOverrides);
      const ovKeys = new Set();
      Object.keys(cleanPrevOv).forEach((sk) => {
        Object.keys(cleanPrevOv[sk]).forEach((bid) => ovKeys.add(`${sk}::${bid}`));
      });
      Object.keys(finalOverrides).forEach((sk) => {
        Object.keys(finalOverrides[sk]).forEach((bid) => ovKeys.add(`${sk}::${bid}`));
      });

      ovKeys.forEach((compKey) => {
        const sepIdx = compKey.lastIndexOf('::');
        if (sepIdx <= 0) return;
        const sk = compKey.slice(0, sepIdx);
        const bid = compKey.slice(sepIdx + 2);
        const pVal = (cleanPrevOv[sk] && cleanPrevOv[sk][bid]) || null;
        const nVal = (finalOverrides[sk] && finalOverrides[sk][bid]) || null;
        if (!deepEqualSyncVal(pVal, nVal)) {
          const prevStamp = syncMeta.folderItemStamps.overrides[compKey];
          const stamp = advanceHybridLamportClock(syncMeta, prevStamp ? prevStamp.ts : 0, 0);
          const nextActive = Boolean(nVal);
          syncMeta.folderItemStamps.overrides[compKey] = {
            ts: stamp.ts,
            clientId: stamp.cid,
            opSeq: stamp.opSeq,
            active: nextActive,
            value: nextActive ? cloneIdbValue(nVal) : null
          };
          const existingPm = syncMeta.pendingMutations.folders.overrides[compKey];
          syncMeta.pendingMutations.folders.overrides[compKey] = {
            active: nextActive,
            prevActive: existingPm && existingPm.prevActive !== undefined ? existingPm.prevActive : Boolean(pVal),
            prevValue: existingPm && existingPm.prevValue !== undefined ? existingPm.prevValue : cloneIdbValue(pVal),
            value: nextActive ? cloneIdbValue(nVal) : null,
            stamp: cloneIdbValue(stamp),
            uploadedToken: ''
          };
          anySyncedFolderChanged = true;
        }
      });
    }

    // 3) 软删除内置分类（active: true=已软删隐藏, false=已恢复显示）
    if (nextDeletedBuiltins !== undefined) {
      const cleanPrevDel = cleanScopedStringArraysMapLocal(prevDeletedBuiltins, false);
      const prevSet = new Set();
      const nextSet = new Set();
      Object.keys(cleanPrevDel).forEach((sk) => {
        cleanPrevDel[sk].forEach((bid) => prevSet.add(`${sk}::${bid}`));
      });
      Object.keys(finalDeletedBuiltins).forEach((sk) => {
        finalDeletedBuiltins[sk].forEach((bid) => nextSet.add(`${sk}::${bid}`));
      });
      const allDelKeys = new Set([...prevSet, ...nextSet]);
      allDelKeys.forEach((compKey) => {
        const wasDel = prevSet.has(compKey);
        const nowDel = nextSet.has(compKey);
        if (wasDel !== nowDel) {
          const prevStamp = syncMeta.folderItemStamps.deletedBuiltins[compKey];
          const stamp = advanceHybridLamportClock(syncMeta, prevStamp ? prevStamp.ts : 0, 0);
          syncMeta.folderItemStamps.deletedBuiltins[compKey] = {
            ts: stamp.ts,
            clientId: stamp.cid,
            opSeq: stamp.opSeq,
            active: nowDel,
            value: null
          };
          const existingPm = syncMeta.pendingMutations.folders.deletedBuiltins[compKey];
          syncMeta.pendingMutations.folders.deletedBuiltins[compKey] = {
            active: nowDel,
            prevActive: existingPm && existingPm.prevActive !== undefined ? existingPm.prevActive : wasDel,
            prevValue: null,
            value: null,
            stamp: cloneIdbValue(stamp),
            uploadedToken: ''
          };
          anySyncedFolderChanged = true;
        }
      });
    }

    // 4) 角色绑定分类（active: true=已绑定, false=已解绑）
    if (nextCharBound !== undefined) {
      const cleanPrevBound = cleanScopedStringArraysMapLocal(prevCharBound, true);
      const prevSet = new Set();
      const nextSet = new Set();
      Object.keys(cleanPrevBound).forEach((sk) => {
        cleanPrevBound[sk].forEach((fid) => prevSet.add(`${sk}::${fid}`));
      });
      Object.keys(finalCharBound).forEach((sk) => {
        finalCharBound[sk].forEach((fid) => nextSet.add(`${sk}::${fid}`));
      });
      const allBoundKeys = new Set([...prevSet, ...nextSet]);
      allBoundKeys.forEach((compKey) => {
        const wasBound = prevSet.has(compKey);
        const nowBound = nextSet.has(compKey);
        if (wasBound !== nowBound) {
          const prevStamp = syncMeta.folderItemStamps.charBound[compKey];
          const stamp = advanceHybridLamportClock(syncMeta, prevStamp ? prevStamp.ts : 0, 0);
          syncMeta.folderItemStamps.charBound[compKey] = {
            ts: stamp.ts,
            clientId: stamp.cid,
            opSeq: stamp.opSeq,
            active: nowBound,
            value: null
          };
          const existingPm = syncMeta.pendingMutations.folders.charBound[compKey];
          syncMeta.pendingMutations.folders.charBound[compKey] = {
            active: nowBound,
            prevActive: existingPm && existingPm.prevActive !== undefined ? existingPm.prevActive : wasBound,
            prevValue: null,
            value: null,
            stamp: cloneIdbValue(stamp),
            uploadedToken: ''
          };
          anySyncedFolderChanged = true;
        }
      });
    }

    if (anySyncedFolderChanged) {
      syncMeta.foldersUpdatedAt = Math.max(
        sanitizeLogicalTs(syncMeta.foldersUpdatedAt, 0),
        sanitizeLogicalTs(syncMeta.clockState.lastTs, Date.now())
      );
      const liveCustomIdsSet = new Set(finalCustoms.map((f) => f && f.id).filter(Boolean));
      compactPendingMutationsLosslessInTx(
        syncMeta,
        tombs,
        liveTrackIdsSet,
        liveCustomIdsSet,
        finalCharBound,
        false
      );
    }
  }

  return {
    finalCustoms,
    finalOverrides,
    finalDeletedBuiltins,
    finalCharBound,
    anySyncedFolderChanged
  };
}

export function createFolderRepository({ idb, trackRepo }) {
  let mutationHook = null;

  function setMutationHook(fn) {
    mutationHook = typeof fn === 'function' ? fn : null;
  }

  function emitFolderMutation(payload = { kind: 'folders' }) {
    if (mutationHook) {
      try {
        mutationHook(payload);
      } catch (_) {}
    }
  }

  async function loadFolderConfigState(activeScopeKey) {
    const saved = await idb.getSettingRaw(SETTING_KEYS.CUSTOM_FOLDERS, []);
    const scopedOverridesAll = (await idb.getSettingRaw(SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES, {})) || {};
    const deletedBuiltinsAll = (await idb.getSettingRaw(SETTING_KEYS.DELETED_BUILTINS_SCOPED, {})) || {};
    const charBoundFoldersAll = (await idb.getSettingRaw(SETTING_KEYS.CHAR_BOUND_FOLDERS, {})) || {};

    const scopeOv =
      activeScopeKey && !isUnsafeObjKey(activeScopeKey) && scopedOverridesAll[activeScopeKey]
        ? scopedOverridesAll[activeScopeKey]
        : {};
    const deletedSet = new Set(
      activeScopeKey && Array.isArray(deletedBuiltinsAll[activeScopeKey])
        ? deletedBuiltinsAll[activeScopeKey]
        : []
    );

    const mergedBuiltins = BUILTIN_FOLDERS.filter((bf) => !deletedSet.has(bf.id)).map((bf) => {
      const ov = Object.prototype.hasOwnProperty.call(scopeOv, bf.id) ? scopeOv[bf.id] : null;
      return ov
        ? Object.assign({}, bf, sanitizeBuiltinOverridesMap({ [bf.id]: ov })[bf.id] || {}, { id: bf.id, builtin: true })
        : Object.assign({}, bf);
    });

    const customs = (Array.isArray(saved) ? saved : [])
      .map((f) => sanitizeCustomFolderForExport(f))
      .filter(Boolean);

    return {
      allFolders: mergedBuiltins.concat(customs),
      charBoundFoldersAll,
      scopedOverridesAll,
      deletedBuiltinsAll,
      customs
    };
  }

  async function loadAllFolders(activeScopeKey) {
    const res = await loadFolderConfigState(activeScopeKey);
    return res.allFolders;
  }

  async function getCustomFoldersRaw() {
    return (await idb.getSettingRaw(SETTING_KEYS.CUSTOM_FOLDERS, [])) || [];
  }

  /**
   * 跨四类分类设置 + 墓碑 + 同步元数据的单次 'settings' readwrite 原子事务
   */
  async function mutateFolderStateAtomic(mutatorFn, opts = {}) {
    const fromServerSync = Boolean(opts.fromServerSync);
    const deleteSettingKeys = Array.isArray(opts.deleteSettingKeys) ? opts.deleteSettingKeys : [];
    const extraSettingsToPut = Array.isArray(opts.extraSettingsToPut) ? opts.extraSettingsToPut : [];

    const txRes = await idb.runReadwriteTx(['settings'], ({ settings }, _tx, setResult) => {
      const reqCustoms = settings.get(SETTING_KEYS.CUSTOM_FOLDERS);
      const reqOverrides = settings.get(SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES);
      const reqDeleted = settings.get(SETTING_KEYS.DELETED_BUILTINS_SCOPED);
      const reqCharBound = settings.get(SETTING_KEYS.CHAR_BOUND_FOLDERS);
      const reqTombs = settings.get(SETTING_KEYS.DELETED_TRACK_TOMBSTONES);
      const reqSyncMeta = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSyncMeta.onsuccess = () => {
        const prevCustoms = (reqCustoms.result && reqCustoms.result.value) || [];
        const prevOverrides = (reqOverrides.result && reqOverrides.result.value) || {};
        const prevDeletedBuiltins = (reqDeleted.result && reqDeleted.result.value) || {};
        const prevCharBound = (reqCharBound.result && reqCharBound.result.value) || {};
        const tombs = ensureTombstonesStructure(reqTombs.result && reqTombs.result.value);
        const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);

        const draft = {
          customFolders: cloneIdbValue(prevCustoms),
          scopedOverridesAll: cloneIdbValue(prevOverrides),
          deletedBuiltinsAll: cloneIdbValue(prevDeletedBuiltins),
          charBoundFoldersAll: cloneIdbValue(prevCharBound)
        };

        const mutOut = mutatorFn(draft, { tombs, syncMeta });
        if (mutOut === false) {
          setResult({ changed: false, result: null });
          return;
        }

        const diff = applyFolderStateDiffInTxSync({
          prevCustoms,
          nextCustoms: opts.touchCustoms === false ? undefined : draft.customFolders,
          prevOverrides,
          nextOverrides: opts.touchOverrides === false ? undefined : draft.scopedOverridesAll,
          prevDeletedBuiltins,
          nextDeletedBuiltins: opts.touchDeletedBuiltins === false ? undefined : draft.deletedBuiltinsAll,
          prevCharBound,
          nextCharBound: opts.touchCharBound === false ? undefined : draft.charBoundFoldersAll,
          tombs,
          syncMeta,
          fromServerSync,
          creationSource: String((mutOut && mutOut.creationSource) || opts.creationSource || ''),
          newlyCreatedLocalFolderId: String(
            (mutOut && mutOut.newlyCreatedLocalFolderId) || opts.newlyCreatedLocalFolderId || ''
          )
        });

        if (opts.touchCustoms !== false) {
          settings.put({ key: SETTING_KEYS.CUSTOM_FOLDERS, value: diff.finalCustoms });
        }
        if (opts.touchOverrides !== false) {
          settings.put({ key: SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES, value: diff.finalOverrides });
        }
        if (opts.touchDeletedBuiltins !== false) {
          settings.put({ key: SETTING_KEYS.DELETED_BUILTINS_SCOPED, value: diff.finalDeletedBuiltins });
        }
        if (opts.touchCharBound !== false) {
          settings.put({ key: SETTING_KEYS.CHAR_BOUND_FOLDERS, value: diff.finalCharBound });
        }

        for (let i = 0; i < extraSettingsToPut.length; i++) {
          const kv = extraSettingsToPut[i];
          if (kv && kv.key) settings.put({ key: kv.key, value: kv.value });
        }
        for (let i = 0; i < deleteSettingKeys.length; i++) {
          if (deleteSettingKeys[i]) settings.delete(deleteSettingKeys[i]);
        }

        if (!fromServerSync) {
          settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: tombs });
        }
        settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });

        setResult({
          changed: diff.anySyncedFolderChanged,
          result: mutOut !== undefined ? mutOut : draft
        });
      };
    });

    if (!fromServerSync && txRes && txRes.changed) {
      emitFolderMutation({ kind: 'folders' });
    }
    return txRes ? txRes.result : null;
  }

  async function saveCustomFoldersRaw(customList, opts = {}) {
    await mutateFolderStateAtomic(
      (draft) => {
        draft.customFolders = Array.isArray(customList) ? customList : [];
      },
      Object.assign({}, opts, {
        touchCustoms: true,
        touchOverrides: false,
        touchDeletedBuiltins: false,
        touchCharBound: false
      })
    );
  }

  async function getScopedBuiltinOverridesAll() {
    return (await idb.getSettingRaw(SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES, {})) || {};
  }

  async function saveScopedBuiltinOverridesAll(map, opts = {}) {
    await mutateFolderStateAtomic(
      (draft) => {
        draft.scopedOverridesAll = map || {};
      },
      Object.assign({}, opts, {
        touchCustoms: false,
        touchOverrides: true,
        touchDeletedBuiltins: false,
        touchCharBound: false
      })
    );
  }

  async function getDeletedBuiltinsAll() {
    return (await idb.getSettingRaw(SETTING_KEYS.DELETED_BUILTINS_SCOPED, {})) || {};
  }

  async function saveDeletedBuiltinsAll(map, opts = {}) {
    await mutateFolderStateAtomic(
      (draft) => {
        draft.deletedBuiltinsAll = map || {};
      },
      Object.assign({}, opts, {
        touchCustoms: false,
        touchOverrides: false,
        touchDeletedBuiltins: true,
        touchCharBound: false
      })
    );
  }

  async function getCharBoundFoldersAll() {
    return (await idb.getSettingRaw(SETTING_KEYS.CHAR_BOUND_FOLDERS, {})) || {};
  }

  async function saveCharBoundFoldersAll(map, opts = {}) {
    await mutateFolderStateAtomic(
      (draft) => {
        draft.charBoundFoldersAll = map || {};
      },
      Object.assign({}, opts, {
        touchCustoms: false,
        touchOverrides: false,
        touchDeletedBuiltins: false,
        touchCharBound: true
      })
    );
  }

  /**
   * 删除分类（自定义或内置软删）+ 角色解绑 + 所属曲目回退分类迁移 单次 ['tracks', 'settings'] 原子事务
   */
  async function deleteFolderAndRemapTracksAtomic({ targetScope, folderId, isBuiltin, visibleFolderIdsBefore = [] }) {
    if (!folderId) return { fallbackMood: 'default', remappedTracks: 0 };
    const normScope = sanitizeScopeKey(targetScope, '__GLOBAL__');

    const txOut = await idb.runReadwriteTx(['tracks', 'settings'], ({ tracks, settings }, _tx, setResult) => {
      const reqAllTracks = tracks.getAll();
      const reqCustoms = settings.get(SETTING_KEYS.CUSTOM_FOLDERS);
      const reqOverrides = settings.get(SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES);
      const reqDeleted = settings.get(SETTING_KEYS.DELETED_BUILTINS_SCOPED);
      const reqCharBound = settings.get(SETTING_KEYS.CHAR_BOUND_FOLDERS);
      const reqTombs = settings.get(SETTING_KEYS.DELETED_TRACK_TOMBSTONES);
      const reqSyncMeta = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSyncMeta.onsuccess = () => {
        const allRawTracks = (reqAllTracks.result || []).filter((t) => t && (!t.layer || t.layer === 'bgm'));
        const prevCustoms = (reqCustoms.result && reqCustoms.result.value) || [];
        const prevOverrides = (reqOverrides.result && reqOverrides.result.value) || {};
        const prevDeleted = (reqDeleted.result && reqDeleted.result.value) || {};
        const prevCharBound = (reqCharBound.result && reqCharBound.result.value) || {};
        const tombs = ensureTombstonesStructure(reqTombs.result && reqTombs.result.value);
        const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);

        let nextCustoms = cloneIdbValue(prevCustoms);
        const nextDeleted = cloneIdbValue(prevDeleted);
        const nextCharBound = cloneIdbValue(prevCharBound);

        if (isBuiltin) {
          const curList = Array.isArray(nextDeleted[normScope]) ? nextDeleted[normScope].slice() : [];
          if (!curList.includes(folderId)) curList.push(folderId);
          nextDeleted[normScope] = curList;
        } else {
          nextCustoms = nextCustoms.filter((c) => {
            if (!c || c.id !== folderId) return true;
            const fScope = !c.scopeKey || c.scopeKey === '__ALL__' ? '__GLOBAL__' : sanitizeScopeKey(c.scopeKey, '__GLOBAL__');
            return fScope !== normScope;
          });
        }

        if (normScope !== '__GLOBAL__') {
          const baseList = Array.isArray(nextCharBound[normScope])
            ? nextCharBound[normScope]
            : visibleFolderIdsBefore;
          nextCharBound[normScope] = baseList.filter((fid) => fid !== folderId);
        }

        const deletedSetAfter = new Set(Array.isArray(nextDeleted[normScope]) ? nextDeleted[normScope] : []);
        const scopeOvAfter =
          prevOverrides[normScope] && typeof prevOverrides[normScope] === 'object' ? prevOverrides[normScope] : {};
        const mergedBuiltinsAfter = BUILTIN_FOLDERS.filter((bf) => !deletedSetAfter.has(bf.id)).map((bf) => {
          const ov = Object.prototype.hasOwnProperty.call(scopeOvAfter, bf.id) ? scopeOvAfter[bf.id] : null;
          return ov
            ? Object.assign({}, bf, sanitizeBuiltinOverridesMap({ [bf.id]: ov })[bf.id] || {}, { id: bf.id, builtin: true })
            : Object.assign({}, bf);
        });
        const cleanCustomsAfter = nextCustoms.map((c) => sanitizeCustomFolderForExport(c)).filter(Boolean);
        const remainingVisible = getFoldersVisibleForScope(
          mergedBuiltinsAfter.concat(cleanCustomsAfter),
          normScope,
          nextCharBound,
          []
        );
        const fallbackMood = (
          remainingVisible.find((f) => f.id === 'default') ||
          remainingVisible[0] || { id: 'default' }
        ).id;

        const liveTrackIdsSet = new Set(allRawTracks.map((t) => t.id));
        const folderDiff = applyFolderStateDiffInTxSync({
          prevCustoms,
          nextCustoms: isBuiltin ? undefined : nextCustoms,
          prevOverrides,
          nextOverrides: undefined,
          prevDeletedBuiltins: prevDeleted,
          nextDeletedBuiltins: isBuiltin ? nextDeleted : undefined,
          prevCharBound,
          nextCharBound: normScope !== '__GLOBAL__' ? nextCharBound : undefined,
          tombs,
          syncMeta,
          fromServerSync: false,
          liveTrackIdsSet
        });

        let remappedTracks = 0;
        for (let i = 0; i < allRawTracks.length; i++) {
          const origTrk = allRawTracks[i];
          const trkScope = origTrk.charKey || '__GLOBAL__';
          if (origTrk.mood === folderId && trkScope === normScope && fallbackMood !== folderId) {
            const copy = cloneIdbValue(origTrk);
            copy.mood = fallbackMood;
            applyTrackFieldEditInTxSync({
              beforeRec: origTrk,
              afterRec: copy,
              syncMeta,
              tombs,
              fromServerSync: false
            });
            tracks.put(copy);
            remappedTracks++;
          }
        }

        if (!isBuiltin) {
          settings.put({ key: SETTING_KEYS.CUSTOM_FOLDERS, value: folderDiff.finalCustoms });
        } else {
          settings.put({ key: SETTING_KEYS.DELETED_BUILTINS_SCOPED, value: folderDiff.finalDeletedBuiltins });
        }
        if (normScope !== '__GLOBAL__') {
          settings.put({ key: SETTING_KEYS.CHAR_BOUND_FOLDERS, value: folderDiff.finalCharBound });
        }
        settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: tombs });
        settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });

        setResult({
          fallbackMood,
          remappedTracks,
          changed: folderDiff.anySyncedFolderChanged || remappedTracks > 0
        });
      };
    });

    if (txOut && txOut.changed) {
      emitFolderMutation({ kind: 'folders' });
    }
    return txOut || { fallbackMood: 'default', remappedTracks: 0 };
  }

  async function dedupeIdenticalFolders(optionalOnlyScope = null) {
    const txOut = await idb.runReadwriteTx(['tracks', 'settings'], ({ tracks, settings }, _tx, setResult) => {
      const reqAllTracks = tracks.getAll();
      const reqCustoms = settings.get(SETTING_KEYS.CUSTOM_FOLDERS);
      const reqOverrides = settings.get(SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES);
      const reqDeleted = settings.get(SETTING_KEYS.DELETED_BUILTINS_SCOPED);
      const reqCharBound = settings.get(SETTING_KEYS.CHAR_BOUND_FOLDERS);
      const reqTombs = settings.get(SETTING_KEYS.DELETED_TRACK_TOMBSTONES);
      const reqSyncMeta = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSyncMeta.onsuccess = () => {
        const allTracks = (reqAllTracks.result || []).filter((t) => t && (!t.layer || t.layer === 'bgm'));
        const prevCustoms = (reqCustoms.result && reqCustoms.result.value) || [];
        const prevOverrides = (reqOverrides.result && reqOverrides.result.value) || {};
        const prevDeleted = (reqDeleted.result && reqDeleted.result.value) || {};
        const prevCharBound = (reqCharBound.result && reqCharBound.result.value) || {};

        const rawCustoms = cloneIdbValue(prevCustoms);
        const scopedOverridesAll = cloneIdbValue(prevOverrides);
        const deletedBuiltinsAll = cloneIdbValue(prevDeleted);
        const charBoundAll = cloneIdbValue(prevCharBound);

        const scopesSet = new Set(['__GLOBAL__']);
        rawCustoms.forEach((cf) => {
          if (cf && cf.scopeKey) scopesSet.add(sanitizeScopeKey(cf.scopeKey, '__GLOBAL__'));
        });
        Object.keys(charBoundAll).forEach((sk) => {
          if (sk && !isUnsafeObjKey(sk)) scopesSet.add(sk);
        });
        allTracks.forEach((t) => {
          if (t && t.charKey && !isUnsafeObjKey(t.charKey)) scopesSet.add(t.charKey);
        });

        const scopesToCheck = optionalOnlyScope
          ? [sanitizeScopeKey(optionalOnlyScope, '__GLOBAL__')]
          : Array.from(scopesSet);

        const dropCustomIds = new Set();
        const remapByScope = {};
        let mergedCount = 0;

        scopesToCheck.forEach((scopeKey) => {
          const scopeTracks = allTracks.filter((t) => (t.charKey || '__GLOBAL__') === scopeKey);
          const deletedSet = new Set(Array.isArray(deletedBuiltinsAll[scopeKey]) ? deletedBuiltinsAll[scopeKey] : []);
          const scopeOv =
            scopedOverridesAll[scopeKey] && typeof scopedOverridesAll[scopeKey] === 'object'
              ? scopedOverridesAll[scopeKey]
              : {};

          const mergedBuiltins = BUILTIN_FOLDERS.filter((bf) => !deletedSet.has(bf.id)).map((bf) => {
            const ov = Object.prototype.hasOwnProperty.call(scopeOv, bf.id) ? scopeOv[bf.id] : null;
            return ov
              ? Object.assign({}, bf, sanitizeBuiltinOverridesMap({ [bf.id]: ov })[bf.id] || {}, { id: bf.id, builtin: true })
              : Object.assign({}, bf);
          });

          const scopeCustoms = rawCustoms
            .filter((cf) => {
              if (!cf || !cf.id || dropCustomIds.has(cf.id)) return false;
              const fScope =
                !cf.scopeKey || cf.scopeKey === '__ALL__' ? '__GLOBAL__' : sanitizeScopeKey(cf.scopeKey, '__GLOBAL__');
              return fScope === scopeKey;
            })
            .map((cf) => sanitizeCustomFolderForExport(cf))
            .filter(Boolean);

          const visibleInScope = getFoldersVisibleForScope(
            mergedBuiltins.concat(scopeCustoms),
            scopeKey,
            charBoundAll,
            scopeTracks
          );

          const orderedCandidates = visibleInScope.filter((f) => f.builtin).concat(scopeCustoms);
          const seenIds = new Set();
          const sigToCanonical = new Map();

          orderedCandidates.forEach((f) => {
            if (!f || !f.id || seenIds.has(f.id)) return;
            seenIds.add(f.id);
            const sig = buildFolderContentSignature(f);
            if (!sig) return;
            if (!sigToCanonical.has(sig)) {
              sigToCanonical.set(sig, f);
            } else {
              const survivor = sigToCanonical.get(sig);
              if (survivor && survivor.id !== f.id) {
                if (!f.builtin) {
                  dropCustomIds.add(f.id);
                  if (!remapByScope[scopeKey]) remapByScope[scopeKey] = {};
                  remapByScope[scopeKey][f.id] = survivor.id;
                  mergedCount++;
                } else {
                  if (!Array.isArray(deletedBuiltinsAll[scopeKey])) deletedBuiltinsAll[scopeKey] = [];
                  if (!deletedBuiltinsAll[scopeKey].includes(f.id)) deletedBuiltinsAll[scopeKey].push(f.id);
                  if (scopedOverridesAll[scopeKey]) delete scopedOverridesAll[scopeKey][f.id];
                  if (!remapByScope[scopeKey]) remapByScope[scopeKey] = {};
                  remapByScope[scopeKey][f.id] = survivor.id;
                  mergedCount++;
                }
              }
            }
          });
        });

        if (mergedCount === 0) {
          setResult({ mergedCount: 0, remapByScope, changed: false });
          return;
        }

        const tombs = ensureTombstonesStructure(reqTombs.result && reqTombs.result.value);
        const syncMeta = ensureSyncMetaStructure(reqSyncMeta.result && reqSyncMeta.result.value);

        const nextCustoms = rawCustoms.filter((cf) => cf && cf.id && !dropCustomIds.has(cf.id));
        let boundDirty = false;
        Object.keys(remapByScope).forEach((sk) => {
          if (sk !== '__GLOBAL__' && Array.isArray(charBoundAll[sk])) {
            const mapForSk = remapByScope[sk];
            const remapped = charBoundAll[sk].map((fid) => mapForSk[fid] || fid);
            charBoundAll[sk] = Array.from(new Set(remapped));
            boundDirty = true;
          }
        });

        const liveTrackIdsSet = new Set(allTracks.map((t) => t.id));
        const folderDiff = applyFolderStateDiffInTxSync({
          prevCustoms,
          nextCustoms,
          prevOverrides,
          nextOverrides: scopedOverridesAll,
          prevDeletedBuiltins: prevDeleted,
          nextDeletedBuiltins: deletedBuiltinsAll,
          prevCharBound,
          nextCharBound: boundDirty ? charBoundAll : undefined,
          tombs,
          syncMeta,
          fromServerSync: false,
          liveTrackIdsSet
        });

        let remappedTrackCnt = 0;
        if (trackRepo) {
          for (let i = 0; i < allTracks.length; i++) {
            const origTrk = allTracks[i];
            const sk = origTrk.charKey || '__GLOBAL__';
            const mapForSk = remapByScope[sk];
            if (mapForSk && origTrk.mood && mapForSk[origTrk.mood]) {
              const copy = cloneIdbValue(origTrk);
              copy.mood = mapForSk[origTrk.mood];
              applyTrackFieldEditInTxSync({
                beforeRec: origTrk,
                afterRec: copy,
                syncMeta,
                tombs,
                fromServerSync: false
              });
              tracks.put(copy);
              remappedTrackCnt++;
            }
          }
        }

        settings.put({ key: SETTING_KEYS.CUSTOM_FOLDERS, value: folderDiff.finalCustoms });
        settings.put({ key: SETTING_KEYS.DELETED_BUILTINS_SCOPED, value: folderDiff.finalDeletedBuiltins });
        settings.put({ key: SETTING_KEYS.SCOPED_BUILTIN_OVERRIDES, value: folderDiff.finalOverrides });
        if (boundDirty) {
          settings.put({ key: SETTING_KEYS.CHAR_BOUND_FOLDERS, value: folderDiff.finalCharBound });
        }
        settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: tombs });
        settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });

        setResult({
          mergedCount,
          remapByScope,
          changed: folderDiff.anySyncedFolderChanged || remappedTrackCnt > 0
        });
      };
    });

    if (txOut && txOut.changed) {
      emitFolderMutation({ kind: 'folders' });
    }
    return {
      mergedCount: (txOut && txOut.mergedCount) || 0,
      remapByScope: (txOut && txOut.remapByScope) || {}
    };
  }

  async function getPendingPurgeCharKeys() {
    const raw = await idb.getSettingRaw(SETTING_KEYS.PENDING_PURGE_CHAR_KEYS, []);
    return Array.isArray(raw) ? raw.filter((k) => typeof k === 'string' && k && !isUnsafeObjKey(k)) : [];
  }

  async function addPendingPurgeCharKeys(keys = []) {
    const cleanAdd = (Array.isArray(keys) ? keys : []).filter(
      (k) => typeof k === 'string' && k && k !== '__GLOBAL__' && !isUnsafeObjKey(k)
    );
    if (cleanAdd.length === 0) return [];
    return idb.runReadwriteTx(['settings'], ({ settings }, _tx, setResult) => {
      const req = settings.get(SETTING_KEYS.PENDING_PURGE_CHAR_KEYS);
      req.onsuccess = () => {
        const prev = (req.result && Array.isArray(req.result.value) ? req.result.value : []).filter(
          (k) => typeof k === 'string' && k && !isUnsafeObjKey(k)
        );
        const merged = Array.from(new Set([...prev, ...cleanAdd]));
        settings.put({ key: SETTING_KEYS.PENDING_PURGE_CHAR_KEYS, value: merged });
        setResult(merged);
      };
    });
  }

  return {
    setMutationHook,
    loadFolderConfigState,
    loadAllFolders,
    getCustomFoldersRaw,
    saveCustomFoldersRaw,
    getScopedBuiltinOverridesAll,
    saveScopedBuiltinOverridesAll,
    getDeletedBuiltinsAll,
    saveDeletedBuiltinsAll,
    getCharBoundFoldersAll,
    saveCharBoundFoldersAll,
    mutateFolderStateAtomic,
    deleteFolderAndRemapTracksAtomic,
    dedupeIdenticalFolders,
    getPendingPurgeCharKeys,
    addPendingPurgeCharKeys
  };
}
