/**
 * @module src/storage/idb-adapter
 * @layer Storage (Layer 2B)
 * @responsibility IndexedDB `ST_BGM_Studio_LocalDB_v1` 底层跨表原子事务适配器、带严格锁排队与写时复制隔离的内存回退后端、
 *   以及跨表事务内共享的混合 Lamport 逻辑时钟、字段/分类五级全序状态戳、单调来源追踪与无损墓碑压缩纯函数库
 * @dependencies ../core/constants.js, ../core/utils.js
 * @publicExports createIdbAdapter, makeMemoryIdbBackend, TRACK_SYNC_FIELD_GROUPS, MAX_VALID_LOGICAL_TS, ...
 */

import {
  DB_NAME,
  DB_VERSION,
  BUILTIN_FOLDERS,
  GLOBAL_CHAR_FAV_FOLDER_ID
} from '../core/constants.js?v=8.0.11';
import {
  isUnsafeObjKey,
  safeCssColor,
  sanitizeScopeKey,
  sanitizeBuiltinOverridesMap,
  sanitizeCustomFolderForExport
} from '../core/utils.js?v=8.0.11';

const scheduleMicrotask =
  typeof queueMicrotask === 'function'
    ? queueMicrotask
    : (fn) => Promise.resolve().then(fn);

export const MAX_VALID_LOGICAL_TS = 9000000000000000; // < Number.MAX_SAFE_INTEGER，预留充足 +1 推进空间
export const PENDING_COMPACTION_THRESHOLD = 2000;

export const TRACK_SYNC_FIELD_GROUPS = Object.freeze([
  'title',
  'mood',
  'keywords',
  'sceneRule',
  'gainPct',
  'startSec',
  'isDefault',
  'order',
  'cover',
  'scope',
  'source',
  'fav'
]);

const VALID_ORIGIN_KINDS = new Set([
  'LOCAL_USER_CREATED',
  'SERVER_SNAPSHOT',
  'PACK_OR_CARD_IMPORT',
  'RESTORED_ENTITY',
  'LEGACY_OR_UNKNOWN'
]);

const VALID_REMOTE_PRESENCE = new Set([
  'NEVER_ENTERED_SYNC',
  'SYNC_PREFLIGHT_OR_ATTEMPTED',
  'CONFIRMED_ON_SERVER',
  'UNKNOWN'
]);

export function cloneIdbValue(val) {
  if (val === null || typeof val !== 'object') return val;
  if (typeof Blob !== 'undefined' && val instanceof Blob) return val;
  if (val instanceof ArrayBuffer || ArrayBuffer.isView(val)) return val;
  if (val instanceof Date) return new Date(val.getTime());
  if (Array.isArray(val)) {
    const arr = new Array(val.length);
    for (let i = 0; i < val.length; i++) arr[i] = cloneIdbValue(val[i]);
    return arr;
  }
  const out = {};
  const keys = Object.keys(val);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!isUnsafeObjKey(k)) {
      out[k] = cloneIdbValue(val[k]);
    }
  }
  return out;
}

export function generateSyncClientId() {
  let randPart = '';
  try {
    if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
      const buf = new Uint32Array(3);
      globalThis.crypto.getRandomValues(buf);
      randPart = Array.from(buf, (n) => n.toString(36)).join('');
    }
  } catch (_) {}
  if (!randPart) {
    randPart = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
  }
  return `cid_${Date.now().toString(36)}_${randPart.slice(0, 16)}`;
}

export function sanitizeLogicalTs(val, fallback = 0) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const floored = Math.floor(n);
  return floored > MAX_VALID_LOGICAL_TS ? MAX_VALID_LOGICAL_TS : floored;
}

export function codeUnitCompare(aRaw, bRaw) {
  const a = String(aRaw || '');
  const b = String(bRaw || '');
  if (a === b) return 0;
  return a > b ? 1 : -1;
}

export function compareLogicalStamp(a, b) {
  if (!a && !b) return 0;
  if (a && !b) return 1;
  if (!a && b) return -1;
  const tsA = sanitizeLogicalTs(a.ts, 0);
  const tsB = sanitizeLogicalTs(b.ts, 0);
  if (tsA !== tsB) return tsA > tsB ? 1 : -1;
  const cidA = String(a.cid !== undefined ? a.cid : a.clientId || '');
  const cidB = String(b.cid !== undefined ? b.cid : b.clientId || '');
  const cidCmp = codeUnitCompare(cidA, cidB);
  if (cidCmp !== 0) return cidCmp;
  const seqA = Math.max(0, Math.floor(Number(a.opSeq) || 0));
  const seqB = Math.max(0, Math.floor(Number(b.opSeq) || 0));
  if (seqA !== seqB) return seqA > seqB ? 1 : -1;
  return 0;
}

export function normalizeProvenance(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      originKind: 'LEGACY_OR_UNKNOWN',
      remotePresence: 'UNKNOWN',
      createdByClientId: '',
      everEnteredSync: true
    };
  }
  const originKind = VALID_ORIGIN_KINDS.has(raw.originKind) ? raw.originKind : 'LEGACY_OR_UNKNOWN';
  const remotePresence = VALID_REMOTE_PRESENCE.has(raw.remotePresence) ? raw.remotePresence : 'UNKNOWN';
  const isPureLocalCandidate =
    originKind === 'LOCAL_USER_CREATED' &&
    remotePresence === 'NEVER_ENTERED_SYNC' &&
    raw.everEnteredSync === false &&
    typeof raw.createdByClientId === 'string' &&
    raw.createdByClientId.length > 0;

  return {
    originKind,
    remotePresence: isPureLocalCandidate ? 'NEVER_ENTERED_SYNC' : (remotePresence === 'NEVER_ENTERED_SYNC' ? 'UNKNOWN' : remotePresence),
    createdByClientId: originKind === 'LOCAL_USER_CREATED' ? String(raw.createdByClientId || '') : '',
    everEnteredSync: isPureLocalCandidate ? false : true
  };
}

