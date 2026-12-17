/**
 * @module src/storage/server-library-sync
 * @layer Storage (Layer 2B)
 * @responsibility 跨浏览器酒馆服务端曲库与分类双向同步引擎（v8.0.6 增强）：
 *   1) Read-Merge-Write 先读后合再写、writeToken + 严格真实因果继承 recentWriteTokens (<=64)、即时回读重试 + 延迟结算复核 + 前台反熵巡检；
 *   2) 曲目 12 独立字段组版本戳合并 + prevValue 三路兼容保护（v8.0.5 <-> v8.0.6 双向无损混用）；
 *   3) G-Counter 分客户端播放统计无损合并 + v8.0.5 标量净超出量吸收；
 *   4) 分类五级全序状态戳（folderItemStamps，移除优先平局裁决，物理隔离不挂 _provenance）；
 *   5) pendingMutations 键级状态差量精确销账（严禁用整曲 updatedAt 误销账）与 Pre-Flight 先行同步染色；
 *   6) 所有外部序列化载荷（stbgm_server_library_v1.json 与 extensionSettings.libraryMirror）100% 正白名单新建对象构造。
 * @dependencies ../core/constants.js, ../core/utils.js, ../security/url-normalizer.js, ./tavern-disk-store.js, ./idb-adapter.js, ./track-repository.js, ./folder-repository.js
 * @publicExports sanitizeFieldStampsForCatalog, sanitizeFolderItemStampsForCatalog, sanitizeTrackForServerCatalog, createServerLibrarySync
 */

import {
  VERSION,
  EXT_MODULE_NAME,
  LEGACY_EXT_MODULE_NAME,
  SETTING_KEYS,
  SERVER_LIBRARY_CATALOG_FILE,
  MAX_INLINE_EXTENSION_MIRROR_TRACKS,
  MAX_BACKUP_TRACKS
} from '../core/constants.js?v=1.1.1';
import {
  isUnsafeObjKey,
  sanitizeScopeKey,
  sanitizeBuiltinOverridesMap,
  sanitizeCustomFolderForExport
} from '../core/utils.js?v=1.1.1';
import { normalizeAudioUrl } from '../security/url-normalizer.js?v=1.1.1';
import {
  getPackTavernDiskPath,
  isUrlOriginTrack,
  isPackImportedTrack,
  isTrueLocalOriginalLinkTrack,
  getLocalRefKeyForTrack,
  getSharedBlobKeyForTrack
} from './tavern-disk-store.js?v=1.1.1';
import {
  TRACK_SYNC_FIELD_GROUPS,
  cloneIdbValue,
  sanitizeLogicalTs,
  codeUnitCompare,
  compareLogicalStamp,
  ensureTombstonesStructure,
  ensureSyncMetaStructure,
  extractTrackFieldGroupValue,
  applyTrackFieldGroupValue,
  canonicalSyncValueKey,
  deepEqualSyncVal,
  normalizeFolderStampEntry,
  compareFolderItemStamps,
  pickWinningFolderStamp,
  compactPendingMutationsLosslessInTx
} from './idb-adapter.js?v=1.1.1';
import {
  sumPlayByClientMap,
  normalizeTrackPlayVector
} from './track-repository.js?v=1.1.1';

const MAX_TOMBSTONES = 3000;
const TOMBSTONE_TTL_MS = 180 * 24 * 3600 * 1000;
const MAX_RECENT_WRITE_TOKENS = 64;
const MAX_CONFLICT_RETRIES = 3;

export function sanitizeFieldStampsForCatalog(rawStamps) {
  if (!rawStamps || typeof rawStamps !== 'object' || Array.isArray(rawStamps)) return undefined;
  const out = {};
  let count = 0;
  for (let i = 0; i < TRACK_SYNC_FIELD_GROUPS.length; i++) {
    const fg = TRACK_SYNC_FIELD_GROUPS[i];
    const s = rawStamps[fg];
    if (s && typeof s === 'object') {
      const ts = sanitizeLogicalTs(s.ts, 0);
      if (ts > 0) {
        out[fg] = {
          ts,
          cid: String(s.cid !== undefined ? s.cid : s.clientId || '').slice(0, 96),
          opSeq: Math.max(0, Math.floor(Number(s.opSeq) || 0))
        };
        count++;
      }
    }
  }
  return count > 0 ? out : undefined;
}

export function sanitizeFolderItemStampsForCatalog(rawFolderStamps) {
  const out = {
    custom: {},
    overrides: {},
    deletedBuiltins: {},
    charBound: {}
  };
  if (!rawFolderStamps || typeof rawFolderStamps !== 'object') return out;
  ['custom', 'overrides', 'deletedBuiltins', 'charBound'].forEach((kind) => {
    const src = rawFolderStamps[kind];
    if (!src || typeof src !== 'object') return;
    Object.keys(src).forEach((itemKey) => {
      if (!itemKey || isUnsafeObjKey(itemKey)) return;
      const norm = normalizeFolderStampEntry(kind, src[itemKey]);
      if (!norm) return;
      // 正白名单新建对象：绝不携带 _provenance / provenance 等任何私有属性
      const cleanEntry = {
        ts: norm.ts,
        clientId: norm.clientId,
        opSeq: norm.opSeq,
        active: norm.active
      };
      if (norm.value !== null && norm.value !== undefined) {
        cleanEntry.value = norm.value;
      } else {
        cleanEntry.value = null;
      }
      if (kind === 'custom' && norm.createdTs) {
        cleanEntry.createdTs = norm.createdTs;
      }
      out[kind][itemKey] = cleanEntry;
    });
  });
  return out;
}

export function sanitizeTrackForServerCatalog(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id || isUnsafeObjKey(String(raw.id))) return null;
  const isUrl = isUrlOriginTrack(raw);
  const cleanUrl = isUrl ? normalizeAudioUrl(raw.originalUrl || raw.url || '') : String(raw.url || '').slice(0, 2048);
  const diskPath = !isUrl ? getPackTavernDiskPath(raw) : '';
  const playVec = normalizeTrackPlayVector(raw);

  // 严格新建对象正白名单：绝不拷贝 raw._provenance 等本地私有字段，也绝不原地修改 raw
  const out = {
    id: String(raw.id).slice(0, 160),
    layer: 'bgm',
    originType: isUrl ? 'url' : (raw.originType || (isPackImportedTrack(raw) ? 'pack' : 'local')),
    sourceType: isUrl ? 'url' : (raw.sourceType || 'local_file'),
    localFileName: String(raw.localFileName || '').slice(0, 180),
    localRelPath: String(raw.localRelPath || '').slice(0, 260),
    hasFileHandle: false,
    serverFileName: isUrl ? '' : String(raw.serverFileName || (diskPath ? diskPath.split('/').pop() : '') || '').slice(0, 180),
    serverPath: isUrl ? '' : String(diskPath || raw.serverPath || '').slice(0, 260),
    url: cleanUrl,
    originalUrl: isUrl ? cleanUrl : String(raw.originalUrl || '').slice(0, 2048),
    charKey: sanitizeScopeKey(raw.charKey, '__GLOBAL__'),
    charName: String(raw.charName || '').slice(0, 120),
    title: String(raw.title || '未命名曲目').slice(0, 180),
    mood: String(raw.mood || 'default').slice(0, 120),
    keywords: String(raw.keywords || '').slice(0, 1000),
    sceneRule: String(raw.sceneRule || '').slice(0, 600),
    gainPct: Number.isFinite(Number(raw.gainPct)) ? Number(raw.gainPct) : 100,
    startSec: Number.isFinite(Number(raw.startSec)) ? Math.max(0, Number(raw.startSec)) : 0,
    isDefault: Boolean(raw.isDefault),
    mime: String(raw.mime || 'audio/mpeg').slice(0, 80),
    size: isUrl ? 0 : Math.max(0, Number(raw.size) || 0),
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : 0,
    addedAt: Number(raw.addedAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Number(raw.addedAt) || Date.now(),
    playCount: Math.max(0, playVec.playCount),
    playBaseCount: Math.max(0, playVec.playBaseCount),
    playByClient: playVec.playByClient,
    lastPlayedAt: Math.max(0, Number(raw.lastPlayedAt) || 0),
    browserCached: false,
    browserCacheBytes: 0,
    browserCachePct: 0,
    autoCached: false
  };

  if (raw.cover !== undefined && raw.cover !== null && String(raw.cover).length > 0) {
    out.cover = String(raw.cover).slice(0, 2048);
  }
  const favOrigin = raw.favOriginTrackId || raw.collectedFromTrackId;
  if (favOrigin) {
    out.favOriginTrackId = String(favOrigin).slice(0, 160);
    out.collectedFromTrackId = String(favOrigin).slice(0, 160);
  }
  if (raw.favFromCharKey) out.favFromCharKey = sanitizeScopeKey(raw.favFromCharKey, '');
  if (raw.favFromCharName) out.favFromCharName = String(raw.favFromCharName).slice(0, 120);
  if (raw.collectedAt) out.collectedAt = Number(raw.collectedAt) || 0;
  if (raw.fromEmbeddedCard) out.fromEmbeddedCard = true;
  if (raw.embeddedPackId) out.embeddedPackId = String(raw.embeddedPackId).slice(0, 160);
  if (raw.sharedLocalRefId) out.sharedLocalRefId = String(raw.sharedLocalRefId).slice(0, 160);
  if (raw.sharedBlobId) out.sharedBlobId = String(raw.sharedBlobId).slice(0, 160);
  if (raw.lastSharedUrlPlayedAt) out.lastSharedUrlPlayedAt = Number(raw.lastSharedUrlPlayedAt) || 0;

  const cleanFieldStamps = sanitizeFieldStampsForCatalog(raw.fieldStamps);
  if (cleanFieldStamps) {
    out.fieldStamps = cleanFieldStamps;
  }

  return out;
}

/**
 * 专供酒馆 extensionSettings.libraryMirror 的轻量镜像曲目清洗：
 * 剥离 fieldStamps / playByClient / playBaseCount 等含随机客户端标识的同步内部向量，
 * 配合剥离 writeToken / recentWriteTokens，彻底杜绝第三方「通用钥匙API管理器」误识别弹窗。
 */
function sanitizeTrackForExtensionMirror(cleanCatalogTrack) {
  if (!cleanCatalogTrack || typeof cleanCatalogTrack !== 'object') return null;
  const copy = Object.assign({}, cleanCatalogTrack);
  delete copy.fieldStamps;
  delete copy.playByClient;
  delete copy.playBaseCount;
  return copy;
}

function stripTokenLikePropsFromExtContainer(container) {
  if (!container || typeof container !== 'object') return false;
  let mutated = false;
  if ('writeToken' in container) { delete container.writeToken; mutated = true; }
  if ('recentWriteTokens' in container) { delete container.recentWriteTokens; mutated = true; }
  const isEmergencyUnsyncedOnly = Boolean(
    container.librarySyncMeta &&
    typeof container.librarySyncMeta === 'object' &&
    container.librarySyncMeta.diskSynced === false
  );
  if (container.librarySyncMeta && typeof container.librarySyncMeta === 'object') {
    if ('writeToken' in container.librarySyncMeta) { delete container.librarySyncMeta.writeToken; mutated = true; }
    if ('recentWriteTokens' in container.librarySyncMeta) { delete container.librarySyncMeta.recentWriteTokens; mutated = true; }
    if ('catalogFile' in container.librarySyncMeta) { delete container.librarySyncMeta.catalogFile; mutated = true; }
  }
  if (container.libraryMirror && typeof container.libraryMirror === 'object') {
    if ('writeToken' in container.libraryMirror) { delete container.libraryMirror.writeToken; mutated = true; }
    if ('recentWriteTokens' in container.libraryMirror) { delete container.libraryMirror.recentWriteTokens; mutated = true; }
    if ('folderItemStamps' in container.libraryMirror) { delete container.libraryMirror.folderItemStamps; mutated = true; }
    if (!isEmergencyUnsyncedOnly) {
      // 主目录 JSON 已同步至 user/files/（或历史遗留冗余镜像）时，彻底剥离 tracks/folders 等长字符串数组，
      // 仅保留纯数值版本号摘要，100% 根除第三方「通用钥匙API管理器」将本地文件名/角色卡名/曲目 ID 误识别为 API 密钥弹窗！
      for (const k of ['tracks', 'folders', 'deletedTracks', 'deletedFolders', 'truncated']) {
        if (k in container.libraryMirror) {
          delete container.libraryMirror[k];
          mutated = true;
        }
      }
      if (container.libraryMirror.diskBacked !== true) {
        container.libraryMirror.diskBacked = true;
      }
    } else if (Array.isArray(container.libraryMirror.tracks)) {
      for (let i = 0; i < container.libraryMirror.tracks.length; i++) {
        const trk = container.libraryMirror.tracks[i];
        if (trk && typeof trk === 'object') {
          if ('fieldStamps' in trk) { delete trk.fieldStamps; mutated = true; }
          if ('playByClient' in trk) { delete trk.playByClient; mutated = true; }
          if ('playBaseCount' in trk) { delete trk.playBaseCount; mutated = true; }
        }
      }
    }
  }
  return mutated;
}

function pruneTombstonesMap(rawMap) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  const entries = Object.keys(rawMap)
    .filter((k) => {
      if (!k || isUnsafeObjKey(k)) return false;
      const v = typeof rawMap[k] === 'object' ? Number(rawMap[k]?.ts) : Number(rawMap[k]);
      return Number.isFinite(v) && v > cutoff;
    })
    .map((k) => {
      const v = typeof rawMap[k] === 'object' ? Number(rawMap[k]?.ts) : Number(rawMap[k]);
      return [k, sanitizeLogicalTs(v, 1)];
    })
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TOMBSTONES);
  for (let i = 0; i < entries.length; i++) {
    out[entries[i][0]] = entries[i][1];
  }
  return out;
}