export function computeMonotonicProvenance({
  id,
  isFolder = false,
  prevEntityProv = undefined,
  prevPendingProv = undefined,
  hadTombstone = false,
  existedBefore = false,
  creationSource = '',
  fromServerSync = false,
  currentClientId = ''
}) {
  const isReservedFolder =
    isFolder &&
    (id === GLOBAL_CHAR_FAV_FOLDER_ID || BUILTIN_FOLDERS.some((bf) => bf.id === id));

  const normPrevEntity = prevEntityProv !== undefined ? normalizeProvenance(prevEntityProv) : null;
  const normPrevPending = prevPendingProv !== undefined ? normalizeProvenance(prevPendingProv) : null;

  const wasConfirmed =
    fromServerSync ||
    (normPrevEntity && normPrevEntity.remotePresence === 'CONFIRMED_ON_SERVER') ||
    (normPrevPending && normPrevPending.remotePresence === 'CONFIRMED_ON_SERVER');

  if (hadTombstone) {
    return {
      originKind: 'RESTORED_ENTITY',
      remotePresence: wasConfirmed ? 'CONFIRMED_ON_SERVER' : 'UNKNOWN',
      createdByClientId: '',
      everEnteredSync: true
    };
  }

  if (isReservedFolder) {
    return {
      originKind: 'PACK_OR_CARD_IMPORT',
      remotePresence: wasConfirmed ? 'CONFIRMED_ON_SERVER' : 'UNKNOWN',
      createdByClientId: '',
      everEnteredSync: true
    };
  }

  if (fromServerSync) {
    const prevKind = normPrevEntity ? normPrevEntity.originKind : normPrevPending ? normPrevPending.originKind : '';
    const keepKind =
      prevKind && prevKind !== 'LOCAL_USER_CREATED' ? prevKind : 'SERVER_SNAPSHOT';
    return {
      originKind: keepKind,
      remotePresence: 'CONFIRMED_ON_SERVER',
      createdByClientId: '',
      everEnteredSync: true
    };
  }

  if (existedBefore || normPrevEntity || normPrevPending) {
    const base = normPrevEntity || normPrevPending || normalizeProvenance(null);
    const other = normPrevPending || normPrevEntity || base;
    const everSync = Boolean(base.everEnteredSync || other.everEnteredSync);
    let originKind = base.originKind;
    if (originKind === 'LOCAL_USER_CREATED' && other.originKind !== 'LOCAL_USER_CREATED') {
      originKind = other.originKind;
    }
    if (creationSource === 'PACK_OR_CARD_IMPORT' && originKind === 'LOCAL_USER_CREATED') {
      originKind = 'PACK_OR_CARD_IMPORT';
    }
    let remotePresence = base.remotePresence;
    if (wasConfirmed) {
      remotePresence = 'CONFIRMED_ON_SERVER';
    } else if (
      remotePresence === 'NEVER_ENTERED_SYNC' &&
      (everSync || other.remotePresence !== 'NEVER_ENTERED_SYNC' || originKind !== 'LOCAL_USER_CREATED')
    ) {
      remotePresence = other.remotePresence !== 'NEVER_ENTERED_SYNC' ? other.remotePresence : 'UNKNOWN';
    }
    const stillPureLocal =
      !everSync &&
      originKind === 'LOCAL_USER_CREATED' &&
      remotePresence === 'NEVER_ENTERED_SYNC' &&
      Boolean(base.createdByClientId);
    return {
      originKind,
      remotePresence: stillPureLocal ? 'NEVER_ENTERED_SYNC' : remotePresence,
      createdByClientId: originKind === 'LOCAL_USER_CREATED' ? String(base.createdByClientId || '') : '',
      everEnteredSync: !stillPureLocal
    };
  }

  if (creationSource === 'LOCAL_USER_CREATED' && currentClientId) {
    return {
      originKind: 'LOCAL_USER_CREATED',
      remotePresence: 'NEVER_ENTERED_SYNC',
      createdByClientId: String(currentClientId),
      everEnteredSync: false
    };
  }

  if (creationSource === 'PACK_OR_CARD_IMPORT') {
    return {
      originKind: 'PACK_OR_CARD_IMPORT',
      remotePresence: 'UNKNOWN',
      createdByClientId: '',
      everEnteredSync: true
    };
  }

  return {
    originKind: 'LEGACY_OR_UNKNOWN',
    remotePresence: 'UNKNOWN',
    createdByClientId: '',
    everEnteredSync: true
  };
}

export function ensureTombstonesStructure(raw) {
  const tracks = {};
  const folders = {};
  if (raw && typeof raw === 'object') {
    const srcT = raw.tracks && typeof raw.tracks === 'object' ? raw.tracks : (!raw.folders ? raw : {});
    const srcF = raw.folders && typeof raw.folders === 'object' ? raw.folders : {};
    Object.keys(srcT).forEach((k) => {
      if (k && !isUnsafeObjKey(k)) {
        const ts = sanitizeLogicalTs(typeof srcT[k] === 'object' ? srcT[k]?.ts : srcT[k], 0);
        if (ts > 0) tracks[k] = ts;
      }
    });
    Object.keys(srcF).forEach((k) => {
      if (k && !isUnsafeObjKey(k)) {
        const ts = sanitizeLogicalTs(typeof srcF[k] === 'object' ? srcF[k]?.ts : srcF[k], 0);
        if (ts > 0) folders[k] = ts;
      }
    });
  }
  return { tracks, folders };
}

export function ensureSyncMetaStructure(rawMeta) {
  const base = rawMeta && typeof rawMeta === 'object' ? cloneIdbValue(rawMeta) : {};
  if (!base.clockState || typeof base.clockState !== 'object') {
    base.clockState = {};
  }
  if (!base.clockState.clientId || typeof base.clockState.clientId !== 'string') {
    base.clockState.clientId = generateSyncClientId();
  }
  base.clockState.lastTs = sanitizeLogicalTs(base.clockState.lastTs, 0);
  base.clockState.maxObservedRemoteTs = sanitizeLogicalTs(base.clockState.maxObservedRemoteTs, 0);
  base.clockState.opSeq = Math.max(0, Math.floor(Number(base.clockState.opSeq) || 0));

  base.lastSyncedRev = Math.max(0, Math.floor(Number(base.lastSyncedRev) || 0));
  base.lastSyncedAt = sanitizeLogicalTs(base.lastSyncedAt, 0);
  base.foldersUpdatedAt = sanitizeLogicalTs(base.foldersUpdatedAt, 0);
  base.lastObservedServerWriteToken = String(base.lastObservedServerWriteToken || '');
  base.lastConfirmedWriteToken = String(base.lastConfirmedWriteToken || '');
  base.unconfirmedUploads = Array.isArray(base.unconfirmedUploads) ? base.unconfirmedUploads.slice(-32) : [];

  if (!base.lastSyncedClientPlaySums || typeof base.lastSyncedClientPlaySums !== 'object') {
    base.lastSyncedClientPlaySums = {};
  }
  if (!base.everObservedServerTrackIds || typeof base.everObservedServerTrackIds !== 'object') {
    base.everObservedServerTrackIds = {};
  }
  if (!base.everObservedServerFolderIds || typeof base.everObservedServerFolderIds !== 'object') {
    base.everObservedServerFolderIds = {};
  }

  if (!base.folderItemStamps || typeof base.folderItemStamps !== 'object') {
    base.folderItemStamps = {};
  }
  ['custom', 'overrides', 'deletedBuiltins', 'charBound'].forEach((kind) => {
    if (!base.folderItemStamps[kind] || typeof base.folderItemStamps[kind] !== 'object') {
      base.folderItemStamps[kind] = {};
    }
  });

  if (!base.pendingMutations || typeof base.pendingMutations !== 'object' || Array.isArray(base.pendingMutations)) {
    base.pendingMutations = { tracks: {}, folders: { custom: {}, overrides: {}, deletedBuiltins: {}, charBound: {} } };
  }
  if (!base.pendingMutations.tracks || typeof base.pendingMutations.tracks !== 'object') {
    base.pendingMutations.tracks = {};
  }
  if (!base.pendingMutations.folders || typeof base.pendingMutations.folders !== 'object') {
    base.pendingMutations.folders = {};
  }
  ['custom', 'overrides', 'deletedBuiltins', 'charBound'].forEach((kind) => {
    if (!base.pendingMutations.folders[kind] || typeof base.pendingMutations.folders[kind] !== 'object') {
      base.pendingMutations.folders[kind] = {};
    }
  });

  return base;
}

export function advanceHybridLamportClock(syncMeta, entityKnownMaxTs = 0, tombstoneKnownTs = 0) {
  const cs = syncMeta.clockState;
  const wallNow = sanitizeLogicalTs(Date.now(), 1);
  const floorTs = Math.max(
    wallNow,
    sanitizeLogicalTs(cs.lastTs, 0),
    sanitizeLogicalTs(cs.maxObservedRemoteTs, 0),
    sanitizeLogicalTs(entityKnownMaxTs, 0),
    sanitizeLogicalTs(tombstoneKnownTs, 0)
  );
  const nextTs = Math.min(MAX_VALID_LOGICAL_TS, floorTs + 1);
  const nextSeq = Math.max(0, Math.floor(Number(cs.opSeq) || 0)) + 1;
  cs.lastTs = nextTs;
  cs.opSeq = nextSeq;
  return {
    ts: nextTs,
    cid: cs.clientId,
    opSeq: nextSeq
  };
}

export function extractTrackFieldGroupValue(rec, fg) {
  if (!rec || typeof rec !== 'object') return null;
  switch (fg) {
    case 'title':
      return String(rec.title || '');
    case 'mood':
      return String(rec.mood || 'default');
    case 'keywords':
      return String(rec.keywords || '');
    case 'sceneRule':
      return String(rec.sceneRule || '');
    case 'gainPct':
      return Number.isFinite(Number(rec.gainPct)) ? Number(rec.gainPct) : 100;
    case 'startSec':
      return Number.isFinite(Number(rec.startSec)) ? Math.max(0, Number(rec.startSec)) : 0;
    case 'isDefault':
      return Boolean(rec.isDefault);
    case 'order':
      return Number.isFinite(Number(rec.order)) ? Number(rec.order) : 0;
    case 'cover':
      return rec.cover !== undefined && rec.cover !== null ? String(rec.cover).slice(0, 2048) : '';
    case 'scope':
      return {
        charKey: sanitizeScopeKey(rec.charKey, '__GLOBAL__'),
        charName: String(rec.charName || '').slice(0, 120)
      };
    case 'source': {
      const isUrl = rec.originType === 'url' || rec.sourceType === 'url';
      return {
        originType: isUrl ? 'url' : String(rec.originType || 'local'),
        sourceType: isUrl ? 'url' : String(rec.sourceType || 'local_file'),
        url: String(rec.url || ''),
        originalUrl: String(rec.originalUrl || ''),
        serverFileName: isUrl ? '' : String(rec.serverFileName || ''),
        serverPath: isUrl ? '' : String(rec.serverPath || ''),
        localFileName: String(rec.localFileName || ''),
        localRelPath: String(rec.localRelPath || ''),
        sharedLocalRefId: String(rec.sharedLocalRefId || ''),
        sharedBlobId: String(rec.sharedBlobId || ''),
        mime: String(rec.mime || 'audio/mpeg'),
        size: isUrl ? 0 : Math.max(0, Number(rec.size) || 0)
      };
    }
    case 'fav':
      return {
        favOriginTrackId: String(rec.favOriginTrackId || rec.collectedFromTrackId || ''),
        favFromCharKey: rec.favFromCharKey ? sanitizeScopeKey(rec.favFromCharKey, '') : '',
        favFromCharName: String(rec.favFromCharName || ''),
        collectedAt: Math.max(0, Number(rec.collectedAt) || 0),
        fromEmbeddedCard: Boolean(rec.fromEmbeddedCard),
        embeddedPackId: String(rec.embeddedPackId || '')
      };
    default:
      return null;
  }
}

export function applyTrackFieldGroupValue(target, fg, val) {
  if (!target || typeof target !== 'object') return;
  switch (fg) {
    case 'title':
      target.title = String(val || '未命名曲目');
      break;
    case 'mood':
      target.mood = String(val || 'default');
      break;
    case 'keywords':
      target.keywords = String(val || '');
      break;
    case 'sceneRule':
      target.sceneRule = String(val || '');
      break;
    case 'gainPct':
      target.gainPct = Number.isFinite(Number(val)) ? Number(val) : 100;
      break;
    case 'startSec':
      target.startSec = Number.isFinite(Number(val)) ? Math.max(0, Number(val)) : 0;
      break;
    case 'isDefault':
      target.isDefault = Boolean(val);
      break;
    case 'order':
      target.order = Number.isFinite(Number(val)) ? Number(val) : 0;
      break;
    case 'cover':
      if (val && String(val).length > 0) target.cover = String(val).slice(0, 2048);
      else delete target.cover;
      break;
    case 'scope':
      if (val && typeof val === 'object') {
        target.charKey = sanitizeScopeKey(val.charKey, '__GLOBAL__');
        target.charName = String(val.charName || '');
      }
      break;
    case 'source':
      if (val && typeof val === 'object') {
        target.originType = String(val.originType || 'local');
        target.sourceType = String(val.sourceType || 'local_file');
        target.url = String(val.url || '');
        target.originalUrl = String(val.originalUrl || '');
        target.serverFileName = String(val.serverFileName || '');
        target.serverPath = String(val.serverPath || '');
        target.localFileName = String(val.localFileName || '');
        target.localRelPath = String(val.localRelPath || '');
        if (val.sharedLocalRefId) target.sharedLocalRefId = String(val.sharedLocalRefId);
        else delete target.sharedLocalRefId;
        if (val.sharedBlobId) target.sharedBlobId = String(val.sharedBlobId);
        else delete target.sharedBlobId;
        target.mime = String(val.mime || 'audio/mpeg');
        if (target.originType !== 'url' && target.sourceType !== 'url') {
          target.size = Math.max(0, Number(val.size) || 0);
        }
      }
      break;
    case 'fav':
      if (val && typeof val === 'object') {
        if (val.favOriginTrackId) {
          target.favOriginTrackId = String(val.favOriginTrackId);
        } else {
          delete target.favOriginTrackId;
          delete target.collectedFromTrackId;
        }
        if (val.favFromCharKey) target.favFromCharKey = String(val.favFromCharKey);
        else delete target.favFromCharKey;
        if (val.favFromCharName) target.favFromCharName = String(val.favFromCharName);
        else delete target.favFromCharName;
        if (Number(val.collectedAt) > 0) target.collectedAt = Number(val.collectedAt);
        else delete target.collectedAt;
        target.fromEmbeddedCard = Boolean(val.fromEmbeddedCard);
        if (val.embeddedPackId) target.embeddedPackId = String(val.embeddedPackId);
        else delete target.embeddedPackId;
      }
      break;
    default:
      break;
  }
}