function mergeTombstoneMaps(mapA, mapB, unconfirmedDeleteTombs = null) {
  const combined = Object.assign({}, pruneTombstonesMap(mapA));
  const cleanB = pruneTombstonesMap(mapB);
  const keysB = Object.keys(cleanB);
  for (let i = 0; i < keysB.length; i++) {
    const k = keysB[i];
    combined[k] = Math.max(Number(combined[k]) || 0, cleanB[k]);
  }
  const pruned = pruneTombstonesMap(combined);
  // 严禁通过 TTL 或数量上限丢弃本地尚未确认的删除操作墓碑
  if (unconfirmedDeleteTombs && typeof unconfirmedDeleteTombs === 'object') {
    Object.keys(unconfirmedDeleteTombs).forEach((id) => {
      if (!id || isUnsafeObjKey(id)) return;
      const ts = sanitizeLogicalTs(unconfirmedDeleteTombs[id], 1);
      pruned[id] = Math.max(Number(pruned[id]) || 0, ts);
    });
  }
  return pruned;
}

function sanitizeCustomFolderItem(f) {
  return sanitizeCustomFolderForExport(f);
}

function sanitizeScopedMapOfObjects(rawMap) {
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

function sanitizeScopedMapOfStringArrays(rawMap, keepEmpty = false) {
  const out = {};
  if (!rawMap || typeof rawMap !== 'object') return out;
  Object.keys(rawMap).forEach((sk) => {
    if (!sk || isUnsafeObjKey(sk)) return;
    const arr = rawMap[sk];
    if (Array.isArray(arr)) {
      const uniq = Array.from(
        new Set(arr.map((x) => String(x || '').trim()).filter((x) => x && !isUnsafeObjKey(x)))
      ).sort();
      if (uniq.length > 0 || keepEmpty) {
        out[sk] = uniq;
      }
    }
  });
  return out;
}

function getSnapshotWriteToken(snap) {
  if (!snap || typeof snap !== 'object') return '';
  if (typeof snap.writeToken === 'string' && snap.writeToken.trim()) {
    return snap.writeToken.trim().slice(0, 160);
  }
  const rev = Number(snap.rev) || 0;
  const upd = Number(snap.updatedAt) || 0;
  const fUpd = Number(snap.foldersUpdatedAt) || 0;
  const tLen = Array.isArray(snap.tracks) ? snap.tracks.length : 0;
  return `legacy:${rev}:${upd}:${fUpd}:${tLen}`;
}

function sanitizeRecentWriteTokens(rawArr, headWriteToken = '') {
  const out = [];
  const seen = new Set();
  const pushTok = (t) => {
    if (typeof t !== 'string') return;
    const s = t.trim().slice(0, 160);
    if (!s || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  if (headWriteToken) pushTok(headWriteToken);
  if (Array.isArray(rawArr)) {
    for (let i = 0; i < rawArr.length && out.length < MAX_RECENT_WRITE_TOKENS; i++) {
      pushTok(rawArr[i]);
    }
  }
  return out.slice(0, MAX_RECENT_WRITE_TOKENS);
}

/**
 * 严格因果祖先链构造：
 * 仅允许纳入本次写入令牌 myWriteToken 与本次实际读取到的 observedServer 快照的 writeToken / recentWriteTokens，
 * 严禁无条件混入任何未经服务端快照观察确认的本地历史上传令牌！
 */
function buildNextRecentWriteTokens(myWriteToken, observedServer) {
  const inherited = [];
  if (observedServer && typeof observedServer === 'object') {
    if (typeof observedServer.writeToken === 'string' && observedServer.writeToken.trim()) {
      inherited.push(observedServer.writeToken.trim());
    }
    if (Array.isArray(observedServer.recentWriteTokens)) {
      for (let i = 0; i < observedServer.recentWriteTokens.length; i++) {
        inherited.push(observedServer.recentWriteTokens[i]);
      }
    }
  }
  return sanitizeRecentWriteTokens(inherited, myWriteToken);
}

function isTokenObservedInServerAncestors(token, serverSnap) {
  if (!token || !serverSnap || typeof serverSnap !== 'object') return false;
  if (serverSnap.writeToken === token) return true;
  if (Array.isArray(serverSnap.recentWriteTokens) && serverSnap.recentWriteTokens.includes(token)) {
    return true;
  }
  return false;
}

function extractMaxRemoteLogicalTs(serverSnap) {
  if (!serverSnap || typeof serverSnap !== 'object') return 0;
  let maxTs = Math.max(
    sanitizeLogicalTs(serverSnap.updatedAt, 0),
    sanitizeLogicalTs(serverSnap.foldersUpdatedAt, 0)
  );
  if (Array.isArray(serverSnap.tracks)) {
    for (let i = 0; i < serverSnap.tracks.length; i++) {
      const t = serverSnap.tracks[i];
      if (!t) continue;
      maxTs = Math.max(maxTs, sanitizeLogicalTs(t.updatedAt, 0), sanitizeLogicalTs(t.addedAt, 0));
      if (t.fieldStamps && typeof t.fieldStamps === 'object') {
        Object.keys(t.fieldStamps).forEach((fg) => {
          maxTs = Math.max(maxTs, sanitizeLogicalTs(t.fieldStamps[fg]?.ts, 0));
        });
      }
    }
  }
  if (serverSnap.deletedTracks && typeof serverSnap.deletedTracks === 'object') {
    Object.keys(serverSnap.deletedTracks).forEach((k) => {
      maxTs = Math.max(maxTs, sanitizeLogicalTs(serverSnap.deletedTracks[k], 0));
    });
  }
  if (serverSnap.deletedFolders && typeof serverSnap.deletedFolders === 'object') {
    Object.keys(serverSnap.deletedFolders).forEach((k) => {
      maxTs = Math.max(maxTs, sanitizeLogicalTs(serverSnap.deletedFolders[k], 0));
    });
  }
  if (serverSnap.folderItemStamps && typeof serverSnap.folderItemStamps === 'object') {
    ['custom', 'overrides', 'deletedBuiltins', 'charBound'].forEach((kind) => {
      const m = serverSnap.folderItemStamps[kind];
      if (m && typeof m === 'object') {
        Object.keys(m).forEach((k) => {
          maxTs = Math.max(maxTs, sanitizeLogicalTs(m[k]?.ts, 0));
        });
      }
    });
  }
  return maxTs;
}

function getMaxTrackStampTs(trk) {
  if (!trk || typeof trk !== 'object') return 0;
  let maxTs = Math.max(sanitizeLogicalTs(trk.updatedAt, 0), sanitizeLogicalTs(trk.addedAt, 0));
  if (trk.fieldStamps && typeof trk.fieldStamps === 'object') {
    Object.keys(trk.fieldStamps).forEach((fg) => {
      maxTs = Math.max(maxTs, sanitizeLogicalTs(trk.fieldStamps[fg]?.ts, 0));
    });
  }
  return maxTs;
}

/**
 * 曲目 12 独立字段组 + G-Counter 播放统计无损合并（支持 v8.0.6 <-> v8.0.5 双向与并发混用）
 */
export function mergeServerAndLocalTrack(localTrk, remoteClean, opts = {}) {
  if (!localTrk) {
    const copy = cloneIdbValue(remoteClean);
    const vec = normalizeTrackPlayVector(copy);
    copy.playBaseCount = vec.playBaseCount;
    copy.playByClient = vec.playByClient;
    copy.playCount = vec.playCount;
    return copy;
  }

  const pendingEntry = opts.pendingTrackEntry || null;
  const knownSyncedClientSum = opts.knownSyncedClientSum;
  const localTs = sanitizeLogicalTs(localTrk.updatedAt || localTrk.addedAt, 1);
  const remoteTs = sanitizeLogicalTs(remoteClean.updatedAt || remoteClean.addedAt, 1);
  const remoteHasFieldStamps = Boolean(
    remoteClean.fieldStamps && typeof remoteClean.fieldStamps === 'object' && Object.keys(remoteClean.fieldStamps).length > 0
  );

  // 以本地对象为底保留本地私有 _provenance 与本机浏览器离线缓存标记，再逐字段精确覆写
  const base = cloneIdbValue(localTrk);
  if (!base.fieldStamps || typeof base.fieldStamps !== 'object') {
    base.fieldStamps = {};
  }

  let maxMergedTs = Math.max(localTs, remoteTs);

  for (let i = 0; i < TRACK_SYNC_FIELD_GROUPS.length; i++) {
    const fg = TRACK_SYNC_FIELD_GROUPS[i];
    const locVal = extractTrackFieldGroupValue(localTrk, fg);
    const remVal = extractTrackFieldGroupValue(remoteClean, fg);
    const locStamp = (localTrk.fieldStamps && localTrk.fieldStamps[fg]) || null;
    const remStamp = (remoteClean.fieldStamps && remoteClean.fieldStamps[fg]) || null;
    const pendingFg = (pendingEntry && pendingEntry.fields && pendingEntry.fields[fg]) || null;

    let chooseRemote = false;
    let winningStamp = null;

    if (remStamp) {
      const effLocStamp = pendingFg && pendingFg.stamp
        ? pendingFg.stamp
        : (locStamp || { ts: localTs, cid: '', opSeq: 0 });
      const cmp = compareLogicalStamp(remStamp, effLocStamp);
      if (cmp > 0) {
        chooseRemote = true;
        winningStamp = cloneIdbValue(remStamp);
      } else if (cmp < 0) {
        chooseRemote = false;
        winningStamp = cloneIdbValue(effLocStamp);
      } else {
        const tieCmp = codeUnitCompare(canonicalSyncValueKey(remVal), canonicalSyncValueKey(locVal));
        chooseRemote = tieCmp > 0;
        winningStamp = cloneIdbValue(chooseRemote ? remStamp : effLocStamp);
      }
    } else if (!remoteHasFieldStamps) {
      // 远端来自未携带 fieldStamps 的 v8.0.5 旧端快照：使用 prevValue 三路校验保护本地未确认修改
      if (pendingFg) {
        if (deepEqualSyncVal(remVal, pendingFg.value)) {
          chooseRemote = false;
          winningStamp = cloneIdbValue(pendingFg.stamp);
        } else if (pendingFg.prevValue === null || deepEqualSyncVal(remVal, pendingFg.prevValue)) {
          // v8.0.5 仅重存了本端修改前的旧值（可能只是改了其他歌曲/其他字段），严禁回滚本端未确认新值！
          chooseRemote = false;
          winningStamp = cloneIdbValue(pendingFg.stamp);
        } else {
          // v8.0.5 用户确实将该具体字段改成了异于 prevValue 与 value 的第三个新值
          if (remoteTs >= sanitizeLogicalTs(pendingFg.stamp?.ts, 0)) {
            chooseRemote = true;
            winningStamp = { ts: remoteTs, cid: '', opSeq: 0 };
          } else {
            chooseRemote = false;
            winningStamp = cloneIdbValue(pendingFg.stamp);
          }
        }
      } else {
        // 本端在该字段无未决修改：若远端字段值不同且远端快照更新时间不早于本地该字段戳，接纳 v8.0.5 的修改
        const locFgTs = sanitizeLogicalTs(locStamp ? locStamp.ts : localTs, 1);
        if (!deepEqualSyncVal(remVal, locVal) && remoteTs >= locFgTs) {
          chooseRemote = true;
          winningStamp = { ts: Math.max(remoteTs, locFgTs), cid: '', opSeq: 0 };
        } else {
          chooseRemote = false;
          winningStamp = locStamp ? cloneIdbValue(locStamp) : { ts: locFgTs, cid: '', opSeq: 0 };
        }
      }
    } else {
      // 远端有部分 fieldStamps 但缺此字段组
      const effLocStamp = (pendingFg && pendingFg.stamp) || locStamp || { ts: localTs, cid: '', opSeq: 0 };
      const synRemStamp = { ts: 1, cid: '', opSeq: 0 };
      chooseRemote = compareLogicalStamp(synRemStamp, effLocStamp) > 0;
      winningStamp = cloneIdbValue(chooseRemote ? synRemStamp : effLocStamp);
    }

    applyTrackFieldGroupValue(base, fg, chooseRemote ? remVal : locVal);
    if (winningStamp && sanitizeLogicalTs(winningStamp.ts, 0) > 0) {
      base.fieldStamps[fg] = winningStamp;
      maxMergedTs = Math.max(maxMergedTs, sanitizeLogicalTs(winningStamp.ts, 0));
    }
  }

  // 保护任一侧已经成功补传落盘酒馆 user/files/ 的服务端音频路径不因另一侧尚未补传而丢失
  if (!isUrlOriginTrack(base)) {
    const localDisk = getPackTavernDiskPath(localTrk);
    const remoteDisk = getPackTavernDiskPath(remoteClean);
    if (!getPackTavernDiskPath(base) && (remoteDisk || localDisk)) {
      const bestPath = remoteDisk || localDisk;
      base.serverPath = bestPath;
      base.serverFileName = bestPath.split('/').pop() || base.serverFileName || '';
    }
    if (!(Number(base.size) > 0)) {
      base.size = Math.max(Number(localTrk.size) || 0, Number(remoteClean.size) || 0);
    }
    base.browserCached = false;
    base.browserCacheBytes = 0;
    base.browserCachePct = 0;
    base.autoCached = false;
  } else {
    // 严格保留当前浏览器自己的 IndexedDB 外链离线缓存与流式直连探测标记，绝不跨浏览器伪造已缓存标记
    base.browserCached = Boolean(localTrk.browserCached);
    base.browserCacheBytes = Number(localTrk.browserCacheBytes) || 0;
    base.browserCachePct = Number(localTrk.browserCachePct) || 0;
    base.autoCached = Boolean(localTrk.autoCached);
    if (localTrk.corsStreamOnly) base.corsStreamOnly = true;
    base.size = Number(localTrk.size) || 0;
  }

  // G-Counter 播放计数无损合并（兼容 v8.0.5 标量快照净超出量吸收，杜绝重复折叠双计）
  const locVec = normalizeTrackPlayVector(localTrk);
  const mergedClientMap = Object.assign({}, locVec.playByClient);
  if (pendingEntry && pendingEntry.playStat && pendingEntry.playStat.clientId) {
    const pCid = pendingEntry.playStat.clientId;
    mergedClientMap[pCid] = Math.max(
      Number(mergedClientMap[pCid]) || 0,
      Math.max(0, Math.floor(Number(pendingEntry.playStat.targetClientCount) || 0))
    );
  }

  const remoteHasVector = Boolean(
    remoteClean.playByClient && typeof remoteClean.playByClient === 'object' && !Array.isArray(remoteClean.playByClient)
  );
  let mergedBaseCount = locVec.playBaseCount;
  if (remoteHasVector) {
    const remVec = normalizeTrackPlayVector(remoteClean);
    mergedBaseCount = Math.max(locVec.playBaseCount, remVec.playBaseCount);
    Object.keys(remVec.playByClient).forEach((cid) => {
      mergedClientMap[cid] = Math.max(Number(mergedClientMap[cid]) || 0, Number(remVec.playByClient[cid]) || 0);
    });
  } else {
    const remScalar = Math.max(0, Math.floor(Number(remoteClean.playCount) || 0));
    const refClientSum =
      knownSyncedClientSum !== undefined && Number.isFinite(Number(knownSyncedClientSum))
        ? Math.max(0, Math.floor(Number(knownSyncedClientSum)))
        : sumPlayByClientMap(mergedClientMap);
    mergedBaseCount = Math.max(locVec.playBaseCount, Math.max(0, remScalar - refClientSum));
  }

  base.playBaseCount = mergedBaseCount;
  base.playByClient = mergedClientMap;
  base.playCount = mergedBaseCount + sumPlayByClientMap(mergedClientMap);

  const maxFutureWall = Date.now() + 60000;
  const safeRemoteLastPlayed = Math.min(Math.max(0, Number(remoteClean.lastPlayedAt) || 0), maxFutureWall);
  const safeRemoteSharedPlayed = Math.min(Math.max(0, Number(remoteClean.lastSharedUrlPlayedAt) || 0), maxFutureWall);
  const pendingLastPlayed =
    pendingEntry && pendingEntry.playStat ? Math.max(0, Number(pendingEntry.playStat.lastPlayedAt) || 0) : 0;

  base.lastPlayedAt = Math.max(Number(localTrk.lastPlayedAt) || 0, pendingLastPlayed, safeRemoteLastPlayed);
  const mergedSharedPlayed = Math.max(Number(localTrk.lastSharedUrlPlayedAt) || 0, safeRemoteSharedPlayed);
  if (mergedSharedPlayed > 0) {
    base.lastSharedUrlPlayedAt = mergedSharedPlayed;
  }

  base.addedAt = Number(localTrk.addedAt) || Number(remoteClean.addedAt) || Date.now();
  base.updatedAt = maxMergedTs || Date.now();
  return base;
}

/**
 * 严格逐项收敛证明销账器：
 * 严禁仅凭 srvTrack.updatedAt >= localTrack.updatedAt、条数上限或 TTL 销账未确认修改！
 */
function settlePendingMutationsAgainstServerSync(syncMeta, serverSnap) {
  if (!syncMeta || !syncMeta.pendingMutations || !serverSnap) return false;
  let changed = false;

  const srvTrackMap = new Map();
  if (Array.isArray(serverSnap.tracks)) {
    for (let i = 0; i < serverSnap.tracks.length; i++) {
      const t = serverSnap.tracks[i];
      if (t && t.id) srvTrackMap.set(String(t.id), t);
    }
  }
  const srvTrackTombs = (serverSnap.deletedTracks && typeof serverSnap.deletedTracks === 'object')
    ? serverSnap.deletedTracks
    : {};
  const srvFolderTombs = (serverSnap.deletedFolders && typeof serverSnap.deletedFolders === 'object')
    ? serverSnap.deletedFolders
    : {};
  const srvFolderStamps = (serverSnap.folderItemStamps && typeof serverSnap.folderItemStamps === 'object')
    ? serverSnap.folderItemStamps
    : null;
  const srvFolders = (serverSnap.folders && typeof serverSnap.folders === 'object')
    ? serverSnap.folders
    : null;

  // 1) 逐曲目分三部分（fields / lifecycle / playStat）独立核验收敛证明
  const pmTracks = syncMeta.pendingMutations.tracks || {};
  Object.keys(pmTracks).forEach((tid) => {
    const entry = pmTracks[tid];
    if (!entry || typeof entry !== 'object') {
      delete pmTracks[tid];
      changed = true;
      return;
    }

    const srvTrk = srvTrackMap.get(tid) || null;
    const srvTombTs = sanitizeLogicalTs(srvTrackTombs[tid], 0);
    const srvHasFieldStamps = Boolean(
      srvTrk && srvTrk.fieldStamps && typeof srvTrk.fieldStamps === 'object' && Object.keys(srvTrk.fieldStamps).length > 0
    );

    // 1a) 逐字段组销账
    if (entry.fields && typeof entry.fields === 'object') {
      Object.keys(entry.fields).forEach((fg) => {
        const fItem = entry.fields[fg];
        if (!fItem || !fItem.stamp) {
          delete entry.fields[fg];
          changed = true;
          return;
        }
        const fTs = sanitizeLogicalTs(fItem.stamp.ts, 0);
        // 证明 A：远端合法墓碑时间戳已不早于该字段修改戳且服务端曲目已移除
        if (!srvTrk && srvTombTs > 0 && srvTombTs >= fTs) {
          delete entry.fields[fg];
          changed = true;
          return;
        }
        if (!srvTrk) return;

        const srvFgStamp = srvTrk.fieldStamps && srvTrk.fieldStamps[fg];
        if (srvFgStamp) {
          // 证明 B：服务端该具体字段组的版本戳 >= 本端待确认字段戳（已合入或已被更高全序同字段操作取代）
          if (compareLogicalStamp(srvFgStamp, fItem.stamp) >= 0) {
            delete entry.fields[fg];
            changed = true;
          }
          return;
        }

        if (!srvHasFieldStamps) {
          // 证明 C（兼容 v8.0.5 旧端快照）：因果令牌在祖先链中且值已一致，或 v8.0.5 已在更新时间戳下将该字段改为第三个新值
          const srvVal = extractTrackFieldGroupValue(srvTrk, fg);
          const tokConfirmed = isTokenObservedInServerAncestors(fItem.uploadedToken, serverSnap);
          if (tokConfirmed && deepEqualSyncVal(srvVal, fItem.value)) {
            delete entry.fields[fg];
            changed = true;
          } else if (
            fItem.uploadedToken &&
            fItem.prevValue !== null &&
            !deepEqualSyncVal(srvVal, fItem.prevValue) &&
            !deepEqualSyncVal(srvVal, fItem.value) &&
            sanitizeLogicalTs(srvTrk.updatedAt, 0) >= fTs
          ) {
            delete entry.fields[fg];
            changed = true;
          }
        }
      });
    }

    // 1b) 生命周期（delete / upsert / restore）销账
    if (entry.lifecycle && entry.lifecycle.op) {
      const lc = entry.lifecycle;
      const lcTs = sanitizeLogicalTs(lc.stamp?.ts, 0);
      if (lc.op === 'delete') {
        const srvRestoredNewer = srvTrk && getMaxTrackStampTs(srvTrk) > lcTs;
        if ((!srvTrk && srvTombTs >= lcTs) || srvRestoredNewer) {
          entry.lifecycle = null;
          changed = true;
        }
      } else if (lc.op === 'upsert' || lc.op === 'restore') {
        if ((srvTrk && srvTombTs < lcTs) || (!srvTrk && srvTombTs >= lcTs)) {
          entry.lifecycle = null;
          changed = true;
        }
      }
    }

    // 1c) 播放统计水位销账
    if (entry.playStat) {
      const ps = entry.playStat;
      const psTs = sanitizeLogicalTs(ps.stamp?.ts, 0);
      if (!srvTrk && srvTombTs >= psTs) {
        entry.playStat = null;
        changed = true;
      } else if (srvTrk) {
        const srvClientCnt =
          srvTrk.playByClient && typeof srvTrk.playByClient === 'object'
            ? Math.max(0, Math.floor(Number(srvTrk.playByClient[ps.clientId]) || 0))
            : -1;
        if (srvClientCnt >= ps.targetClientCount) {
          entry.playStat = null;
          changed = true;
        } else if (
          srvClientCnt < 0 &&
          isTokenObservedInServerAncestors(ps.uploadedToken, serverSnap) &&
          Math.max(0, Math.floor(Number(srvTrk.playCount) || 0)) >= ps.targetClientCount
        ) {
          entry.playStat = null;
          changed = true;
        }
      }
    }

    const hasFields = entry.fields && Object.keys(entry.fields).length > 0;
    if (!entry.lifecycle && !hasFields && !entry.playStat) {
      delete pmTracks[tid];
      changed = true;
    }
  });

  // 2) 四类分类操作逐键核验收敛证明
  const pmFolders = syncMeta.pendingMutations.folders || {};
  const srvCustomMap = new Map();
  if (srvFolders && Array.isArray(srvFolders.customFolders)) {
    srvFolders.customFolders.forEach((cf) => {
      const clean = sanitizeCustomFolderItem(cf);
      if (clean) srvCustomMap.set(clean.id, clean);
    });
  }
  const srvOvClean = srvFolders ? sanitizeScopedMapOfObjects(srvFolders.scopedBuiltinOverrides) : {};
  const srvDelClean = srvFolders ? sanitizeScopedMapOfStringArrays(srvFolders.deletedBuiltins) : {};
  const srvBoundClean = srvFolders ? sanitizeScopedMapOfStringArrays(srvFolders.charBoundFolders, true) : {};

  ['custom', 'overrides', 'deletedBuiltins', 'charBound'].forEach((kind) => {
    const mapObj = pmFolders[kind];
    if (!mapObj || typeof mapObj !== 'object') return;
    Object.keys(mapObj).forEach((itemKey) => {
      const pEntry = mapObj[itemKey];
      if (!pEntry || !pEntry.stamp) {
        delete mapObj[itemKey];
        changed = true;
        return;
      }

      const srvStamp = srvFolderStamps && srvFolderStamps[kind] ? srvFolderStamps[kind][itemKey] : null;
      if (srvStamp) {
        const pAsFolderStamp = {
          ts: pEntry.stamp.ts,
          clientId: pEntry.stamp.cid || pEntry.stamp.clientId || '',
          opSeq: pEntry.stamp.opSeq,
          active: pEntry.active,
          value: pEntry.value
        };
        if (compareFolderItemStamps(kind, srvStamp, pAsFolderStamp) >= 0) {
          delete mapObj[itemKey];
          changed = true;
        }
        return;
      }

      // v8.0.5 无 folderItemStamps 快照下的因果确认校验
      if (!srvFolderStamps && srvFolders) {
        if (kind === 'custom' && !pEntry.active && sanitizeLogicalTs(srvFolderTombs[itemKey], 0) >= sanitizeLogicalTs(pEntry.stamp.ts, 0) && !srvCustomMap.has(itemKey)) {
          delete mapObj[itemKey];
          changed = true;
          return;
        }
        if (!isTokenObservedInServerAncestors(pEntry.uploadedToken, serverSnap)) return;

        if (kind === 'custom') {
          const got = srvCustomMap.get(itemKey) || null;
          if (pEntry.active ? deepEqualSyncVal(got, pEntry.value) : !got) {
            delete mapObj[itemKey];
            changed = true;
          }
        } else {
          const sep = itemKey.lastIndexOf('::');
          if (sep <= 0) return;
          const sk = itemKey.slice(0, sep);
          const fid = itemKey.slice(sep + 2);
          if (kind === 'overrides') {
            const got = (srvOvClean[sk] && srvOvClean[sk][fid]) || null;
            if (pEntry.active ? deepEqualSyncVal(got, pEntry.value) : !got) {
              delete mapObj[itemKey];
              changed = true;
            }
          } else if (kind === 'deletedBuiltins') {
            const has = Array.isArray(srvDelClean[sk]) && srvDelClean[sk].includes(fid);
            if (has === Boolean(pEntry.active)) {
              delete mapObj[itemKey];
              changed = true;
            }
          } else if (kind === 'charBound') {
            const has = Array.isArray(srvBoundClean[sk]) && srvBoundClean[sk].includes(fid);
            if (has === Boolean(pEntry.active)) {
              delete mapObj[itemKey];
              changed = true;
            }
          }
        }
      }
    });
  });

  return changed;
}

function hasAnyPendingMutations(syncMeta) {
  if (!syncMeta || !syncMeta.pendingMutations) return false;
  const pm = syncMeta.pendingMutations;
  if (Object.keys(pm.tracks || {}).length > 0) return true;
  const f = pm.folders || {};
  return (
    Object.keys(f.custom || {}).length > 0 ||
    Object.keys(f.overrides || {}).length > 0 ||
    Object.keys(f.deletedBuiltins || {}).length > 0 ||
    Object.keys(f.charBound || {}).length > 0
  );
}

export function createServerLibrarySync({
  idb,
  diskStore,
  trackRepo,
  folderRepo,
  getExtensionSettings,
  saveSettingsDebounced,
  onRemoteLibraryPulled
}) {
  let isDestroyed = false;
  let isReconciling = false;
  let pushTimer = null;
  let playStatPushTimer = null;
  let settlementAuditTimer = null;
  let antiEntropyTimer = null;
  let inFlightPushPromise = null;
  let pendingImmediatePush = false;
  let lastPullCheckAt = 0;
  let localWriteTokenSeq = 0;
  const inFlightRescueKeys = new Set();

  function purgeResidualTokensFromExtensionSettings() {
    const extSettings = typeof getExtensionSettings === 'function' ? getExtensionSettings() : null;
    if (!extSettings || typeof extSettings !== 'object') return false;
    const cMain = stripTokenLikePropsFromExtContainer(extSettings[EXT_MODULE_NAME]);
    const cLegacy = stripTokenLikePropsFromExtContainer(extSettings[LEGACY_EXT_MODULE_NAME]);
    if ((cMain || cLegacy) && typeof saveSettingsDebounced === 'function') {
      try { saveSettingsDebounced(); } catch (_) {}
    }
    return Boolean(cMain || cLegacy);
  }

  function getExtContainer(createIfMissing = false) {
    const extSettings = typeof getExtensionSettings === 'function' ? getExtensionSettings() : null;
    if (!extSettings || typeof extSettings !== 'object') return null;
    purgeResidualTokensFromExtensionSettings();
    if (!extSettings[EXT_MODULE_NAME] || typeof extSettings[EXT_MODULE_NAME] !== 'object') {
      const legacy = extSettings[LEGACY_EXT_MODULE_NAME];
      if (!createIfMissing && (!legacy || typeof legacy !== 'object')) return null;
      extSettings[EXT_MODULE_NAME] =
        legacy && typeof legacy === 'object' ? Object.assign({}, legacy) : { enabled: true };
      stripTokenLikePropsFromExtContainer(extSettings[EXT_MODULE_NAME]);
    }
    return extSettings[EXT_MODULE_NAME];
  }

  async function saveLocalTombstones(tombObj) {
    await idb.setSettingRaw(SETTING_KEYS.DELETED_TRACK_TOMBSTONES, {
      tracks: pruneTombstonesMap(tombObj && tombObj.tracks),
      folders: pruneTombstonesMap(tombObj && tombObj.folders)
    });
  }

  async function getLocalSyncMeta() {
    const meta = await idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, null);
    return ensureSyncMetaStructure(meta);
  }

  async function saveLocalSyncMeta(meta) {
    await idb.setSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, ensureSyncMetaStructure(meta));
  }

  function scheduleSettlementAudit(delayMs = 3000) {
    if (isDestroyed) return;
    if (settlementAuditTimer) {
      clearTimeout(settlementAuditTimer);
      settlementAuditTimer = null;
    }
    settlementAuditTimer = setTimeout(() => {
      settlementAuditTimer = null;
      if (!isDestroyed) {
        pullFromServerIfNewer(true).catch(() => {});
      }
    }, delayMs);
    if (settlementAuditTimer && typeof settlementAuditTimer.unref === 'function') {
      settlementAuditTimer.unref();
    }
  }

  function startForegroundAntiEntropyLoop() {
    if (antiEntropyTimer || isDestroyed) return;
    antiEntropyTimer = setInterval(() => {
      if (isDestroyed) return;
      const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
      // Android / 移动端后台省电保护：仅在页面前台可见时执行低频反熵检查
      if (doc && doc.hidden) return;
      pullFromServerIfNewer(false).catch(() => {});
    }, 45000);
    if (antiEntropyTimer && typeof antiEntropyTimer.unref === 'function') {
      antiEntropyTimer.unref();
    }
  }

  async function rescueSingleTrackBlobToDisk(trk, preReadBlob = null, allTracksSnap = null, opts = {}) {
    if (isDestroyed || !diskStore || !idb || !trk || isUrlOriginTrack(trk)) return false;

    const isDirectLocal = isTrueLocalOriginalLinkTrack(trk);
    const isPack = !isDirectLocal && isPackImportedTrack(trk);
    if (!isDirectLocal && !isPack) return false;

    const key = isDirectLocal ? getLocalRefKeyForTrack(trk) : getSharedBlobKeyForTrack(trk);
    if (!key) return false;

    const lockKey = `${isDirectLocal ? 'loc' : 'pack'}:${key}`;
    if (inFlightRescueKeys.has(lockKey)) return false;
    inFlightRescueKeys.add(lockKey);

    try {
      const blob =
        preReadBlob ||
        (typeof diskStore.readStoredLocalBlobOrHandle === 'function'
          ? await diskStore.readStoredLocalBlobOrHandle(trk.id, false, trk)
          : await idb.getBlobRaw(key));
      if (!blob || !(Number(blob.size) > 0)) return false;

      const upRes = isDirectLocal
        ? await diskStore.uploadLocalAudio(key, blob, trk.mime, trk.localFileName || trk.title)
        : await diskStore.uploadPackAudio(key, blob, trk.mime, trk.localFileName || trk.title);
      if (!upRes || !upRes.ok) return false;

      const realBytes = Number(blob.size) || Number(trk.size) || 0;
      const deleteKeys = [key];
      if (trk.id && String(trk.id) !== key) deleteKeys.push(String(trk.id));

      // 单次跨 ['tracks', 'blobs', 'settings'] 原子事务更新所有同源兄弟曲目 serverPath 并清理旧兜底 Blob
      await trackRepo.mutateTracksAtomic(
        ({ allTracks, updateTrack, deleteBlob }) => {
          for (let si = 0; si < allTracks.length; si++) {
            const sib = allTracks[si];
            if (!sib) continue;
            const matchSib = isDirectLocal
              ? (isTrueLocalOriginalLinkTrack(sib) && getLocalRefKeyForTrack(sib) === key)
              : (isPackImportedTrack(sib) && getSharedBlobKeyForTrack(sib) === key);
            if (matchSib) {
              updateTrack(sib.id, (rec) => {
                rec.serverFileName = upRes.serverFileName;
                rec.serverPath = upRes.serverPath;
                if (realBytes > 0) rec.size = realBytes;
              });
            }
          }
          for (let di = 0; di < deleteKeys.length; di++) {
            deleteBlob(deleteKeys[di]);
          }
        },
        { includeBlobs: true, fromServerSync: Boolean(opts.fromReconcile) }
      );

      if (Array.isArray(allTracksSnap)) {
        allTracksSnap.forEach((sib) => {
          if (!sib) return;
          const matchSib = isDirectLocal
            ? (isTrueLocalOriginalLinkTrack(sib) && getLocalRefKeyForTrack(sib) === key)
            : (isPackImportedTrack(sib) && getSharedBlobKeyForTrack(sib) === key);
          if (matchSib) {
            sib.serverFileName = upRes.serverFileName;
            sib.serverPath = upRes.serverPath;
            if (realBytes > 0) sib.size = realBytes;
          }
        });
      }

      if (isDirectLocal) {
        diskStore.setLocalTrackMissing(key, false);
        diskStore.removeLiveSessionRef(key);
      }

      if (!opts.fromReconcile) {
        schedulePush(80);
      }
      return true;
    } catch (_) {
      return false;
    } finally {
      inFlightRescueKeys.delete(lockKey);
    }
  }

  async function rescueUnuploadedLocalBlobsToDisk(opts = {}) {
    if (!diskStore || !idb) return 0;
    let rescued = 0;
    try {
      const bgmTracks = await trackRepo.getAllTracks();
      for (let i = 0; i < bgmTracks.length; i++) {
        if (isDestroyed) break;
        const trk = bgmTracks[i];
        if (!trk || isUrlOriginTrack(trk)) continue;

        const existingDiskPath = getPackTavernDiskPath(trk);
        if (existingDiskPath) {
          if (typeof diskStore.probeSingleDiskPathExists === 'function') {
            const existsOnServer = await diskStore.probeSingleDiskPathExists(existingDiskPath);
            if (existsOnServer) continue;
          } else {
            continue;
          }
        }

        const ok = await rescueSingleTrackBlobToDisk(trk, null, bgmTracks, opts);
        if (ok) rescued++;
      }
    } catch (_) {}
    return rescued;
  }

  async function rescueAndPushPendingLocalBlobs() {
    if (isDestroyed) return 0;
    const rescued = await rescueUnuploadedLocalBlobsToDisk({ fromReconcile: false });
    if (rescued > 0 && !isDestroyed) {
      await flushPushNow();
      if (typeof onRemoteLibraryPulled === 'function') {
        try { await onRemoteLibraryPulled(); } catch (_) {}
      }
    }
    return rescued;
  }

  function normalizeIncomingServerCatalogObject(primary, secondary, extSyncMeta) {
    if (!primary && !secondary) return null;
    const primaryUpd = Number(primary && primary.updatedAt) || 0;
    const secondaryUpd = Number(secondary && secondary.updatedAt) || 0;

    const deletedTracks = mergeTombstoneMaps(
      primary && primary.deletedTracks,
      secondary && secondary.deletedTracks
    );
    const deletedFolders = mergeTombstoneMaps(
      primary && primary.deletedFolders,
      secondary && secondary.deletedFolders
    );

    const trackMap = new Map();
    const ingestTracks = (arr) => {
      if (!Array.isArray(arr)) return;
      for (let i = 0; i < arr.length; i++) {
        const clean = sanitizeTrackForServerCatalog(arr[i]);
        if (!clean) continue;
        const prev = trackMap.get(clean.id);
        if (!prev) {
          trackMap.set(clean.id, clean);
        } else {
          trackMap.set(clean.id, mergeServerAndLocalTrack(prev, clean));
        }
      }
    };

    if (secondary) ingestTracks(secondary.tracks);
    if (primary) ingestTracks(primary.tracks);

    const chosenHead = primary || secondary;
    const rawWriteToken =
      typeof chosenHead.writeToken === 'string' && chosenHead.writeToken.trim()
        ? chosenHead.writeToken.trim()
        : '';
    const recentTokens = sanitizeRecentWriteTokens(
      chosenHead.recentWriteTokens,
      rawWriteToken
    );

    return {
      rev: Math.max(
        Number(primary && primary.rev) || 0,
        Number(secondary && secondary.rev) || 0,
        Number(extSyncMeta && extSyncMeta.rev) || 0
      ),
      updatedAt: Math.max(primaryUpd, secondaryUpd),
      foldersUpdatedAt: Math.max(
        Number(primary && primary.foldersUpdatedAt) || 0,
        Number(secondary && secondary.foldersUpdatedAt) || 0
      ),
      writeToken: rawWriteToken,
      syntheticToken: getSnapshotWriteToken(chosenHead),
      recentWriteTokens: recentTokens,
      tracks: Array.from(trackMap.values()).filter((t) => !(deletedTracks[t.id] >= getMaxTrackStampTs(t))),
      folders: (primary && primary.folders) || (secondary && secondary.folders) || null,
      folderItemStamps:
        (primary && primary.folderItemStamps && typeof primary.folderItemStamps === 'object'
          ? sanitizeFolderItemStampsForCatalog(primary.folderItemStamps)
          : secondary && secondary.folderItemStamps && typeof secondary.folderItemStamps === 'object'
          ? sanitizeFolderItemStampsForCatalog(secondary.folderItemStamps)
          : null),
      hasExplicitFolderStamps: Boolean(
        (primary && primary.folderItemStamps && typeof primary.folderItemStamps === 'object') ||
        (secondary && secondary.folderItemStamps && typeof secondary.folderItemStamps === 'object')
      ),
      deletedTracks,
      deletedFolders
    };
  }

  /**
   * 读取服务端快照：
   * - 在线对账/回读时（preferLiveDiskOnly = true）：若 user/files/stbgm_server_library_v1.json 可读，以其为权威跨浏览器真相，
   *   绝不用当前页面内存中滞留的旧 extObj.libraryMirror 遮蔽其他浏览器写入的新快照；
   * - 仅当磁盘目录不存在，或 extSyncMeta.diskSynced === false（上次写盘失败仅落入 settings.json）时合并 inlineMirror。
   */
  async function readCombinedServerSnapshot(opts = {}) {
    const preferLiveDiskOnly = Boolean(opts.preferLiveDiskOnly);
    const extObj = getExtContainer(false);
    const inlineMirror =
      extObj &&
      extObj.libraryMirror &&
      typeof extObj.libraryMirror === 'object' &&
      Array.isArray(extObj.libraryMirror.tracks)
        ? extObj.libraryMirror
        : null;
    const extSyncMeta =
      extObj && extObj.librarySyncMeta && typeof extObj.librarySyncMeta === 'object'
        ? extObj.librarySyncMeta
        : null;

    let diskCatalog = null;
    if (diskStore && typeof diskStore.readServerJsonCatalog === 'function') {
      diskCatalog = await diskStore.readServerJsonCatalog(SERVER_LIBRARY_CATALOG_FILE);
    }

    if (!diskCatalog && !inlineMirror) return null;

    if (diskCatalog) {
      if (preferLiveDiskOnly) {
        return normalizeIncomingServerCatalogObject(diskCatalog, null, extSyncMeta);
      }
      const inlineOnlyUnsyncedToDisk =
        inlineMirror &&
        extSyncMeta &&
        extSyncMeta.diskSynced === false &&
        (Number(inlineMirror.updatedAt) || 0) > (Number(diskCatalog.updatedAt) || 0);
      if (inlineOnlyUnsyncedToDisk) {
        return normalizeIncomingServerCatalogObject(inlineMirror, diskCatalog, extSyncMeta);
      }
      return normalizeIncomingServerCatalogObject(diskCatalog, null, extSyncMeta);
    }

    return normalizeIncomingServerCatalogObject(inlineMirror, null, extSyncMeta);
  }

  /**
   * 五级严格全序分类状态戳合并（支持 v8.0.6 条目级状态戳与 v8.0.5 旧快照双向兼容）
   */
  function computeMergedFoldersState(serverSnap, localState, mergedFolderTombs, localSyncMeta) {
    const {
      localCustoms,
      localOverrides,
      localDeletedBuiltins,
      localCharBound
    } = localState;

    const mergedStamps = sanitizeFolderItemStampsForCatalog(localSyncMeta.folderItemStamps);
    const pmFolders = localSyncMeta.pendingMutations.folders || {};

    // 确保本地现有存活条目在本地状态戳字典中均有基础表示
    const localCustomClean = (Array.isArray(localCustoms) ? localCustoms : [])
      .map(sanitizeCustomFolderItem)
      .filter(Boolean);
    localCustomClean.forEach((cf) => {
      if (!mergedStamps.custom[cf.id]) {
        mergedStamps.custom[cf.id] = { ts: 1, clientId: '', opSeq: 0, active: true, value: cf, createdTs: 1 };
      } else if (mergedStamps.custom[cf.id].active) {
        mergedStamps.custom[cf.id].value = cf;
      }
    });
    Object.keys(mergedFolderTombs || {}).forEach((fid) => {
      const tTs = sanitizeLogicalTs(mergedFolderTombs[fid], 0);
      if (tTs > 0) {
        const tombStamp = { ts: tTs, clientId: '', opSeq: 0, active: false, value: null };
        mergedStamps.custom[fid] = pickWinningFolderStamp('custom', mergedStamps.custom[fid], tombStamp);
      }
    });

    const locOvClean = sanitizeScopedMapOfObjects(localOverrides);
    Object.keys(locOvClean).forEach((sk) => {
      Object.keys(locOvClean[sk]).forEach((bid) => {
        const k = `${sk}::${bid}`;
        if (!mergedStamps.overrides[k]) {
          mergedStamps.overrides[k] = { ts: 1, clientId: '', opSeq: 0, active: true, value: cloneIdbValue(locOvClean[sk][bid]) };
        }
      });
    });

    const locDelClean = sanitizeScopedMapOfStringArrays(localDeletedBuiltins);
    Object.keys(locDelClean).forEach((sk) => {
      locDelClean[sk].forEach((bid) => {
        const k = `${sk}::${bid}`;
        if (!mergedStamps.deletedBuiltins[k]) {
          mergedStamps.deletedBuiltins[k] = { ts: 1, clientId: '', opSeq: 0, active: true, value: null };
        }
      });
    });

    const locBoundClean = sanitizeScopedMapOfStringArrays(localCharBound, true);
    const knownCharBoundScopes = new Set(Object.keys(locBoundClean));
    Object.keys(locBoundClean).forEach((sk) => {
      locBoundClean[sk].forEach((fid) => {
        const k = `${sk}::${fid}`;
        if (!mergedStamps.charBound[k]) {
          mergedStamps.charBound[k] = { ts: 1, clientId: '', opSeq: 0, active: true, value: null };
        }
      });
    });

    const srvFolders = serverSnap && serverSnap.folders && typeof serverSnap.folders === 'object'
      ? serverSnap.folders
      : null;

    if (!srvFolders && !(serverSnap && serverSnap.hasExplicitFolderStamps)) {
      const hasLocalFolders =
        localCustomClean.length > 0 ||
        Object.keys(locOvClean).length > 0 ||
        Object.keys(locDelClean).length > 0 ||
        Object.keys(locBoundClean).length > 0;
      return {
        mergedCustoms: localCustomClean,
        mergedOverrides: locOvClean,
        mergedDeletedBuiltins: locDelClean,
        mergedCharBound: locBoundClean,
        mergedFolderStamps: mergedStamps,
        localFoldersChanged: false,
        needPushLocalFolders: Boolean(!serverSnap ? hasLocalFolders : hasLocalFolders)
      };
    }

    const srvCustomClean = srvFolders && Array.isArray(srvFolders.customFolders)
      ? srvFolders.customFolders.map(sanitizeCustomFolderItem).filter(Boolean)
      : [];
    const srvOvClean = srvFolders ? sanitizeScopedMapOfObjects(srvFolders.scopedBuiltinOverrides) : {};
    const srvDelClean = srvFolders ? sanitizeScopedMapOfStringArrays(srvFolders.deletedBuiltins) : {};
    const srvBoundClean = srvFolders ? sanitizeScopedMapOfStringArrays(srvFolders.charBoundFolders, true) : {};
    Object.keys(srvBoundClean).forEach((sk) => knownCharBoundScopes.add(sk));

    if (serverSnap && serverSnap.hasExplicitFolderStamps && serverSnap.folderItemStamps) {
      // v8.0.6 -> v8.0.6：直接使用五级严格全序连接半格合并全部四类状态戳
      ['custom', 'overrides', 'deletedBuiltins', 'charBound'].forEach((kind) => {
        const srvKindMap = serverSnap.folderItemStamps[kind] || {};
        Object.keys(srvKindMap).forEach((k) => {
          mergedStamps[kind][k] = pickWinningFolderStamp(kind, mergedStamps[kind][k], srvKindMap[k]);
        });
      });
      // 防御性补齐 srvFolders 中可能存在但漏写戳的条目
      srvCustomClean.forEach((cf) => {
        const syn = { ts: 1, clientId: '', opSeq: 0, active: true, value: cf, createdTs: 1 };
        mergedStamps.custom[cf.id] = pickWinningFolderStamp('custom', mergedStamps.custom[cf.id], syn);
      });
      Object.keys(srvOvClean).forEach((sk) => {
        Object.keys(srvOvClean[sk]).forEach((bid) => {
          const k = `${sk}::${bid}`;
          const syn = { ts: 1, clientId: '', opSeq: 0, active: true, value: cloneIdbValue(srvOvClean[sk][bid]) };
          mergedStamps.overrides[k] = pickWinningFolderStamp('overrides', mergedStamps.overrides[k], syn);
        });
      });
      Object.keys(srvDelClean).forEach((sk) => {
        srvDelClean[sk].forEach((bid) => {
          const k = `${sk}::${bid}`;
          const syn = { ts: 1, clientId: '', opSeq: 0, active: true, value: null };
          mergedStamps.deletedBuiltins[k] = pickWinningFolderStamp('deletedBuiltins', mergedStamps.deletedBuiltins[k], syn);
        });
      });
      Object.keys(srvBoundClean).forEach((sk) => {
        srvBoundClean[sk].forEach((fid) => {
          const k = `${sk}::${fid}`;
          const syn = { ts: 1, clientId: '', opSeq: 0, active: true, value: null };
          mergedStamps.charBound[k] = pickWinningFolderStamp('charBound', mergedStamps.charBound[k], syn);
        });
      });
    } else if (srvFolders) {
      // v8.0.5 -> v8.0.6：远端无 folderItemStamps，兼容吸纳 v8.0.5 修改，同时凭 pendingMutations prevValue 保护本端未决修改
      const srvFUpd = sanitizeLogicalTs(serverSnap.foldersUpdatedAt || serverSnap.updatedAt, 1);
      const localWasPreviouslySynced = sanitizeLogicalTs(localSyncMeta.lastSyncedAt, 0) > 0;

      const srvCustomById = new Map();
      srvCustomClean.forEach((cf) => srvCustomById.set(cf.id, cf));
      srvCustomClean.forEach((cf) => {
        const pCustom = pmFolders.custom && pmFolders.custom[cf.id];
        const locSt = mergedStamps.custom[cf.id];
        let synTs = 1;
        if (!pCustom) {
          const locTs = sanitizeLogicalTs(locSt?.ts, 0);
          synTs = (!locSt || (!deepEqualSyncVal(locSt.value, cf) && srvFUpd >= locTs)) ? Math.max(srvFUpd, locTs) : 1;
        } else if (pCustom.prevValue && !deepEqualSyncVal(cf, pCustom.prevValue) && !deepEqualSyncVal(cf, pCustom.value)) {
          synTs = srvFUpd;
        }
        const syn = { ts: synTs, clientId: '', opSeq: 0, active: true, value: cf, createdTs: locSt?.createdTs || synTs };
        mergedStamps.custom[cf.id] = pickWinningFolderStamp('custom', locSt, syn);
      });

      // overrides
      const allOvKeys = new Set(Object.keys(mergedStamps.overrides));
      Object.keys(srvOvClean).forEach((sk) => {
        Object.keys(srvOvClean[sk]).forEach((bid) => allOvKeys.add(`${sk}::${bid}`));
      });
      allOvKeys.forEach((k) => {
        const sep = k.lastIndexOf('::');
        if (sep <= 0) return;
        const sk = k.slice(0, sep);
        const bid = k.slice(sep + 2);
        const srvVal = (srvOvClean[sk] && srvOvClean[sk][bid]) || null;
        const locSt = mergedStamps.overrides[k];
        const pOv = pmFolders.overrides && pmFolders.overrides[k];
        if (srvVal) {
          let synTs = 1;
          if (!pOv) {
            const locTs = sanitizeLogicalTs(locSt?.ts, 0);
            synTs = (!locSt || !locSt.active || (!deepEqualSyncVal(locSt.value, srvVal) && srvFUpd >= locTs))
              ? Math.max(srvFUpd, locTs)
              : 1;
          } else if (pOv.prevValue && !deepEqualSyncVal(srvVal, pOv.prevValue) && !deepEqualSyncVal(srvVal, pOv.value)) {
            synTs = srvFUpd;
          }
          mergedStamps.overrides[k] = pickWinningFolderStamp('overrides', locSt, {
            ts: synTs, clientId: '', opSeq: 0, active: true, value: cloneIdbValue(srvVal)
          });
        } else if (locSt && locSt.active && !pOv && localWasPreviouslySynced && srvFUpd > sanitizeLogicalTs(locSt.ts, 0)) {
          mergedStamps.overrides[k] = pickWinningFolderStamp('overrides', locSt, {
            ts: srvFUpd, clientId: '', opSeq: 0, active: false, value: null
          });
        }
      });

      // deletedBuiltins & charBound
      const mergeLegacyBoolSet = (kind, srvCleanMap, pmMap) => {
        const srvSet = new Set();
        Object.keys(srvCleanMap).forEach((sk) => {
          srvCleanMap[sk].forEach((fid) => srvSet.add(`${sk}::${fid}`));
        });
        const allKeys = new Set([...Object.keys(mergedStamps[kind]), ...srvSet]);
        allKeys.forEach((k) => {
          const inSrv = srvSet.has(k);
          const locSt = mergedStamps[kind][k];
          const pItem = pmMap && pmMap[k];
          if (inSrv) {
            let synTs = 1;
            if (!pItem) {
              const locTs = sanitizeLogicalTs(locSt?.ts, 0);
              synTs = (!locSt || !locSt.active) && srvFUpd >= locTs ? Math.max(srvFUpd, locTs) : 1;
            }
            mergedStamps[kind][k] = pickWinningFolderStamp(kind, locSt, {
              ts: synTs, clientId: '', opSeq: 0, active: true, value: null
            });
          } else if (locSt && locSt.active && !pItem && localWasPreviouslySynced && srvFUpd > sanitizeLogicalTs(locSt.ts, 0)) {
            mergedStamps[kind][k] = pickWinningFolderStamp(kind, locSt, {
              ts: srvFUpd, clientId: '', opSeq: 0, active: false, value: null
            });
          }
        });
      };

      mergeLegacyBoolSet('deletedBuiltins', srvDelClean, pmFolders.deletedBuiltins);
      mergeLegacyBoolSet('charBound', srvBoundClean, pmFolders.charBound);
    }

    // 再次确保显式文件夹删除墓碑反映在 custom 状态戳上
    Object.keys(mergedFolderTombs || {}).forEach((fid) => {
      const tTs = sanitizeLogicalTs(mergedFolderTombs[fid], 0);
      if (tTs > 0) {
        mergedStamps.custom[fid] = pickWinningFolderStamp('custom', mergedStamps.custom[fid], {
          ts: tTs, clientId: '', opSeq: 0, active: false, value: null
        });
      }
    });

    // 由合并后的状态戳重建确定性有序的四类分类数据结构（消除双端数组顺序不同造成的乒乓重推）
    const activeCustomEntries = [];
    Object.keys(mergedStamps.custom).forEach((fid) => {
      const st = mergedStamps.custom[fid];
      if (st && st.active && st.value) {
        const cleanCf = sanitizeCustomFolderItem(st.value);
        if (cleanCf) {
          activeCustomEntries.push({
            cf: cleanCf,
            sortTs: sanitizeLogicalTs(st.createdTs || st.ts, 1)
          });
        }
      }
    });
    activeCustomEntries.sort((a, b) => {
      if (a.sortTs !== b.sortTs) return a.sortTs - b.sortTs;
      return codeUnitCompare(a.cf.id, b.cf.id);
    });
    const mergedCustoms = activeCustomEntries.map((e) => e.cf);

    const mergedOverrides = {};
    Object.keys(mergedStamps.overrides).sort().forEach((k) => {
      const st = mergedStamps.overrides[k];
      if (!st || !st.active || !st.value) return;
      const sep = k.lastIndexOf('::');
      if (sep <= 0) return;
      const sk = k.slice(0, sep);
      const bid = k.slice(sep + 2);
      const cleanSk = sanitizeBuiltinOverridesMap({ [bid]: st.value });
      if (cleanSk[bid]) {
        if (!mergedOverrides[sk]) mergedOverrides[sk] = {};
        mergedOverrides[sk][bid] = cleanSk[bid];
      }
    });

    const mergedDeletedBuiltins = {};
    Object.keys(mergedStamps.deletedBuiltins).sort().forEach((k) => {
      const st = mergedStamps.deletedBuiltins[k];
      if (!st || !st.active) return;
      const sep = k.lastIndexOf('::');
      if (sep <= 0) return;
      const sk = k.slice(0, sep);
      const bid = k.slice(sep + 2);
      if (!mergedDeletedBuiltins[sk]) mergedDeletedBuiltins[sk] = [];
      if (!mergedDeletedBuiltins[sk].includes(bid)) mergedDeletedBuiltins[sk].push(bid);
    });

    const mergedCharBound = {};
    Array.from(knownCharBoundScopes).sort().forEach((sk) => {
      if (!sk || sk === '__GLOBAL__' || isUnsafeObjKey(sk)) return;
      mergedCharBound[sk] = [];
    });
    Object.keys(mergedStamps.charBound).sort().forEach((k) => {
      const st = mergedStamps.charBound[k];
      if (!st || !st.active) return;
      const sep = k.lastIndexOf('::');
      if (sep <= 0) return;
      const sk = k.slice(0, sep);
      const fid = k.slice(sep + 2);
      if (!mergedCharBound[sk]) mergedCharBound[sk] = [];
      if (!mergedCharBound[sk].includes(fid)) mergedCharBound[sk].push(fid);
    });

    const localFoldersChanged =
      !deepEqualSyncVal(mergedCustoms, localCustomClean) ||
      !deepEqualSyncVal(mergedOverrides, locOvClean) ||
      !deepEqualSyncVal(mergedDeletedBuiltins, locDelClean) ||
      !deepEqualSyncVal(mergedCharBound, locBoundClean);

    const needPushLocalFolders =
      !srvFolders ||
      !deepEqualSyncVal(mergedCustoms, srvCustomClean) ||
      !deepEqualSyncVal(mergedOverrides, srvOvClean) ||
      !deepEqualSyncVal(mergedDeletedBuiltins, srvDelClean) ||
      !deepEqualSyncVal(mergedCharBound, srvBoundClean);

    return {
      mergedCustoms,
      mergedOverrides,
      mergedDeletedBuiltins,
      mergedCharBound,
      mergedFolderStamps: mergedStamps,
      localFoldersChanged,
      needPushLocalFolders
    };
  }

  /**
   * 核心先读后合再写（Read-Merge-Write）推送管线：
   * 1) 推送前先拉取最新服务端快照合并；
   * 2) Pre-Flight 先行染色单事务：在发出任何 HTTP 上传或修改 libraryMirror 前，将所涉实体 everEnteredSync 原子持久化为 true；
   * 3) 生成严格真实因果继承的 recentWriteTokens (<=64) 与正白名单载荷落盘；
   * 4) 80ms 即时回读校验 + 最多 3 次退避重试 + 2.8s~3.8s 延迟结算复核。
   */
  async function buildAndPushSnapshotToServer(retryAttempt = 0) {
    if (isDestroyed) return false;

    const observedServer = await readCombinedServerSnapshot({ preferLiveDiskOnly: true });
    if (isDestroyed) return false;

    const [localTracks, localCustoms, localOverrides, localDeletedBuiltins, localCharBound, rawTombs, rawSyncMeta] =
      await Promise.all([
        trackRepo.getAllTracks(),
        folderRepo.getCustomFoldersRaw(),
        folderRepo.getScopedBuiltinOverridesAll(),
        folderRepo.getDeletedBuiltinsAll(),
        folderRepo.getCharBoundFoldersAll(),
        idb.getSettingRaw(SETTING_KEYS.DELETED_TRACK_TOMBSTONES, null),
        idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, null)
      ]);

    if (isDestroyed) return false;

    const localTombs = ensureTombstonesStructure(rawTombs);
    const syncMeta = ensureSyncMetaStructure(rawSyncMeta);

    if (observedServer) {
      const maxRemTs = extractMaxRemoteLogicalTs(observedServer);
      if (maxRemTs > syncMeta.clockState.maxObservedRemoteTs) {
        syncMeta.clockState.maxObservedRemoteTs = maxRemTs;
      }
      if (Array.isArray(observedServer.tracks)) {
        observedServer.tracks.forEach((rt) => {
          if (rt && rt.id) syncMeta.everObservedServerTrackIds[rt.id] = 1;
        });
      }
      Object.keys(observedServer.deletedTracks || {}).forEach((tid) => {
        if (tid) syncMeta.everObservedServerTrackIds[tid] = 1;
      });
      if (observedServer.folders && Array.isArray(observedServer.folders.customFolders)) {
        observedServer.folders.customFolders.forEach((cf) => {
          if (cf && cf.id) syncMeta.everObservedServerFolderIds[cf.id] = 1;
        });
      }
      Object.keys(observedServer.deletedFolders || {}).forEach((fid) => {
        if (fid) syncMeta.everObservedServerFolderIds[fid] = 1;
      });
      settlePendingMutationsAgainstServerSync(syncMeta, observedServer);
    }

    // 收集本地未确认删除墓碑（确保不被 TTL 或截断提前丢弃）
    const unconfirmedTrackDelTombs = {};
    Object.keys(syncMeta.pendingMutations.tracks).forEach((tid) => {
      const e = syncMeta.pendingMutations.tracks[tid];
      if (e && e.lifecycle && e.lifecycle.op === 'delete') {
        unconfirmedTrackDelTombs[tid] = sanitizeLogicalTs(e.lifecycle.stamp?.ts, Date.now());
      }
    });
    const unconfirmedFolderDelTombs = {};
    Object.keys(syncMeta.pendingMutations.folders.custom).forEach((fid) => {
      const e = syncMeta.pendingMutations.folders.custom[fid];
      if (e && e.active === false) {
        unconfirmedFolderDelTombs[fid] = sanitizeLogicalTs(e.stamp?.ts, Date.now());
      }
    });

    const mergedTrackTombs = mergeTombstoneMaps(
      localTombs.tracks,
      observedServer && observedServer.deletedTracks,
      unconfirmedTrackDelTombs
    );
    const mergedFolderTombs = mergeTombstoneMaps(
      localTombs.folders,
      observedServer && observedServer.deletedFolders,
      unconfirmedFolderDelTombs
    );

    // 合并曲目（先加载本地存活曲目，再将 observedServer 中新增或更新的字段合入）
    const mergedTrackById = new Map();
    const deletedLocalIdsToApply = [];
    for (let i = 0; i < localTracks.length; i++) {
      const lt = localTracks[i];
      if (!lt || !lt.id) continue;
      const ltMaxTs = getMaxTrackStampTs(lt);
      if (mergedTrackTombs[lt.id] && mergedTrackTombs[lt.id] >= ltMaxTs) {
        deletedLocalIdsToApply.push(lt.id);
      } else {
        mergedTrackById.set(lt.id, lt);
      }
    }

    let pulledDuringPush = false;
    if (observedServer && Array.isArray(observedServer.tracks)) {
      for (let i = 0; i < observedServer.tracks.length; i++) {
        const rClean = observedServer.tracks[i];
        if (!rClean || !rClean.id) continue;
        const rMaxTs = getMaxTrackStampTs(rClean);
        if (mergedTrackTombs[rClean.id] && mergedTrackTombs[rClean.id] >= rMaxTs) continue;
        const existingLocal = mergedTrackById.get(rClean.id) || null;
        if (!existingLocal) {
          await trackRepo.saveTrackMeta(cloneIdbValue(rClean), { fromServerSync: true });
          mergedTrackById.set(rClean.id, cloneIdbValue(rClean));
          pulledDuringPush = true;
        } else {
          const merged = mergeServerAndLocalTrack(existingLocal, rClean, {
            pendingTrackEntry: syncMeta.pendingMutations.tracks[rClean.id],
            knownSyncedClientSum: syncMeta.lastSyncedClientPlaySums[rClean.id]
          });
          mergedTrackById.set(rClean.id, merged);
          if (!deepEqualSyncVal(sanitizeTrackForServerCatalog(merged), sanitizeTrackForServerCatalog(existingLocal))) {
            await trackRepo.saveTrackMeta(merged, { fromServerSync: true });
            pulledDuringPush = true;
          }
        }
      }
    }

    for (let di = 0; di < deletedLocalIdsToApply.length; di++) {
      await trackRepo.deleteTrackLocalOnlyFromSync(deletedLocalIdsToApply[di]);
      pulledDuringPush = true;
    }

    const folderMerge = computeMergedFoldersState(
      observedServer,
      { localCustoms, localOverrides, localDeletedBuiltins, localCharBound },
      mergedFolderTombs,
      syncMeta
    );
    syncMeta.folderItemStamps = folderMerge.mergedFolderStamps;

    if (folderMerge.localFoldersChanged) {
      await folderRepo.mutateFolderStateAtomic(
        (draft) => {
          draft.customFolders = folderMerge.mergedCustoms;
          draft.scopedOverridesAll = folderMerge.mergedOverrides;
          draft.deletedBuiltinsAll = folderMerge.mergedDeletedBuiltins;
          draft.charBoundFoldersAll = folderMerge.mergedCharBound;
        },
        { fromServerSync: true }
      );
      pulledDuringPush = true;
    }

    const orderedTracks = Array.from(mergedTrackById.values()).sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const cleanTracks = [];
    for (let i = 0; i < orderedTracks.length && cleanTracks.length < MAX_BACKUP_TRACKS; i++) {
      const clean = sanitizeTrackForServerCatalog(orderedTracks[i]);
      if (clean) cleanTracks.push(clean);
    }

    const now = Math.max(Date.now(), sanitizeLogicalTs(syncMeta.clockState.lastTs, 0));
    const prevRev = Math.max(
      Number(syncMeta.lastSyncedRev) || 0,
      Number(observedServer && observedServer.rev) || 0
    );
    const nextRev = prevRev + 1;
    const myCid = syncMeta.clockState.clientId;
    const myWriteToken = `wt_${myCid}_${Date.now().toString(36)}_${(++localWriteTokenSeq).toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const recentWriteTokens = buildNextRecentWriteTokens(myWriteToken, observedServer);

    const foldersPayload = {
      customFolders: folderMerge.mergedCustoms.map(sanitizeCustomFolderItem).filter(Boolean),
      scopedBuiltinOverrides: sanitizeScopedMapOfObjects(folderMerge.mergedOverrides),
      deletedBuiltins: sanitizeScopedMapOfStringArrays(folderMerge.mergedDeletedBuiltins),
      charBoundFolders: sanitizeScopedMapOfStringArrays(folderMerge.mergedCharBound, true)
    };
    const cleanFolderStampsPayload = sanitizeFolderItemStampsForCatalog(syncMeta.folderItemStamps);

    // Pre-Flight 先行同步染色：在任何网络请求或 libraryMirror 赋值之前，原子持久化 everEnteredSync = true 与本次 uploadedToken！
    const payloadTrackIds = cleanTracks.map((t) => t.id);
    const payloadCustomFolderIds = foldersPayload.customFolders.map((cf) => cf.id);
    await trackRepo.markEntitiesEnteredSyncPreFlight(payloadTrackIds, payloadCustomFolderIds);

    // 在本地同步元数据中登记本次尝试携带的 uploadedToken 与 unconfirmedUploads
    await idb.runReadwriteTx(['settings'], ({ settings }) => {
      const reqSm = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);
      reqSm.onsuccess = () => {
        const curSm = ensureSyncMetaStructure(reqSm.result && reqSm.result.value);
        curSm.folderItemStamps = syncMeta.folderItemStamps;
        curSm.clockState.maxObservedRemoteTs = Math.max(
          curSm.clockState.maxObservedRemoteTs,
          syncMeta.clockState.maxObservedRemoteTs
        );
        Object.assign(curSm.everObservedServerTrackIds, syncMeta.everObservedServerTrackIds);
        Object.assign(curSm.everObservedServerFolderIds, syncMeta.everObservedServerFolderIds);

        Object.keys(curSm.pendingMutations.tracks).forEach((tid) => {
          const pm = curSm.pendingMutations.tracks[tid];
          if (!pm) return;
          if (pm.lifecycle && !pm.lifecycle.uploadedToken) pm.lifecycle.uploadedToken = myWriteToken;
          if (pm.fields) {
            Object.keys(pm.fields).forEach((fg) => {
              if (pm.fields[fg] && !pm.fields[fg].uploadedToken) pm.fields[fg].uploadedToken = myWriteToken;
            });
          }
          if (pm.playStat && !pm.playStat.uploadedToken) pm.playStat.uploadedToken = myWriteToken;
        });
        ['custom', 'overrides', 'deletedBuiltins', 'charBound'].forEach((kind) => {
          const fm = curSm.pendingMutations.folders[kind] || {};
          Object.keys(fm).forEach((k) => {
            if (fm[k] && !fm[k].uploadedToken) fm[k].uploadedToken = myWriteToken;
          });
        });

        if (!curSm.unconfirmedUploads.includes(myWriteToken)) {
          curSm.unconfirmedUploads.push(myWriteToken);
          if (curSm.unconfirmedUploads.length > 32) {
            curSm.unconfirmedUploads = curSm.unconfirmedUploads.slice(-32);
          }
        }
        settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: { tracks: mergedTrackTombs, folders: mergedFolderTombs } });
        settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: curSm });
      };
    });

    if (isDestroyed) return false;

    // 严格正白名单组装服务端目录载荷：绝不含 pendingMutations / clockState / _provenance / provenance 等私有字段
    const fullPayload = {
      schema: 'ST_APPLE_MIAO_SERVER_LIB_V1',
      extVersion: VERSION,
      rev: nextRev,
      updatedAt: now,
      foldersUpdatedAt: Math.max(sanitizeLogicalTs(syncMeta.foldersUpdatedAt, 0), now),
      writeToken: myWriteToken,
      recentWriteTokens,
      trackCount: cleanTracks.length,
      tracks: cleanTracks,
      folders: foldersPayload,
      folderItemStamps: cleanFolderStampsPayload,
      deletedTracks: pruneTombstonesMap(mergedTrackTombs),
      deletedFolders: pruneTombstonesMap(mergedFolderTombs)
    };

    const hasDiskCatalogApi = Boolean(diskStore && typeof diskStore.uploadServerJsonCatalog === 'function');
    let diskOk = false;
    if (hasDiskCatalogApi) {
      diskOk = await diskStore.uploadServerJsonCatalog(SERVER_LIBRARY_CATALOG_FILE, fullPayload);
    }

    const extObj = getExtContainer(true);
    if (extObj) {
      // 当主目录 JSON 已成功写入酒馆 user/files/stbgm_server_library_v1.json 时（diskOk === true），
      // extensionSettings 仅存放纯数值/布尔摘要，零曲目字符串、零本地文件名、零角色卡名，彻底杜绝任何 API 密钥扫描插件误报！
      // 仅在极端无 CSRF 早期启动写盘失败（diskOk === false）时临时暂存轻量曲目列表兜底，一旦写盘恢复立即自动清空。
      extObj.librarySyncMeta = {
        rev: nextRev,
        updatedAt: now,
        trackCount: cleanTracks.length,
        diskSynced: diskOk
      };
      if (diskOk) {
        extObj.libraryMirror = {
          rev: nextRev,
          updatedAt: now,
          foldersUpdatedAt: fullPayload.foldersUpdatedAt,
          diskBacked: true
        };
      } else {
        const rawInlineSlice =
          cleanTracks.length <= MAX_INLINE_EXTENSION_MIRROR_TRACKS
            ? cleanTracks
            : cleanTracks.slice(cleanTracks.length - MAX_INLINE_EXTENSION_MIRROR_TRACKS);
        const inlineTracks = rawInlineSlice.map(sanitizeTrackForExtensionMirror).filter(Boolean);
        extObj.libraryMirror = {
          rev: nextRev,
          updatedAt: now,
          foldersUpdatedAt: fullPayload.foldersUpdatedAt,
          truncated: cleanTracks.length > MAX_INLINE_EXTENSION_MIRROR_TRACKS,
          tracks: inlineTracks,
          folders: foldersPayload,
          deletedTracks: fullPayload.deletedTracks,
          deletedFolders: fullPayload.deletedFolders
        };
      }
      if (typeof saveSettingsDebounced === 'function') {
        try { saveSettingsDebounced(); } catch (_) {}
      }
    }

    // 关键安全边界：若主服务端目录上传失败（如早启动无 CSRF 403、断网或 502 超时），
    // 允许保留 extensionSettings.libraryMirror 轻量镜像供跨浏览器预览，但严禁虚假销账 pendingMutations 或标记 CONFIRMED_ON_SERVER！
    if ((hasDiskCatalogApi && !diskOk) || (!diskOk && !extObj)) {
      scheduleSettlementAudit(2800 + Math.floor(Math.random() * 900));
      return false;
    }

    // 即时回读校验（检测无 CAS 服务端在并发窗口内的写写冲突）
    let verifiedServerSnap = fullPayload;
    if (diskOk && diskStore && typeof diskStore.readServerJsonCatalog === 'function' && !isDestroyed) {
      await new Promise((r) => setTimeout(r, 60 + Math.floor(Math.random() * 25)));
      if (!isDestroyed) {
        const readBack = await readCombinedServerSnapshot({ preferLiveDiskOnly: true });
        if (readBack) {
          const ourWriteSurvived = isTokenObservedInServerAncestors(myWriteToken, readBack);
          if (!ourWriteSurvived) {
            if (retryAttempt < MAX_CONFLICT_RETRIES && !isDestroyed) {
              const backoffMs = 70 * (retryAttempt + 1) + Math.floor(Math.random() * 50);
              await new Promise((r) => setTimeout(r, backoffMs));
              return buildAndPushSnapshotToServer(retryAttempt + 1);
            }
            // 超过重试上限：绝不伪造已确认，保留 pendingMutations 并安排延迟复核继续收敛
            scheduleSettlementAudit(2800 + Math.floor(Math.random() * 900));
            return false;
          }
          verifiedServerSnap = readBack;
        }
      }
    }

    // 回读确认通过：在同一事务内对实际已被 verifiedServerSnap 接纳的变更做精确销账，并升级存活实体的 CONFIRMED_ON_SERVER 标记
    await idb.runReadwriteTx(['tracks', 'settings'], ({ tracks, settings }) => {
      const reqAllTrks = tracks.getAll();
      const reqCustoms = settings.get(SETTING_KEYS.CUSTOM_FOLDERS);
      const reqSm = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSm.onsuccess = () => {
        const curSm = ensureSyncMetaStructure(reqSm.result && reqSm.result.value);
        curSm.lastSyncedRev = Math.max(curSm.lastSyncedRev, Number(verifiedServerSnap.rev) || nextRev);
        curSm.lastSyncedAt = Date.now();
        curSm.foldersUpdatedAt = Math.max(curSm.foldersUpdatedAt, Number(fullPayload.foldersUpdatedAt) || now);
        curSm.lastObservedServerWriteToken = getSnapshotWriteToken(verifiedServerSnap) || myWriteToken;
        curSm.lastConfirmedWriteToken = myWriteToken;
        curSm.unconfirmedUploads = curSm.unconfirmedUploads.filter((tok) => tok !== myWriteToken);

        cleanTracks.forEach((ct) => {
          curSm.everObservedServerTrackIds[ct.id] = 1;
          curSm.lastSyncedClientPlaySums[ct.id] = sumPlayByClientMap(ct.playByClient);
        });
        foldersPayload.customFolders.forEach((cf) => {
          curSm.everObservedServerFolderIds[cf.id] = 1;
        });

        settlePendingMutationsAgainstServerSync(curSm, verifiedServerSnap);

        const confirmedTrackSet = new Set(cleanTracks.map((t) => t.id));
        const liveTrks = reqAllTrks.result || [];
        for (let i = 0; i < liveTrks.length; i++) {
          const lt = liveTrks[i];
          if (lt && lt.id && confirmedTrackSet.has(lt.id)) {
            if (!lt._provenance || lt._provenance.remotePresence !== 'CONFIRMED_ON_SERVER' || !lt._provenance.everEnteredSync) {
              const copy = cloneIdbValue(lt);
              const prevKind = (copy._provenance && copy._provenance.originKind) || 'LEGACY_OR_UNKNOWN';
              copy._provenance = {
                originKind: prevKind,
                remotePresence: 'CONFIRMED_ON_SERVER',
                createdByClientId: prevKind === 'LOCAL_USER_CREATED' ? String(copy._provenance?.createdByClientId || '') : '',
                everEnteredSync: true
              };
              tracks.put(copy);
            }
          }
        }

        const rawCustoms = (reqCustoms.result && reqCustoms.result.value) || [];
        if (Array.isArray(rawCustoms)) {
          const confirmedFolderSet = new Set(foldersPayload.customFolders.map((cf) => cf.id));
          let cDirty = false;
          const nextCustoms = rawCustoms.map((cf) => {
            if (!cf || !cf.id || !confirmedFolderSet.has(cf.id)) return cf;
            if (!cf._provenance || cf._provenance.remotePresence !== 'CONFIRMED_ON_SERVER' || !cf._provenance.everEnteredSync) {
              cDirty = true;
              const prevKind = (cf._provenance && cf._provenance.originKind) || 'LEGACY_OR_UNKNOWN';
              return Object.assign({}, cloneIdbValue(cf), {
                _provenance: {
                  originKind: prevKind,
                  remotePresence: 'CONFIRMED_ON_SERVER',
                  createdByClientId: prevKind === 'LOCAL_USER_CREATED' ? String(cf._provenance?.createdByClientId || '') : '',
                  everEnteredSync: true
                }
              });
            }
            return cf;
          });
          if (cDirty) {
            settings.put({ key: SETTING_KEYS.CUSTOM_FOLDERS, value: nextCustoms });
          }
        }

        settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: curSm });
      };
    });

    if (pulledDuringPush && !isDestroyed && typeof onRemoteLibraryPulled === 'function') {
      try { await onRemoteLibraryPulled(); } catch (_) {}
    }

    // 安排 2.8s~3.8s 延迟结算复核：捕获「A 即时回读刚通过后被 B 滞后覆盖」的静默覆盖窗口
    scheduleSettlementAudit(2800 + Math.floor(Math.random() * 1000));
    return true;
  }

  function flushPushNow() {
    if (isDestroyed) return Promise.resolve(false);
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    if (playStatPushTimer) {
      clearTimeout(playStatPushTimer);
      playStatPushTimer = null;
    }
    if (inFlightPushPromise) {
      pendingImmediatePush = true;
      return inFlightPushPromise;
    }
    inFlightPushPromise = buildAndPushSnapshotToServer(0)
      .catch(() => false)
      .finally(() => {
        inFlightPushPromise = null;
        if (pendingImmediatePush && !isDestroyed) {
          pendingImmediatePush = false;
          flushPushNow();
        }
      });
    return inFlightPushPromise;
  }

  function schedulePush(delayMs = 220) {
    if (isDestroyed || isReconciling) return;
    if (playStatPushTimer) {
      clearTimeout(playStatPushTimer);
      playStatPushTimer = null;
    }
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      flushPushNow();
    }, Math.max(40, Number(delayMs) || 220));
  }

  function handleRepositoryCommitted(evt) {
    if (isDestroyed || isReconciling || !evt) return;
    if (evt.kind === 'delete') {
      schedulePush(160);
      return;
    }
    if (evt.kind === 'play_stat') {
      // 纯听歌播放次数递增采用 180 秒低频合并写回，避免每播完或循环一首歌就立刻读写上传整份歌单 JSON 造成移动端耗电发热
      if (!pushTimer && !playStatPushTimer) {
        playStatPushTimer = setTimeout(() => {
          playStatPushTimer = null;
          flushPushNow();
        }, 180000);
      }
      return;
    }
    schedulePush(220);
  }

  async function reconcileOnBoot(opts = {}) {
    if (isDestroyed || isReconciling) return { pulledTracks: 0, deletedFromTombstone: 0, pushedToServer: false };
    isReconciling = true;
    let pulledTracks = 0;
    let deletedFromTombstone = 0;
    let pushedToServer = false;

    try {
      startForegroundAntiEntropyLoop();

      // 先将当前浏览器旧版暂留在 IDB 内的任何本地音频 Blob 自动补传至酒馆 user/files/ 目录
      const rescuedBlobs = await rescueUnuploadedLocalBlobsToDisk({ fromReconcile: true });

      const [
        serverSnap,
        localTracks,
        localCustoms,
        localOverrides,
        localDeletedBuiltins,
        localCharBound,
        rawTombs,
        rawSyncMeta
      ] = await Promise.all([
        readCombinedServerSnapshot({ preferLiveDiskOnly: Boolean(opts.preferLiveDiskOnly) }),
        trackRepo.getAllTracks(),
        folderRepo.getCustomFoldersRaw(),
        folderRepo.getScopedBuiltinOverridesAll(),
        folderRepo.getDeletedBuiltinsAll(),
        folderRepo.getCharBoundFoldersAll(),
        idb.getSettingRaw(SETTING_KEYS.DELETED_TRACK_TOMBSTONES, null),
        idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, null)
      ]);

      if (isDestroyed) return { pulledTracks: 0, deletedFromTombstone: 0, pushedToServer: false };

      const localTombs = ensureTombstonesStructure(rawTombs);
      const localSyncMeta = ensureSyncMetaStructure(rawSyncMeta);

      if (serverSnap) {
        const maxRemTs = extractMaxRemoteLogicalTs(serverSnap);
        if (maxRemTs > localSyncMeta.clockState.maxObservedRemoteTs) {
          localSyncMeta.clockState.maxObservedRemoteTs = maxRemTs;
        }
        if (Array.isArray(serverSnap.tracks)) {
          serverSnap.tracks.forEach((rt) => {
            if (rt && rt.id) localSyncMeta.everObservedServerTrackIds[rt.id] = 1;
          });
        }
        Object.keys(serverSnap.deletedTracks || {}).forEach((tid) => {
          if (tid) localSyncMeta.everObservedServerTrackIds[tid] = 1;
        });
        if (serverSnap.folders && Array.isArray(serverSnap.folders.customFolders)) {
          serverSnap.folders.customFolders.forEach((cf) => {
            if (cf && cf.id) localSyncMeta.everObservedServerFolderIds[cf.id] = 1;
          });
        }
        Object.keys(serverSnap.deletedFolders || {}).forEach((fid) => {
          if (fid) localSyncMeta.everObservedServerFolderIds[fid] = 1;
        });
        settlePendingMutationsAgainstServerSync(localSyncMeta, serverSnap);
      }

      const unconfirmedTrackDelTombs = {};
      Object.keys(localSyncMeta.pendingMutations.tracks).forEach((tid) => {
        const e = localSyncMeta.pendingMutations.tracks[tid];
        if (e && e.lifecycle && e.lifecycle.op === 'delete') {
          unconfirmedTrackDelTombs[tid] = sanitizeLogicalTs(e.lifecycle.stamp?.ts, Date.now());
        }
      });
      const unconfirmedFolderDelTombs = {};
      Object.keys(localSyncMeta.pendingMutations.folders.custom).forEach((fid) => {
        const e = localSyncMeta.pendingMutations.folders.custom[fid];
        if (e && e.active === false) {
          unconfirmedFolderDelTombs[fid] = sanitizeLogicalTs(e.stamp?.ts, Date.now());
        }
      });

      const mergedTrackTombs = mergeTombstoneMaps(
        localTombs.tracks,
        serverSnap && serverSnap.deletedTracks,
        unconfirmedTrackDelTombs
      );
      const mergedFolderTombs = mergeTombstoneMaps(
        localTombs.folders,
        serverSnap && serverSnap.deletedFolders,
        unconfirmedFolderDelTombs
      );

      if (
        !deepEqualSyncVal(mergedTrackTombs, localTombs.tracks) ||
        !deepEqualSyncVal(mergedFolderTombs, localTombs.folders)
      ) {
        await saveLocalTombstones({ tracks: mergedTrackTombs, folders: mergedFolderTombs });
      }

      const localById = new Map();
      for (let i = 0; i < localTracks.length; i++) {
        const lt = localTracks[i];
        if (!lt || !lt.id) continue;
        const ltMaxTs = getMaxTrackStampTs(lt);
        if (mergedTrackTombs[lt.id] && mergedTrackTombs[lt.id] >= ltMaxTs) {
          await trackRepo.deleteTrackLocalOnlyFromSync(lt.id);
          deletedFromTombstone++;
        } else {
          localById.set(lt.id, lt);
        }
      }

      let needPushTracks = rescuedBlobs > 0;
      const serverTrackIds = new Set();

      if (serverSnap && Array.isArray(serverSnap.tracks)) {
        for (let i = 0; i < serverSnap.tracks.length; i++) {
          const rClean = serverSnap.tracks[i];
          if (!rClean || !rClean.id) continue;
          const rMaxTs = getMaxTrackStampTs(rClean);
          if (mergedTrackTombs[rClean.id] && mergedTrackTombs[rClean.id] >= rMaxTs) {
            needPushTracks = true;
            continue;
          }

          serverTrackIds.add(rClean.id);
          const existingLocal = localById.get(rClean.id) || null;
          if (!existingLocal) {
            await trackRepo.saveTrackMeta(cloneIdbValue(rClean), { fromServerSync: true });
            if (rClean.playByClient && typeof rClean.playByClient === 'object') {
              localSyncMeta.lastSyncedClientPlaySums[rClean.id] = sumPlayByClientMap(rClean.playByClient);
            }
            pulledTracks++;
          } else {
            const localMissedDisk =
              !isUrlOriginTrack(existingLocal) &&
              !getPackTavernDiskPath(existingLocal) &&
              Boolean(getPackTavernDiskPath(rClean));

            const merged = mergeServerAndLocalTrack(existingLocal, rClean, {
              pendingTrackEntry: localSyncMeta.pendingMutations.tracks[rClean.id],
              knownSyncedClientSum: localSyncMeta.lastSyncedClientPlaySums[rClean.id]
            });

            const cleanMergedForCmp = sanitizeTrackForServerCatalog(merged);
            const cleanExistingForCmp = sanitizeTrackForServerCatalog(existingLocal);
            const cleanRemoteForCmp = sanitizeTrackForServerCatalog(rClean);

            if (!deepEqualSyncVal(cleanMergedForCmp, cleanExistingForCmp) || localMissedDisk) {
              await trackRepo.saveTrackMeta(merged, { fromServerSync: true });
              localById.set(rClean.id, merged);
              if (localMissedDisk && diskStore && isTrueLocalOriginalLinkTrack(merged)) {
                diskStore.setLocalTrackMissing(getLocalRefKeyForTrack(merged), false);
              }
              pulledTracks++;
            }
            if (!deepEqualSyncVal(cleanMergedForCmp, cleanRemoteForCmp)) {
              needPushTracks = true;
            } else if (merged.playByClient && typeof merged.playByClient === 'object') {
              localSyncMeta.lastSyncedClientPlaySums[rClean.id] = sumPlayByClientMap(merged.playByClient);
            }
          }
        }
      }

      localById.forEach((_lt, tid) => {
        if (!serverTrackIds.has(tid)) {
          needPushTracks = true;
        }
      });

      const folderRes = computeMergedFoldersState(
        serverSnap,
        { localCustoms, localOverrides, localDeletedBuiltins, localCharBound },
        mergedFolderTombs,
        localSyncMeta
      );
      localSyncMeta.folderItemStamps = folderRes.mergedFolderStamps;

      if (folderRes.localFoldersChanged) {
        await folderRepo.mutateFolderStateAtomic(
          (draft) => {
            draft.customFolders = folderRes.mergedCustoms;
            draft.scopedOverridesAll = folderRes.mergedOverrides;
            draft.deletedBuiltinsAll = folderRes.mergedDeletedBuiltins;
            draft.charBoundFoldersAll = folderRes.mergedCharBound;
          },
          { fromServerSync: true }
        );
      }

      const serverEmptyWithLocalData = !serverSnap && (localById.size > 0 || folderRes.needPushLocalFolders);
      const tombDiffersFromServer = Boolean(
        serverSnap &&
          (!deepEqualSyncVal(mergedTrackTombs, pruneTombstonesMap(serverSnap.deletedTracks || {})) ||
            !deepEqualSyncVal(mergedFolderTombs, pruneTombstonesMap(serverSnap.deletedFolders || {})))
      );
      const stillHasUnsettledMutations = hasAnyPendingMutations(localSyncMeta);

      await saveLocalSyncMeta(localSyncMeta);

      if (
        needPushTracks ||
        folderRes.needPushLocalFolders ||
        serverEmptyWithLocalData ||
        tombDiffersFromServer ||
        stillHasUnsettledMutations
      ) {
        // 统一收口走 flushPushNow 单推送互斥锁，确保 100% 经过 Pre-Flight 染色与并发回读校验
        pushedToServer = await flushPushNow();
      } else if (serverSnap) {
        localSyncMeta.lastSyncedRev = Math.max(Number(localSyncMeta.lastSyncedRev) || 0, Number(serverSnap.rev) || 0);
        localSyncMeta.lastSyncedAt = Date.now();
        localSyncMeta.foldersUpdatedAt = Math.max(
          Number(localSyncMeta.foldersUpdatedAt) || 0,
          Number(serverSnap.foldersUpdatedAt) || 0
        );
        localSyncMeta.lastObservedServerWriteToken = serverSnap.syntheticToken || serverSnap.writeToken || '';
        await saveLocalSyncMeta(localSyncMeta);
      }

      if (
        (pulledTracks > 0 || deletedFromTombstone > 0 || folderRes.localFoldersChanged) &&
        typeof onRemoteLibraryPulled === 'function'
      ) {
        try { await onRemoteLibraryPulled(); } catch (_) {}
      }
    } catch (err) {
      console.warn('[苹果喵音乐盒] 跨浏览器曲库服务端同步提示:', err);
    } finally {
      isReconciling = false;
    }

    return { pulledTracks, deletedFromTombstone, pushedToServer };
  }

  async function pullFromServerIfNewer(force = false) {
    if (isDestroyed || isReconciling) return false;
    const now = Date.now();
    if (!force && now - lastPullCheckAt < 6000) return false;
    lastPullCheckAt = now;

    try {
      const [localMeta, serverSnap, localTracks] = await Promise.all([
        getLocalSyncMeta(),
        readCombinedServerSnapshot({ preferLiveDiskOnly: true }),
        trackRepo.getAllTracks()
      ]);

      const hasPending = hasAnyPendingMutations(localMeta);
      if (!serverSnap) {
        if (hasPending) {
          const r = await reconcileOnBoot({ preferLiveDiskOnly: true });
          return Boolean(r.pushedToServer);
        }
        return false;
      }

      let serverHasRescuedDiskPath = false;
      if (Array.isArray(serverSnap.tracks) && Array.isArray(localTracks)) {
        const srvDiskMap = new Map();
        for (let i = 0; i < serverSnap.tracks.length; i++) {
          const rt = serverSnap.tracks[i];
          if (rt && rt.id && !isUrlOriginTrack(rt) && getPackTavernDiskPath(rt)) {
            srvDiskMap.set(rt.id, true);
          }
        }
        for (let i = 0; i < localTracks.length; i++) {
          const lt = localTracks[i];
          if (lt && lt.id && !isUrlOriginTrack(lt) && !getPackTavernDiskPath(lt) && srvDiskMap.has(lt.id)) {
            serverHasRescuedDiskPath = true;
            break;
          }
        }
      }

      const srvToken = serverSnap.syntheticToken || serverSnap.writeToken || '';
      const tokenChanged = Boolean(srvToken && srvToken !== localMeta.lastObservedServerWriteToken);

      if (
        !force &&
        !hasPending &&
        !tokenChanged &&
        !serverHasRescuedDiskPath &&
        (Number(serverSnap.rev) || 0) <= (Number(localMeta.lastSyncedRev) || 0) &&
        (Number(serverSnap.updatedAt) || 0) <= (Number(localMeta.lastSyncedAt) || 0)
      ) {
        return false;
      }
      const res = await reconcileOnBoot({ preferLiveDiskOnly: true });
      return Boolean(res.pulledTracks > 0 || res.deletedFromTombstone > 0 || res.pushedToServer);
    } catch (_) {
      return false;
    }
  }

  /**
   * 显式无损压缩入口（供超阈值触发或诊断/测试调用，在同一 ['tracks', 'settings'] 原子事务内执行）
   */
  async function compactPendingMutationsNow(force = true) {
    return idb.runReadwriteTx(['tracks', 'settings'], ({ tracks, settings }, _tx, setResult) => {
      const reqTracks = tracks.getAll();
      const reqCustoms = settings.get(SETTING_KEYS.CUSTOM_FOLDERS);
      const reqCharBound = settings.get(SETTING_KEYS.CHAR_BOUND_FOLDERS);
      const reqTombs = settings.get(SETTING_KEYS.DELETED_TRACK_TOMBSTONES);
      const reqSm = settings.get(SETTING_KEYS.SERVER_LIBRARY_SYNC_META);

      reqSm.onsuccess = () => {
        const liveTrackIdsSet = new Set(
          (reqTracks.result || []).filter((t) => t && (!t.layer || t.layer === 'bgm') && t.id).map((t) => String(t.id))
        );
        const rawCustoms = (reqCustoms.result && reqCustoms.result.value) || [];
        const liveCustomIdsSet = new Set(
          (Array.isArray(rawCustoms) ? rawCustoms : []).map((f) => f && f.id).filter(Boolean)
        );
        const charBoundMap = (reqCharBound.result && reqCharBound.result.value) || {};
        const tombs = ensureTombstonesStructure(reqTombs.result && reqTombs.result.value);
        const syncMeta = ensureSyncMetaStructure(reqSm.result && reqSm.result.value);

        const stats = compactPendingMutationsLosslessInTx(
          syncMeta,
          tombs,
          liveTrackIdsSet,
          liveCustomIdsSet,
          charBoundMap,
          Boolean(force)
        );

        if (stats.reclaimedTracks > 0 || stats.reclaimedFolders > 0) {
          settings.put({ key: SETTING_KEYS.DELETED_TRACK_TOMBSTONES, value: tombs });
          settings.put({ key: SETTING_KEYS.SERVER_LIBRARY_SYNC_META, value: syncMeta });
        }
        setResult(stats);
      };
    });
  }

  function bindRepositoryHooks() {
    if (trackRepo && typeof trackRepo.setMutationHook === 'function') {
      trackRepo.setMutationHook((evt) => {
        handleRepositoryCommitted(evt);
      });
    }
    if (folderRepo && typeof folderRepo.setMutationHook === 'function') {
      folderRepo.setMutationHook((evt) => {
        handleRepositoryCommitted(evt || { kind: 'folders' });
      });
    }
  }

  function destroy() {
    isDestroyed = true;
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    if (playStatPushTimer) {
      clearTimeout(playStatPushTimer);
      playStatPushTimer = null;
    }
    if (settlementAuditTimer) {
      clearTimeout(settlementAuditTimer);
      settlementAuditTimer = null;
    }
    if (antiEntropyTimer) {
      clearInterval(antiEntropyTimer);
      antiEntropyTimer = null;
    }
    inFlightRescueKeys.clear();
    if (trackRepo && typeof trackRepo.setMutationHook === 'function') {
      trackRepo.setMutationHook(null);
    }
    if (folderRepo && typeof folderRepo.setMutationHook === 'function') {
      folderRepo.setMutationHook(null);
    }
  }

  bindRepositoryHooks();
  purgeResidualTokensFromExtensionSettings();

  return {
    purgeResidualTokensFromExtensionSettings,
    reconcileOnBoot,
    pullFromServerIfNewer,
    rescueSingleTrackBlobToDisk,
    rescueAndPushPendingLocalBlobs,
    compactPendingMutationsNow,
    flushPushNow,
    schedulePush,
    destroy
  };
}