export function canonicalSyncValueKey(val) {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(canonicalSyncValueKey).join(',') + ']';
  const keys = Object.keys(val).sort();
  const parts = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    parts.push(JSON.stringify(k) + ':' + canonicalSyncValueKey(val[k]));
  }
  return '{' + parts.join(',') + '}';
}

export function deepEqualSyncVal(a, b) {
  return canonicalSyncValueKey(a) === canonicalSyncValueKey(b);
}

function normalizeKeywordsTokensKey(rawKw) {
  const tokens = String(rawKw || '')
    .split(/[,，、;；\r\n]+/)
    .map((w) => w.trim().toLowerCase())
    .filter(Boolean);
  return Array.from(new Set(tokens)).sort().join(', ');
}

export function normalizeFolderStampEntry(kind, rawEntry) {
  if (!rawEntry || typeof rawEntry !== 'object') return null;
  const ts = sanitizeLogicalTs(rawEntry.ts, 1);
  const clientId = String(rawEntry.clientId !== undefined ? rawEntry.clientId : rawEntry.cid || '');
  const opSeq = Math.max(0, Math.floor(Number(rawEntry.opSeq) || 0));
  const active = Boolean(rawEntry.active);

  let value = null;
  if (kind === 'custom' && active && rawEntry.value && typeof rawEntry.value === 'object') {
    value = sanitizeCustomFolderForExport(rawEntry.value);
  } else if (kind === 'overrides' && active && rawEntry.value && typeof rawEntry.value === 'object') {
    const v = rawEntry.value;
    const clean = {};
    if (typeof v.label === 'string' && v.label.trim()) clean.label = v.label.trim().slice(0, 48);
    if (typeof v.color === 'string') clean.color = safeCssColor(v.color, '#60a5fa');
    if (typeof v.keywords === 'string') clean.keywords = v.keywords.trim().slice(0, 800);
    value = clean;
  }

  const out = { ts, clientId, opSeq, active, value };
  if (kind === 'custom') {
    const cTs = sanitizeLogicalTs(rawEntry.createdTs, 0);
    if (cTs > 0) out.createdTs = cTs;
  }
  return out;
}

function folderRemovalPriorityRank(kind, active) {
  // 同 (ts, clientId, opSeq) 平局时，统一以「显式删除 / 清除覆写 / 角色解绑」优先，杜绝僵尸分类、旧覆写或旧绑定复活
  if (kind === 'deletedBuiltins') {
    return active ? 1 : 0; // active=true 表示该内置分类已被软删除隐藏
  }
  return active ? 0 : 1; // custom / overrides / charBound 中 active=false 表示已删除 / 已清除覆写 / 已解绑
}

function canonicalFolderValueTieKey(kind, active, value) {
  if (!value || typeof value !== 'object') return '';
  if (kind === 'custom' && active) {
    return JSON.stringify([
      String(value.id || ''),
      String(value.scopeKey || '__GLOBAL__'),
      String(value.label || ''),
      String(value.color || '').toLowerCase(),
      normalizeKeywordsTokensKey(value.keywords || ''),
      String(value.keywords || '')
    ]);
  }
  if (kind === 'overrides' && active) {
    return JSON.stringify([
      String(value.label || ''),
      String(value.color || '').toLowerCase(),
      normalizeKeywordsTokensKey(value.keywords || ''),
      String(value.keywords || '')
    ]);
  }
  return '';
}

export function compareFolderItemStamps(kind, rawA, rawB) {
  const a = normalizeFolderStampEntry(kind, rawA);
  const b = normalizeFolderStampEntry(kind, rawB);
  if (!a && !b) return 0;
  if (a && !b) return 1;
  if (!a && b) return -1;

  if (a.ts !== b.ts) return a.ts > b.ts ? 1 : -1;
  const cidCmp = codeUnitCompare(a.clientId, b.clientId);
  if (cidCmp !== 0) return cidCmp;
  if (a.opSeq !== b.opSeq) return a.opSeq > b.opSeq ? 1 : -1;

  const rankA = folderRemovalPriorityRank(kind, a.active);
  const rankB = folderRemovalPriorityRank(kind, b.active);
  if (rankA !== rankB) return rankA > rankB ? 1 : -1;

  const valKeyA = canonicalFolderValueTieKey(kind, a.active, a.value);
  const valKeyB = canonicalFolderValueTieKey(kind, b.active, b.value);
  return codeUnitCompare(valKeyA, valKeyB);
}

export function pickWinningFolderStamp(kind, rawA, rawB) {
  const a = normalizeFolderStampEntry(kind, rawA);
  const b = normalizeFolderStampEntry(kind, rawB);
  if (!a) return b;
  if (!b) return a;
  const cmp = compareFolderItemStamps(kind, a, b);
  const winner = cmp >= 0 ? a : b;
  if (kind === 'custom') {
    const cTsA = sanitizeLogicalTs(a.createdTs, 0);
    const cTsB = sanitizeLogicalTs(b.createdTs, 0);
    const bestCreatedTs = cTsA > 0 && cTsB > 0 ? Math.min(cTsA, cTsB) : (cTsA || cTsB || winner.ts);
    if (bestCreatedTs > 0) winner.createdTs = bestCreatedTs;
  }
  return winner;
}

export function countTotalPendingMutationKeys(syncMeta) {
  if (!syncMeta || !syncMeta.pendingMutations) return 0;
  const pm = syncMeta.pendingMutations;
  let total = Object.keys(pm.tracks || {}).length;
  const f = pm.folders || {};
  total += Object.keys(f.custom || {}).length;
  total += Object.keys(f.overrides || {}).length;
  total += Object.keys(f.deletedBuiltins || {}).length;
  total += Object.keys(f.charBound || {}).length;
  return total;
}

export function canReclaimPureLocalTransientTrackDelete(tid, pendingEntry, liveTrackExists, syncMeta) {
  if (!tid || liveTrackExists) return false;
  if (!pendingEntry || !pendingEntry.lifecycle || pendingEntry.lifecycle.op !== 'delete') return false;
  if (pendingEntry.fields && Object.keys(pendingEntry.fields).length > 0) return false;
  if (pendingEntry.playStat !== null && pendingEntry.playStat !== undefined) return false;
  const prov = pendingEntry.provenance;
  if (!prov || typeof prov !== 'object') return false;
  if (prov.originKind !== 'LOCAL_USER_CREATED') return false;
  if (prov.remotePresence !== 'NEVER_ENTERED_SYNC') return false;
  if (prov.everEnteredSync !== false) return false;
  if (pendingEntry.lifecycle.uploadedToken) return false;
  const curCid = syncMeta && syncMeta.clockState && syncMeta.clockState.clientId;
  if (!curCid || !prov.createdByClientId || prov.createdByClientId !== curCid) return false;
  if (syncMeta && syncMeta.everObservedServerTrackIds && syncMeta.everObservedServerTrackIds[tid]) return false;
  return true;
}

export function canReclaimPureLocalTransientFolderDelete(
  fid,
  pendingEntry,
  liveCustomIdsSet,
  charBoundMap,
  folderItemStamps,
  syncMeta
) {
  if (!fid || fid === GLOBAL_CHAR_FAV_FOLDER_ID) return false;
  if (BUILTIN_FOLDERS.some((bf) => bf.id === fid)) return false;
  if (liveCustomIdsSet && liveCustomIdsSet.has(fid)) return false;
  if (charBoundMap && typeof charBoundMap === 'object') {
    const sks = Object.keys(charBoundMap);
    for (let i = 0; i < sks.length; i++) {
      const arr = charBoundMap[sks[i]];
      if (Array.isArray(arr) && arr.includes(fid)) return false;
    }
  }
  if (!pendingEntry || pendingEntry.active !== false || pendingEntry.value !== null) return false;
  const curStamp = folderItemStamps && folderItemStamps.custom ? folderItemStamps.custom[fid] : null;
  if (curStamp && curStamp.active !== false) return false;
  const prov = pendingEntry.provenance;
  if (!prov || typeof prov !== 'object') return false;
  if (prov.originKind !== 'LOCAL_USER_CREATED') return false;
  if (prov.remotePresence !== 'NEVER_ENTERED_SYNC') return false;
  if (prov.everEnteredSync !== false) return false;
  if (pendingEntry.uploadedToken) return false;
  const curCid = syncMeta && syncMeta.clockState && syncMeta.clockState.clientId;
  if (!curCid || !prov.createdByClientId || prov.createdByClientId !== curCid) return false;
  if (syncMeta && syncMeta.everObservedServerFolderIds && syncMeta.everObservedServerFolderIds[fid]) return false;
  return true;
}

export function compactPendingMutationsLosslessInTx(
  syncMeta,
  tombs,
  liveTrackIdsSet,
  liveCustomIdsSet,
  charBoundMap,
  force = false
) {
  if (!syncMeta || !syncMeta.pendingMutations) return { reclaimedTracks: 0, reclaimedFolders: 0 };
  if (!force && countTotalPendingMutationKeys(syncMeta) <= PENDING_COMPACTION_THRESHOLD) {
    return { reclaimedTracks: 0, reclaimedFolders: 0 };
  }

  let reclaimedTracks = 0;
  let reclaimedFolders = 0;
  const pmTracks = syncMeta.pendingMutations.tracks || {};
  Object.keys(pmTracks).forEach((tid) => {
    const entry = pmTracks[tid];
    const isAlive = Boolean(liveTrackIdsSet && liveTrackIdsSet.has(tid));
    if (canReclaimPureLocalTransientTrackDelete(tid, entry, isAlive, syncMeta)) {
      delete pmTracks[tid];
      if (tombs && tombs.tracks) delete tombs.tracks[tid];
      reclaimedTracks++;
    }
  });

  const pmCustomFolders = (syncMeta.pendingMutations.folders && syncMeta.pendingMutations.folders.custom) || {};
  Object.keys(pmCustomFolders).forEach((fid) => {
    const entry = pmCustomFolders[fid];
    if (
      canReclaimPureLocalTransientFolderDelete(
        fid,
        entry,
        liveCustomIdsSet,
        charBoundMap,
        syncMeta.folderItemStamps,
        syncMeta
      )
    ) {
      delete pmCustomFolders[fid];
      if (tombs && tombs.folders) delete tombs.folders[fid];
      if (syncMeta.folderItemStamps && syncMeta.folderItemStamps.custom) {
        delete syncMeta.folderItemStamps.custom[fid];
      }
      reclaimedFolders++;
    }
  });

  return { reclaimedTracks, reclaimedFolders };
}

export function makeMemoryIdbBackend(seedStores = null) {
  const stores = {
    tracks: new Map(),
    blobs: new Map(),
    settings: new Map()
  };

  if (seedStores && typeof seedStores === 'object') {
    if (Array.isArray(seedStores.tracks)) {
      seedStores.tracks.forEach((t) => {
        if (t && t.id) stores.tracks.set(t.id, cloneIdbValue(t));
      });
    }
    if (Array.isArray(seedStores.blobs)) {
      seedStores.blobs.forEach((b) => {
        if (b && b.id) stores.blobs.set(b.id, cloneIdbValue(b));
      });
    }
    if (Array.isArray(seedStores.settings)) {
      seedStores.settings.forEach((s) => {
        if (s && s.key) stores.settings.set(s.key, cloneIdbValue(s));
      });
    }
  }

  // 按 ObjectStore 的读写锁状态：{ writer: tx | null, readers: Set<tx> }
  const lockTable = {
    tracks: { writer: null, readers: new Set() },
    blobs: { writer: null, readers: new Set() },
    settings: { writer: null, readers: new Set() }
  };

  const waitQueue = [];
  let pumpScheduled = false;
  let nextTxId = 1;

  function ensureLockSlot(name) {
    if (!lockTable[name]) {
      lockTable[name] = { writer: null, readers: new Set() };
    }
    return lockTable[name];
  }

  function schedulePump() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    scheduleMicrotask(() => {
      pumpScheduled = false;
      pumpTransactions();
    });
  }

  function canAcquireLocks(tx, blockedWriteStores) {
    for (let i = 0; i < tx.scope.length; i++) {
      const sName = tx.scope[i];
      const slot = ensureLockSlot(sName);
      if (tx.mode === 'readwrite') {
        if (slot.writer !== null || slot.readers.size > 0 || blockedWriteStores.has(sName)) {
          return false;
        }
      } else {
        // readonly：若已有 writer 或排在更前面的待执行 readwrite 事务请求了该表，则严格排队等待（FIFO 防插队）
        if (slot.writer !== null || blockedWriteStores.has(sName)) {
          return false;
        }
      }
    }
    return true;
  }

  function acquireLocks(tx) {
    for (let i = 0; i < tx.scope.length; i++) {
      const slot = ensureLockSlot(tx.scope[i]);
      if (tx.mode === 'readwrite') slot.writer = tx;
      else slot.readers.add(tx);
    }
  }

  function releaseLocks(tx) {
    for (let i = 0; i < tx.scope.length; i++) {
      const slot = ensureLockSlot(tx.scope[i]);
      if (slot.writer === tx) slot.writer = null;
      slot.readers.delete(tx);
    }
  }

  function executeSingleTransaction(tx) {
    if (tx.aborted) {
      tx.state = 'finished';
      if (typeof tx.onabort === 'function') {
        try { tx.onabort({ target: tx }); } catch (_) {}
      } else if (typeof tx.onerror === 'function') {
        try { tx.onerror(tx.error); } catch (_) {}
      }
      return;
    }

    acquireLocks(tx);
    tx.state = 'active';

    // 锁获取时刻建立事务私有写时复制缓冲（Staged Write Overlay）：未提交前绝不污染底层已提交 stores
    const overlays = new Map();
    for (let i = 0; i < tx.scope.length; i++) {
      const sName = tx.scope[i];
      if (!stores[sName]) stores[sName] = new Map();
      overlays.set(sName, {
        puts: new Map(),
        deletes: new Set()
      });
    }
    tx._overlays = overlays;

    let failedErr = null;
    try {
      while (tx.pendingOps.length > 0 && !tx.aborted) {
        const op = tx.pendingOps.shift();
        op();
      }
    } catch (err) {
      failedErr = err;
      tx.error = tx.error || err;
      tx.aborted = true;
    }

    if (tx.aborted || failedErr) {
      // 回滚：直接丢弃本事务私有 overlays，底层已提交 stores 毫发无损，绝不覆盖任何其他已提交事务
      tx._overlays = null;
      tx.state = 'finished';
      releaseLocks(tx);
      const finalErr = tx.error || failedErr || new Error('AbortError');
      tx.error = finalErr;
      if (typeof tx.onerror === 'function') {
        try { tx.onerror(finalErr); } catch (_) {}
      }
      if (typeof tx.onabort === 'function') {
        try { tx.onabort({ target: tx, error: finalErr }); } catch (_) {}
      }
      return;
    }

    // 原子提交阶段：将私有 overlays 一次性应用至底层 stores
    if (tx.mode === 'readwrite') {
      for (let i = 0; i < tx.scope.length; i++) {
        const sName = tx.scope[i];
        const baseMap = stores[sName];
        const ov = overlays.get(sName);
        if (ov) {
          ov.deletes.forEach((delKey) => {
            baseMap.delete(delKey);
          });
          ov.puts.forEach((putVal, putKey) => {
            baseMap.set(putKey, cloneIdbValue(putVal));
          });
        }
      }
    }

    tx._overlays = null;
    tx.state = 'finished';
    releaseLocks(tx);
    if (typeof tx.oncomplete === 'function') {
      try { tx.oncomplete({ target: tx }); } catch (_) {}
    }
  }

  function pumpTransactions() {
    let progressed = true;
    while (progressed && waitQueue.length > 0) {
      progressed = false;
      const blockedWriteStores = new Set();
      for (let i = 0; i < waitQueue.length; i++) {
        const cand = waitQueue[i];
        if (canAcquireLocks(cand, blockedWriteStores)) {
          waitQueue.splice(i, 1);
          executeSingleTransaction(cand);
          progressed = true;
          break;
        }
        // 记录更早排队事务的涉及表，确保严格创建序 FIFO，防止后到的事务越过先到的排他写事务
        for (let s = 0; s < cand.scope.length; s++) {
          if (cand.mode === 'readwrite') {
            blockedWriteStores.add(cand.scope[s]);
          }
        }
      }
    }
  }

  return {
    close() {},
    _debugInspectRawStore(name) {
      return stores[name] ? Array.from(stores[name].values()).map(cloneIdbValue) : [];
    },
    transaction(storeNames, mode = 'readonly') {
      const names = Array.from(new Set(Array.isArray(storeNames) ? storeNames : [storeNames]));
      const normMode = mode === 'readwrite' ? 'readwrite' : 'readonly';

      const tx = {
        _id: nextTxId++,
        scope: names,
        mode: normMode,
        state: 'queued', // 'queued' | 'active' | 'finished'
        aborted: false,
        error: null,
        pendingOps: [],
        _overlays: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        abort() {
          if (tx.state === 'finished') {
            const inactiveErr = new Error('TransactionInactiveError: transaction already finished');
            inactiveErr.name = 'InvalidStateError';
            throw inactiveErr;
          }
          tx.aborted = true;
          if (!tx.error) {
            const abortErr = new Error('AbortError: transaction was aborted');
            abortErr.name = 'AbortError';
            tx.error = abortErr;
          }
        },
        objectStore(name) {
          if (!names.includes(name)) {
            const nfErr = new Error(`NotFoundError: Store "${name}" not included in transaction`);
            nfErr.name = 'NotFoundError';
            throw nfErr;
          }
          const keyField = name === 'settings' ? 'key' : 'id';

          const assertTxActive = (isWriteOp) => {
            if (tx.state === 'finished' || tx.aborted) {
              const err = new Error('TransactionInactiveError: transaction is not active');
              err.name = 'TransactionInactiveError';
              throw err;
            }
            if (isWriteOp && normMode !== 'readwrite') {
              const roErr = new Error('ReadOnlyError: cannot write in readonly transaction');
              roErr.name = 'ReadOnlyError';
              throw roErr;
            }
          };

          const readMergedMapSnapshot = () => {
            const baseMap = stores[name] || new Map();
            const ov = tx._overlays ? tx._overlays.get(name) : null;
            const merged = new Map();
            baseMap.forEach((v, k) => {
              if (!ov || !ov.deletes.has(k)) {
                merged.set(k, v);
              }
            });
            if (ov) {
              ov.puts.forEach((v, k) => {
                merged.set(k, v);
              });
            }
            return merged;
          };

          const enqueue = (isWriteOp, runSync) => {
            assertTxActive(isWriteOp);
            const req = { result: undefined, error: null, onsuccess: null, onerror: null };
            tx.pendingOps.push(() => {
              if (tx.aborted) return;
              try {
                req.result = runSync();
                if (typeof req.onsuccess === 'function') {
                  req.onsuccess({ target: req });
                }
              } catch (err) {
                req.error = err;
                let defaultPrevented = false;
                if (typeof req.onerror === 'function') {
                  req.onerror({
                    target: req,
                    preventDefault() {
                      defaultPrevented = true;
                    }
                  });
                }
                if (!defaultPrevented) {
                  throw err;
                }
              }
            });
            return req;
          };

          return {
            getAll: () =>
              enqueue(false, () => {
                const snap = readMergedMapSnapshot();
                return Array.from(snap.values()).map(cloneIdbValue);
              }),
            getAllKeys: () =>
              enqueue(false, () => {
                const snap = readMergedMapSnapshot();
                return Array.from(snap.keys());
              }),
            get: (k) =>
              enqueue(false, () => {
                const ov = tx._overlays ? tx._overlays.get(name) : null;
                if (ov) {
                  if (ov.puts.has(k)) return cloneIdbValue(ov.puts.get(k));
                  if (ov.deletes.has(k)) return undefined;
                }
                const baseMap = stores[name];
                return baseMap && baseMap.has(k) ? cloneIdbValue(baseMap.get(k)) : undefined;
              }),
            put: (val) =>
              enqueue(true, () => {
                const k = val && val[keyField];
                if (k === undefined || k === null || k === '') {
                  const dataErr = new Error(`DataError: missing keyPath "${keyField}"`);
                  dataErr.name = 'DataError';
                  throw dataErr;
                }
                const ov = tx._overlays.get(name);
                ov.deletes.delete(k);
                ov.puts.set(k, cloneIdbValue(val));
                return k;
              }),
            delete: (k) =>
              enqueue(true, () => {
                const ov = tx._overlays.get(name);
                ov.puts.delete(k);
                ov.deletes.add(k);
                return undefined;
              })
          };
        }
      };

      waitQueue.push(tx);
      schedulePump();
      return tx;
    }
  };
}

export function createIdbAdapter(opts = {}) {
  const customBackend = opts.customBackend || null;
  const idbFactory =
    opts.indexedDB !== undefined
      ? opts.indexedDB
      : typeof globalThis !== 'undefined'
      ? globalThis.indexedDB
      : null;
  const notify = typeof opts.notify === 'function' ? opts.notify : null;

  let dbPromise = null;
  let dbInstance = null;
  let fallbackWarned = false;
  let fallbackMemDb = null;
  let usingMemFallback = false;

  function getOrCreateMemDb() {
    usingMemFallback = true;
    if (!fallbackMemDb) fallbackMemDb = makeMemoryIdbBackend();
    return fallbackMemDb;
  }

  function warnFallbackOnce(reason) {
    usingMemFallback = true;
    if (fallbackWarned) return;
    fallbackWarned = true;
    console.warn('[苹果喵音乐盒] IndexedDB 异常，已自动切换至内存数据库加酒馆服务端同步模式:', reason);
    if (notify) {
      setTimeout(() => {
        notify('⚠️ 当前浏览器本地数据库不可用或被占用，已切换临时内存模式（刷新前请检查浏览器存储或导出备份）', 'warning');
      }, 900);
    }
  }

  function bindDbCloseReset(db) {
    if (!db || typeof db.addEventListener !== 'function') return;
    try {
      db.addEventListener('close', () => {
        if (dbInstance === db) {
          dbInstance = null;
          dbPromise = null;
        }
      });
      db.addEventListener('versionchange', () => {
        try { db.close(); } catch (_) {}
        if (dbInstance === db) {
          dbInstance = null;
          dbPromise = null;
        }
      });
    } catch (_) {}
  }

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      let settled = false;
      const finish = (db) => {
        if (settled) return;
        settled = true;
        dbInstance = db;
        resolve(db);
      };

      try {
        if (customBackend && typeof customBackend.transaction === 'function') {
          finish(customBackend);
          return;
        }
        if (!idbFactory || typeof idbFactory.open !== 'function') {
          if (opts.silentMemFallback !== true) warnFallbackOnce('indexedDB unavailable');
          else usingMemFallback = true;
          finish(getOrCreateMemDb());
          return;
        }

        const openTimeoutMs = Math.max(250, Number(opts.openTimeoutMs) || 8000);
        const guardTimer = setTimeout(() => {
          if (!settled) {
            warnFallbackOnce('indexedDB open timeout/blocked');
            finish(getOrCreateMemDb());
          }
        }, openTimeoutMs);

        const req = idbFactory.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (ev) => {
          const db = ev.target.result;
          if (!db.objectStoreNames.contains('tracks')) {
            const store = db.createObjectStore('tracks', { keyPath: 'id' });
            store.createIndex('charKey', 'charKey', { unique: false });
          }
          if (!db.objectStoreNames.contains('blobs')) {
            db.createObjectStore('blobs', { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains('settings')) {
            db.createObjectStore('settings', { keyPath: 'key' });
          }
        };
        req.onsuccess = () => {
          clearTimeout(guardTimer);
          const db = req.result;
          if (settled) {
            try { if (db && typeof db.close === 'function') db.close(); } catch (_) {}
            return;
          }
          bindDbCloseReset(db);
          finish(db);
        };
        req.onerror = () => {
          clearTimeout(guardTimer);
          warnFallbackOnce(req.error);
          finish(getOrCreateMemDb());
        };
        req.onblocked = () => {
          clearTimeout(guardTimer);
          warnFallbackOnce('indexedDB blocked');
          finish(getOrCreateMemDb());
        };
      } catch (err) {
        warnFallbackOnce(err);
        finish(getOrCreateMemDb());
      }
    });
    return dbPromise;
  }

  async function withTransaction(storeNames, mode, syncSetupFn) {
    let db = await open();
    let tx;
    try {
      tx = db.transaction(storeNames, mode);
    } catch (err) {
      // Safari / iOS 后台标签页长时间挂起后可能回收 IDB 连接抛出 InvalidStateError，自动重连一次
      if (!customBackend) {
        dbInstance = null;
        dbPromise = null;
        db = await open();
        try {
          tx = db.transaction(storeNames, mode);
        } catch (err2) {
          warnFallbackOnce(err2 || err);
          dbInstance = getOrCreateMemDb();
          dbPromise = Promise.resolve(dbInstance);
          tx = dbInstance.transaction(storeNames, mode);
        }
      } else {
        throw err;
      }
    }
    // 关键：必须在 db.transaction() 同一同步栈帧内挂载首轮请求与事件处理器，
    // 绝不可通过 async return tx 引入额外微任务间隙（避免 Safari/Firefox 原生 IDB 与 W3C 内存后端因空事务在微任务检查点提前自动结束）。
    return syncSetupFn(tx);
  }

  /**
   * 跨 ObjectStore 单笔原子读写事务原语：
   * 事务内严禁使用 await/setTimeout/fetch，仅在 tx.oncomplete 时 resolve；
   * 发生任何异常、配额溢出或 tx.abort() 时严格触发 reject 且全表原子回滚。
   */
  async function runReadwriteTx(storeNames, txExecutor) {
    const names = Array.isArray(storeNames) ? storeNames : [storeNames];
    return withTransaction(names, 'readwrite', (tx) => new Promise((resolve, reject) => {
      let settled = false;
      let commitResult = undefined;
      const setResult = (val) => {
        commitResult = val;
      };
      const failOnce = (err) => {
        if (settled) return;
        settled = true;
        reject(err || tx.error || new Error('IndexedDB readwrite transaction aborted'));
      };

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(commitResult);
      };
      tx.onerror = (ev) => {
        const err = (ev && ev.target && ev.target.error) || tx.error || ev;
        failOnce(err instanceof Error ? err : new Error(String(err || 'IDB error')));
      };
      tx.onabort = (ev) => {
        const err = (ev && ev.target && ev.target.error) || tx.error || (ev && ev.error);
        failOnce(err instanceof Error ? err : new Error(String(err || 'IDB transaction aborted')));
      };

      try {
        const storesMap = {};
        for (let i = 0; i < names.length; i++) {
          storesMap[names[i]] = tx.objectStore(names[i]);
        }
        txExecutor(storesMap, tx, setResult);
      } catch (syncErr) {
        try {
          if (typeof tx.abort === 'function') tx.abort();
        } catch (_) {}
        failOnce(syncErr);
      }
    }));
  }

  async function getOrInitSettingRaw(key, initFn) {
    if (!key || typeof initFn !== 'function') return null;
    return runReadwriteTx(['settings'], ({ settings }, _tx, setResult) => {
      const req = settings.get(key);
      req.onsuccess = () => {
        if (req.result && req.result.value !== undefined && req.result.value !== null && req.result.value !== '') {
          setResult(req.result.value);
          return;
        }
        const created = initFn();
        settings.put({ key, value: created });
        setResult(created);
      };
    });
  }

  async function getAllTracksRaw() {
    return withTransaction('tracks', 'readonly', (tx) => new Promise((resolve, reject) => {
      const os = tx.objectStore('tracks');
      if (typeof os.getAll === 'function') {
        const req = os.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      } else if (typeof os.openCursor === 'function') {
        const list = [];
        const req = os.openCursor();
        req.onsuccess = (ev) => {
          const cursor = ev && ev.target ? ev.target.result : req.result;
          if (cursor) {
            list.push(cursor.value);
            cursor.continue();
          } else {
            resolve(list);
          }
        };
        req.onerror = () => reject(req.error);
      } else {
        resolve([]);
      }
    }));
  }

  async function getTrackRaw(trackId) {
    if (!trackId) return null;
    return withTransaction('tracks', 'readonly', (tx) => new Promise((resolve) => {
      const req = tx.objectStore('tracks').get(trackId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    }));
  }

  async function putTrackRaw(meta) {
    return runReadwriteTx(['tracks'], ({ tracks }, _tx, setResult) => {
      tracks.put(meta);
      setResult(meta);
    });
  }

  async function updateTrackRaw(trackId, updaterFn) {
    if (!trackId || typeof updaterFn !== 'function') return null;
    return runReadwriteTx(['tracks'], ({ tracks }, _tx, setResult) => {
      const req = tracks.get(trackId);
      req.onsuccess = () => {
        if (!req.result) {
          setResult(null);
          return;
        }
        const copy = Object.assign({}, req.result);
        const res = updaterFn(copy);
        if (res === false) {
          setResult(null);
          return;
        }
        copy.id = trackId;
        tracks.put(copy);
        setResult(copy);
      };
    });
  }

  async function deleteTrackAndBlobRaw(trackId, alsoDeleteTrackBlob = true) {
    if (!trackId) return;
    await runReadwriteTx(['tracks', 'blobs'], ({ tracks, blobs }) => {
      if (!alsoDeleteTrackBlob) {
        tracks.delete(trackId);
        return;
      }
      // 纵深引用计数保护：即便直接调用底层 deleteTrackAndBlobRaw，只要仍有其他曲目通过 sharedBlobId / sharedLocalRefId 引用该键，也绝不误删共享 Blob
      const reqAll = tracks.getAll();
      reqAll.onsuccess = () => {
        const all = reqAll.result || [];
        const stillReferenced = all.some(
          (t) => t && t.id !== trackId && (t.sharedBlobId === trackId || t.sharedLocalRefId === trackId)
        );
        tracks.delete(trackId);
        if (!stillReferenced) {
          blobs.delete(trackId);
        }
      };
    });
  }

  async function putBlobRaw(blobKey, blob, mime = 'audio/mpeg') {
    if (!blobKey || !blob) return;
    await runReadwriteTx(['blobs'], ({ blobs }) => {
      blobs.put({
        id: blobKey,
        blob,
        mime,
        updatedAt: Date.now()
      });
    });
  }

  async function getBlobRaw(blobKey) {
    if (!blobKey) return null;
    return withTransaction('blobs', 'readonly', (tx) => new Promise((resolve) => {
      const req = tx.objectStore('blobs').get(blobKey);
      req.onsuccess = () => resolve(req.result ? req.result.blob : null);
      req.onerror = () => resolve(null);
    }));
  }

  async function deleteBlobRaw(blobKey) {
    if (!blobKey) return;
    await runReadwriteTx(['blobs'], ({ blobs }) => {
      blobs.delete(blobKey);
    });
  }

  async function getAllBlobKeysRaw() {
    return withTransaction('blobs', 'readonly', (tx) => new Promise((resolve) => {
      const os = tx.objectStore('blobs');
      if (typeof os.getAllKeys === 'function') {
        const req = os.getAllKeys();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => resolve([]);
      } else {
        const req = os.getAll();
        req.onsuccess = () => resolve((req.result || []).map((r) => r && r.id).filter(Boolean));
        req.onerror = () => resolve([]);
      }
    }));
  }

  async function getSettingRaw(key, fallback = null) {
    return withTransaction('settings', 'readonly', (tx) => new Promise((resolve) => {
      const req = tx.objectStore('settings').get(key);
      req.onsuccess = () => resolve(req.result && req.result.value !== undefined ? req.result.value : fallback);
      req.onerror = () => resolve(fallback);
    }));
  }

  async function setSettingRaw(key, value) {
    await runReadwriteTx(['settings'], ({ settings }) => {
      settings.put({ key, value });
    });
  }

  async function deleteSettingRaw(key) {
    await runReadwriteTx(['settings'], ({ settings }) => {
      settings.delete(key);
    });
  }

  function close() {
    if (dbInstance && typeof dbInstance.close === 'function') {
      try { dbInstance.close(); } catch (_) {}
    }
    dbInstance = null;
    dbPromise = null;
  }

  return {
    open,
    close,
    isUsingMemoryFallback: () => usingMemFallback,
    runReadwriteTx,
    getOrInitSettingRaw,
    getAllTracksRaw,
    getTrackRaw,
    putTrackRaw,
    updateTrackRaw,
    deleteTrackAndBlobRaw,
    putBlobRaw,
    getBlobRaw,
    deleteBlobRaw,
    getAllBlobKeysRaw,
    getSettingRaw,
    setSettingRaw,
    deleteSettingRaw
  };
}
