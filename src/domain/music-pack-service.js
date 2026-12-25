/**
 * @module src/domain/music-pack-service
 * @layer Domain Services (Layer 3B)
 * @responsibility 独立音乐包 (.bgmpack.json) 与全酒馆完整数据备份的分块导出与导入恢复（含 >32MB 超大备份包 4MB 流式分块解析器，防移动端 OOM）
 * @dependencies ../core/constants.js, ../core/utils.js, ../security/url-normalizer.js, ../security/url-policy-guard.js,
 *   ../security/audio-content-validator.js, ../storage/tavern-disk-store.js, ../storage/settings-repository.js
 * @publicExports parseLargeBgmPackStreaming, createMusicPackService
 */

import {
  VERSION,
  PACK_FORMAT_SIGNATURE,
  BUILTIN_FOLDERS,
  LEGACY_BUILTIN_REMAP,
  GLOBAL_CHAR_FAV_FOLDER_ID,
  MAX_BACKUP_TRACKS,
  MAX_IMPORT_AUDIO_BYTES,
  MAX_BACKUP_PACK_AUDIO_BYTES,
  MAX_BACKUP_FILE_BYTES
} from '../core/constants.js?v=1.2.15';
import {
  isUnsafeObjKey,
  safeCssColor,
  sanitizeScopeKey,
  sanitizeScopedFolderId,
  sanitizeBuiltinOverridesMap,
  sanitizeCustomFolderForExport
} from '../core/utils.js?v=1.2.15';
import { normalizeAudioUrl } from '../security/url-normalizer.js?v=1.2.15';
import {
  isValidAudioUrl,
  isSafeSameOriginAudioPath,
  validateEmbeddedPack
} from '../security/url-policy-guard.js?v=1.2.15';
import { safeImportedMime, looksLikeValidBase64AudioPayload } from '../security/audio-content-validator.js?v=1.2.15';
import {
  stripDataUrlBase64Prefix,
  base64ToBlob
} from '../storage/tavern-disk-store.js?v=1.2.15';
import { sanitizePlayerSettings } from '../storage/settings-repository.js?v=1.2.15';

const STREAM_THRESHOLD_BYTES = 32 * 1024 * 1024; // 超过 32 MB 自动启用 4 MB 流式分块 JSON 解析
const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * 针对超大体积 `.bgmpack.json`（如包含数百 MB Base64 内嵌音频的全量备份包）的流式分块解析器：
 * 按 4 MB 切片渐进解码 UTF-8，提取头部元数据对象后逐首回调 `onTrackItem(trackObj, index)`，
 * 避免一次性分配数百 MB 字符串撑爆 Android 移动端浏览器标签页内存！
 */
export async function parseLargeBgmPackStreaming(file, onHeaderParsed, onTrackItem) {
  const decoder = new TextDecoder('utf-8');
  let offset = 0;
  let buf = '';
  let state = 'FIND_TRACKS_KEY'; // 'FIND_TRACKS_KEY' | 'READ_TRACKS' | 'READ_TAIL'
  let headerPre = '';
  let headerPost = '';
  let trackIndex = 0;

  while (offset < file.size) {
    const slice = file.slice(offset, Math.min(file.size, offset + STREAM_CHUNK_BYTES));
    const ab = typeof slice.arrayBuffer === 'function'
      ? await slice.arrayBuffer()
      : await new Response(slice).arrayBuffer();
    offset += ab.byteLength;
    buf += decoder.decode(ab, { stream: offset < file.size });

    if (state === 'FIND_TRACKS_KEY') {
      const m = /"tracks"\s*:\s*\[/.exec(buf);
      if (!m) {
        if (buf.length > 2 * 1024 * 1024) {
          headerPre += buf.slice(0, buf.length - 64);
          buf = buf.slice(buf.length - 64);
        }
        continue;
      }
      headerPre += buf.slice(0, m.index);
      buf = buf.slice(m.index + m[0].length);
      // 先解析已收集的前置头部（若 tracks 在末尾，此时即可提前拿到头部元数据）
      const trimmedPre = headerPre.trim().replace(/,\s*$/, '');
      if (trimmedPre.startsWith('{')) {
        try {
          const earlyHeader = JSON.parse(`${trimmedPre}}`);
          if (onHeaderParsed) await onHeaderParsed(earlyHeader, true);
        } catch (_) {}
      }
      state = 'READ_TRACKS';
    }

    if (state === 'READ_TRACKS') {
      let scanPos = 0;
      while (scanPos < buf.length) {
        while (scanPos < buf.length && /[\s,]/.test(buf[scanPos])) scanPos++;
        if (scanPos >= buf.length) {
          buf = '';
          break;
        }
        if (buf[scanPos] === ']') {
          headerPost = buf.slice(scanPos + 1);
          buf = '';
          state = 'READ_TAIL';
          break;
        }
        if (buf[scanPos] !== '{') {
          throw new Error('音乐包 tracks 数组格式损坏');
        }
        // 在当前缓冲区内扫描完整单首 track JSON 对象（严格处理字符串字面量与转义符）
        let depth = 0;
        let inStr = false;
        let esc = false;
        let objEnd = -1;
        for (let p = scanPos; p < buf.length; p++) {
          const ch = buf[p];
          if (inStr) {
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
          } else {
            if (ch === '"') inStr = true;
            else if (ch === '{') depth++;
            else if (ch === '}') {
              depth--;
              if (depth === 0) {
                objEnd = p;
                break;
              }
            }
          }
        }
        if (objEnd < 0) {
          // 当前单首 track（含 Base64）尚未读完，保留从 scanPos 开始的剩余缓冲继续读下一块
          if (scanPos > 0) buf = buf.slice(scanPos);
          break;
        }
        const singleTrackJson = buf.slice(scanPos, objEnd + 1);
        scanPos = objEnd + 1;
        const trackObj = JSON.parse(singleTrackJson);
        await onTrackItem(trackObj, trackIndex++);
      }
      if (state === 'READ_TRACKS' && scanPos > 0 && scanPos <= buf.length) {
        buf = buf.slice(scanPos);
      }
    } else if (state === 'READ_TAIL') {
      headerPost += buf;
      buf = '';
    }
  }

  if (state === 'FIND_TRACKS_KEY') {
    throw new Error('未在音乐包中找到有效的 tracks 曲目列表');
  }

  // 合并前置与后置头部字段（兼容 tracks 出现在 JSON 中间或开头的情况）
  const preClean = headerPre.trim().replace(/,\s*$/, '');
  const postClean = headerPost.trim().replace(/^\s*,/, '');
  let mergedHeaderJson = '';
  if (preClean === '{' && postClean.startsWith('}')) {
    mergedHeaderJson = '{}';
  } else if (preClean === '{') {
    mergedHeaderJson = `{${postClean}`;
  } else if (postClean === '}' || !postClean) {
    mergedHeaderJson = `${preClean}}`;
  } else {
    mergedHeaderJson = `${preClean},${postClean}`;
  }
  const fullHeader = JSON.parse(mergedHeaderJson);
  if (onHeaderParsed) await onHeaderParsed(fullHeader, false);
  return { header: fullHeader, totalTracks: trackIndex };
}

export function createMusicPackService({
  store,
  trackRepo,
  folderRepo,
  settingsRepo,
  diskStore,
  cardBundleService,
  notify,
  reloadViewTracks,
  getEffectiveBgmPool,
  onSyncAiDirectorPrompt,
  onAfterSettingsImported
}) {
  async function resolveMusicPackExportTarget(mode) {
    const st = store.getState();
    let list = [];
    let label = '全酒馆完整备份';
    let targetScopeKey = null;

    if (mode === 'char') {
      if (!st.currentChar || !st.currentChar.isCharacter) {
        if (notify) notify('当前未打开角色卡聊天，请先进入一个角色卡再导出角色音乐', 'warning');
        return null;
      }
      targetScopeKey = st.currentChar.key;
      label = `角色音乐_${st.currentChar.name}`;
      list = await trackRepo.getTracksByChar(targetScopeKey, st.currentChar.name);
    } else if (mode === 'global') {
      targetScopeKey = '__GLOBAL__';
      label = '全局音乐_通用';
      list = await trackRepo.getTracksByChar('__GLOBAL__', '');
    } else if (mode === 'current') {
      const targetIsGlobal = st.viewScopeKey === '__GLOBAL__' || !st.currentChar.isCharacter;
      targetScopeKey = targetIsGlobal ? '__GLOBAL__' : st.currentChar.key;
      label = targetIsGlobal ? '全局音乐_通用' : `角色音乐_${st.currentChar.name}`;
      list = await trackRepo.getTracksByChar(targetScopeKey, targetIsGlobal ? '' : st.currentChar.name);
    } else {
      list = await trackRepo.getAllTracks();
    }
    return { mode, list, label, targetScopeKey };
  }

  async function exportMusicPack(mode, packOpts = {}) {
    const resolved = await resolveMusicPackExportTarget(mode);
    if (!resolved) return false;
    const { list, label, targetScopeKey } = resolved;
    const isSingleScope = mode === 'char' || mode === 'global' || mode === 'current';
    const st = store.getState();

    const isRetiredFavFolderId = (fid) =>
      !fid || fid === GLOBAL_CHAR_FAV_FOLDER_ID || String(fid).endsWith('::cf_char_favorites');
    const usedMoodIds = new Set(
      list
        .map((t) => {
          const m = t && t.mood;
          return isRetiredFavFolderId(m) ? 'default' : m;
        })
        .filter(Boolean)
    );
    const allCustomFolders = (await folderRepo.getCustomFoldersRaw()).filter(
      (cf) => cf && cf.id && !isRetiredFavFolderId(cf.id)
    );
    const rawMatchedCustomFolders = isSingleScope
      ? allCustomFolders.filter((cf) => {
          if (!cf || !cf.id) return false;
          if (usedMoodIds.has(cf.id)) return true;
          return targetScopeKey === '__GLOBAL__'
            ? !cf.scopeKey || cf.scopeKey === '__GLOBAL__' || cf.scopeKey === '__ALL__'
            : cf.scopeKey === targetScopeKey;
        })
      : allCustomFolders;
    const customFolders = rawMatchedCustomFolders
      .map((cf) => sanitizeCustomFolderForExport(cf))
      .filter(Boolean);

    const scopedOvAll = await folderRepo.getScopedBuiltinOverridesAll();
    const charBoundAll = await folderRepo.getCharBoundFoldersAll();
    const deletedBuiltinsAll = await folderRepo.getDeletedBuiltinsAll();

    const builtinOverrides = isSingleScope
      ? Object.assign({}, scopedOvAll[targetScopeKey] || {})
      : Object.assign({}, scopedOvAll.__GLOBAL__ || {});
    const scopeDeletedBuiltins = isSingleScope
      ? Array.isArray(deletedBuiltinsAll[targetScopeKey])
        ? deletedBuiltinsAll[targetScopeKey].slice()
        : []
      : [];
    const scopeBoundFolderIds = isSingleScope
      ? Array.from(
          new Set(
            [].concat(
              targetScopeKey !== '__GLOBAL__' && Array.isArray(charBoundAll[targetScopeKey])
                ? charBoundAll[targetScopeKey]
                : [],
              Array.from(usedMoodIds),
              customFolders.map((cf) => cf.id)
            ).filter(Boolean)
          )
        )
      : undefined;

    if (
      list.length === 0 &&
      customFolders.length === 0 &&
      Object.keys(builtinOverrides).length === 0 &&
      scopeDeletedBuiltins.length === 0
    ) {
      if (notify) notify('该曲库内暂时还没有可导出的歌曲或自定义分类设置', 'warning');
      return false;
    }

    if (packOpts.embedLocalFiles === undefined) {
      const localCheck = await cardBundleService.inspectLocalTracksForExportPrompt(list);
      if (localCheck.hasLocal) {
        const estimatedExportBytes =
          typeof cardBundleService.estimateExportOutputBytes === 'function'
            ? await cardBundleService.estimateExportOutputBytes({
                kind: 'music_pack',
                trackList: list,
                localCheck
              })
            : 512 + Math.ceil((Number(localCheck.totalBytes) || 0) / 3) * 4 + list.length * 380;
        store.setState({
          activeSubModal: {
            type: 'local_embed',
            kind: 'music_pack',
            packMode: mode,
            scopeTitle: label.replace(/_/g, ' · '),
            items: localCheck.items,
            totalBytes: localCheck.totalBytes,
            estimatedExportBytes,
            unreadableCount: localCheck.unreadableCount
          },
          modalOpen: true
        }, 'pack:prompt_music_pack_embed');
        return false;
      }
    }

    const embedLocal = Boolean(packOpts.embedLocalFiles);
    if (embedLocal && list.length >= 5 && notify) {
      notify(`⏳ 正在逐首流式打包 ${list.length} 首曲目（防内存溢出保护已开启），请稍候…`, 'info');
    }

    const headerMeta = {
      format: PACK_FORMAT_SIGNATURE,
      version: VERSION,
      exportedAt: new Date().toISOString(),
      mode: isSingleScope ? 'current' : 'all',
      scopeType: mode,
      charKey: isSingleScope ? targetScopeKey : null,
      charName: isSingleScope ? (targetScopeKey === '__GLOBAL__' ? '全局音乐：通用' : st.currentChar.name) : label,
      customFolders,
      boundFolderIds: scopeBoundFolderIds,
      deletedBuiltinIds: isSingleScope ? scopeDeletedBuiltins : undefined,
      scopedBuiltinOverrides: !isSingleScope ? scopedOvAll : undefined,
      charBoundFolders: !isSingleScope
        ? charBoundAll
        : targetScopeKey !== '__GLOBAL__' && scopeBoundFolderIds && scopeBoundFolderIds.length > 0
        ? { [targetScopeKey]: scopeBoundFolderIds }
        : undefined,
      deletedBuiltinFolders: !isSingleScope
        ? deletedBuiltinsAll
        : scopeDeletedBuiltins.length > 0
        ? { [targetScopeKey]: scopeDeletedBuiltins }
        : undefined,
      builtinOverrides,
      settings: !isSingleScope ? st.settings : undefined
    };

    if (typeof trackRepo.markEntitiesEnteredSyncPreFlight === 'function') {
      await trackRepo.markEntitiesEnteredSyncPreFlight(
        list.map((t) => t && t.id).filter(Boolean),
        customFolders.map((cf) => cf && cf.id).filter(Boolean)
      );
    }

    const headerJson = JSON.stringify(headerMeta);
    const blobChunks = [`${headerJson.slice(0, -1)},"tracks":[`];
    let packedTrackCnt = 0;
    let embeddedLocalCnt = 0;
    let fallbackMetaCnt = 0;

    for (let i = 0; i < list.length; i++) {
      const ser = await cardBundleService.serializeTrackForExport(list[i], i, false, {
        embedLocalFiles: embedLocal,
        includePlayClientMap: true
      });
      if (ser) {
        const hadEmbeddedB64 = Boolean(ser.b64);
        if (hadEmbeddedB64) embeddedLocalCnt++;
        if (ser._fallbackMetaOnly) {
          fallbackMetaCnt++;
          delete ser._fallbackMetaOnly;
        }
        if (packedTrackCnt > 0) blobChunks.push(',');
        blobChunks.push(JSON.stringify(ser));
        ser.b64 = '';
        packedTrackCnt++;
        if (hadEmbeddedB64) {
          await new Promise((r) => setTimeout(r, 0));
        }
      }
    }
    blobChunks.push(']}');

    const jsonBlob = new Blob(blobChunks, { type: 'application/json;charset=utf-8' });
    blobChunks.length = 0;

    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const safeLabel = String(label).replace(/[\\/:*?"<>|]/g, '_');
    const fileName = `苹果喵音乐盒_${safeLabel}_${packedTrackCnt}首.bgmpack.json`;
    if (doc && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(jsonBlob);
      const a = doc.createElement('a');
      a.href = url;
      a.download = fileName;
      (doc.body || doc.documentElement).appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch (_) {}
      }, 3000);
    }

    const embedSummary = embedLocal
      ? fallbackMetaCnt > 0
        ? `，已嵌入 ${embeddedLocalCnt} 首本地原文件，${fallbackMetaCnt} 首未关联原文件仅存配置`
        : embeddedLocalCnt > 0
        ? `，已嵌入 ${embeddedLocalCnt} 首本地音乐原文件`
        : ''
      : '';
    if (notify) {
      notify(`✅ 已导出「${label.replace(/_/g, ' · ')}」（共 ${packedTrackCnt} 首及对应分类设置${embedSummary}）`, 'success');
    }
    return { ok: true, fileName, packedTrackCnt, blob: jsonBlob };
  }

  async function applyImportedHeaderMetadata(data, forceSingleScope, forcedKey, importFolderRemap) {
    if (!data || typeof data !== 'object') return;
    const st = store.getState();

    if (Array.isArray(data.customFolders) && data.customFolders.length > 0) {
      const curCustom = await folderRepo.getCustomFoldersRaw();
      data.customFolders.forEach((cf) => {
        if (!cf || !cf.id) return;
        const targetFScope = forceSingleScope ? forcedKey : sanitizeScopeKey(cf.scopeKey, forcedKey);
        const origId = String(cf.id).trim();
        if (origId === GLOBAL_CHAR_FAV_FOLDER_ID || origId.endsWith('::cf_char_favorites')) {
          importFolderRemap[`${targetFScope}@@${origId}`] = 'default';
          importFolderRemap[origId] = 'default';
          return;
        }
        const scopedId = sanitizeScopedFolderId(origId, targetFScope, '');
        if (!scopedId) return;
        importFolderRemap[`${targetFScope}@@${origId}`] = scopedId;
        importFolderRemap[origId] = scopedId;
        const cleanLbl = String(cf.label || origId.replace(/^.*::/, '') || '自定义分类').trim().slice(0, 48);
        const cleanCol = safeCssColor(cf.color, '#a78bfa');
        const cleanKw = String(cf.keywords || '').slice(0, 800);
        const existingCf = curCustom.find((x) => x && x.id === scopedId);
        if (existingCf) {
          existingCf.label = cleanLbl;
          existingCf.color = cleanCol;
          existingCf.keywords = cleanKw;
          existingCf.scopeKey = targetFScope;
        } else {
          curCustom.push({
            id: scopedId,
            label: cleanLbl,
            scopeKey: targetFScope,
            builtin: false,
            color: cleanCol,
            keywords: cleanKw
          });
        }
      });
      await folderRepo.saveCustomFoldersRaw(curCustom, { creationSource: 'PACK_OR_CARD_IMPORT' });
    }

    if (data.scopedBuiltinOverrides && typeof data.scopedBuiltinOverrides === 'object' && !forceSingleScope) {
      const scopedOvAll = await folderRepo.getScopedBuiltinOverridesAll();
      Object.keys(data.scopedBuiltinOverrides).forEach((sk) => {
        const safeSk = sanitizeScopeKey(sk, '');
        if (!safeSk) return;
        const cleanOv = sanitizeBuiltinOverridesMap(data.scopedBuiltinOverrides[sk]);
        if (Object.keys(cleanOv).length > 0) {
          scopedOvAll[safeSk] = Object.assign({}, scopedOvAll[safeSk] || {}, cleanOv);
        }
      });
      await folderRepo.saveScopedBuiltinOverridesAll(scopedOvAll);
    } else if (data.builtinOverrides && typeof data.builtinOverrides === 'object') {
      const cleanOv = sanitizeBuiltinOverridesMap(data.builtinOverrides);
      if (Object.keys(cleanOv).length > 0) {
        const scopedOvAll = await folderRepo.getScopedBuiltinOverridesAll();
        scopedOvAll[forcedKey] = Object.assign({}, scopedOvAll[forcedKey] || {}, cleanOv);
        await folderRepo.saveScopedBuiltinOverridesAll(scopedOvAll);
      }
    }

    if (forceSingleScope) {
      let incomingDel = Array.isArray(data.deletedBuiltinIds) ? data.deletedBuiltinIds.slice() : [];
      if (incomingDel.length === 0 && data.deletedBuiltinFolders && typeof data.deletedBuiltinFolders === 'object') {
        Object.keys(data.deletedBuiltinFolders).forEach((sk) => {
          if (Array.isArray(data.deletedBuiltinFolders[sk])) {
            incomingDel = incomingDel.concat(data.deletedBuiltinFolders[sk]);
          }
        });
      }
      const validDel = incomingDel.filter((id) => BUILTIN_FOLDERS.some((bf) => bf.id === id));
      if (validDel.length > 0) {
        const delAll = await folderRepo.getDeletedBuiltinsAll();
        delAll[forcedKey] = Array.from(new Set([].concat(delAll[forcedKey] || [], validDel)));
        await folderRepo.saveDeletedBuiltinsAll(delAll);
      }
    } else {
      if (data.charBoundFolders && typeof data.charBoundFolders === 'object') {
        const charBoundAll = await folderRepo.getCharBoundFoldersAll();
        Object.keys(data.charBoundFolders).forEach((sk) => {
          const safeSk = sanitizeScopeKey(sk, '');
          if (!safeSk || safeSk === '__GLOBAL__' || !Array.isArray(data.charBoundFolders[sk])) return;
          charBoundAll[safeSk] = Array.from(
            new Set([].concat(charBoundAll[safeSk] || [], data.charBoundFolders[sk].map(String)))
          );
        });
        await folderRepo.saveCharBoundFoldersAll(charBoundAll);
      }
      if (data.deletedBuiltinFolders && typeof data.deletedBuiltinFolders === 'object') {
        const delAll = await folderRepo.getDeletedBuiltinsAll();
        Object.keys(data.deletedBuiltinFolders).forEach((sk) => {
          const safeSk = sanitizeScopeKey(sk, '');
          if (!safeSk || !Array.isArray(data.deletedBuiltinFolders[sk])) return;
          const validIds = data.deletedBuiltinFolders[sk].filter((id) => BUILTIN_FOLDERS.some((bf) => bf.id === id));
          if (validIds.length > 0) {
            delAll[safeSk] = Array.from(new Set([].concat(delAll[safeSk] || [], validIds)));
          }
        });
        await folderRepo.saveDeletedBuiltinsAll(delAll);
      }
      if (data.mode === 'all' && data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings)) {
        // 安全锁：外部导入音乐包绝不允许篡改本地安全/隐私确认与自动更新设置
        const keepLocalSecurity = {
          requireFirstCardUrlConfirm: Boolean(st.settings.requireFirstCardUrlConfirm),
          autoCheckExtUpdate: Boolean(st.settings.autoCheckExtUpdate)
        };
        const safeIncoming = Object.assign({}, data.settings);
        delete safeIncoming.requireFirstCardUrlConfirm;
        delete safeIncoming.allowThirdPartyCorsRelay;
        delete safeIncoming.autoCheckExtUpdate;
        delete safeIncoming.extUpdateRepoUrl;
        const mergedSettings = Object.assign(
          sanitizePlayerSettings(Object.assign({}, st.settings, safeIncoming), true),
          keepLocalSecurity
        );
        store.setState({ settings: mergedSettings }, 'pack:restored_settings');
        await settingsRepo.savePlayerSettings(mergedSettings);
        if (onAfterSettingsImported) onAfterSettingsImported();
      }
    }
  }

  async function importMusicPackFile(file, importTargetMode = 'keep') {
    try {
      const st = store.getState();
      let modeStr = importTargetMode;
      if (importTargetMode === true) {
        modeStr = st.viewScopeKey === '__GLOBAL__' || !st.currentChar.isCharacter ? 'global' : 'char';
      } else if (importTargetMode === false || !importTargetMode) {
        modeStr = 'keep';
      }

      if (modeStr === 'char' && (!st.currentChar || !st.currentChar.isCharacter)) {
        if (notify) notify('当前未打开角色卡聊天，无法导入到角色音乐（可先进入角色卡，或导入到全局音乐）', 'warning');
        return 0;
      }

      const isFullBackupRestore = modeStr === 'keep';
      const forceSingleScope = !isFullBackupRestore;
      if (!file || !Number.isFinite(file.size) || file.size > MAX_BACKUP_FILE_BYTES) {
        if (notify) notify(`音乐包文件过大（上限 ${Math.round(MAX_BACKUP_FILE_BYTES / (1024 * 1024))}MB）`, 'error');
        return 0;
      }

      const forcedKey =
        modeStr === 'global'
          ? '__GLOBAL__'
          : modeStr === 'char'
          ? st.currentChar.key
          : st.viewScopeKey === '__GLOBAL__' || !st.currentChar.isCharacter
          ? '__GLOBAL__'
          : st.currentChar.key;
      const forcedName = forcedKey === '__GLOBAL__' ? '全局音乐：通用' : st.currentChar.name;

      const existingAll = await trackRepo.getAllTracks();
      const existingSigSet = new Set();
      existingAll.forEach((et) => {
        if (!et) return;
        const u = normalizeAudioUrl(et.url || et.originalUrl || '');
        const locIdent = et.localFileName
          ? `localfn:${String(et.localFileName).toLowerCase()}`
          : `local:${Number(et.size) || 0}`;
        const sig = `${et.charKey || '__GLOBAL__'}||${String(et.title || '').trim().toLowerCase()}||${u || locIdent}`;
        existingSigSet.add(sig);
      });

      const importFolderRemap = Object.create(null);
      const foldersByScopeCache = new Map();
      const getFoldersForScopeCached = async (sk) => {
        const scopeId = sk || '__GLOBAL__';
        if (!foldersByScopeCache.has(scopeId)) {
          foldersByScopeCache.set(scopeId, await folderRepo.loadAllFolders(scopeId));
        }
        return foldersByScopeCache.get(scopeId);
      };

      const boundMoodsCollected = new Set();
      let count = 0;
      let cumulativeB64Bytes = 0;
      let skippedInvalidUrlCount = 0;

      const processOneTrackItem = async (item, i) => {
        if (!item || typeof item !== 'object') return;
        if (i >= MAX_BACKUP_TRACKS) throw new Error(`曲目数量超过上限 (${MAX_BACKUP_TRACKS})`);
        if (item.layer && item.layer !== 'bgm') return;

        if (item.b64 != null) {
          if (typeof item.b64 !== 'string' || item.b64.length > Math.ceil((MAX_IMPORT_AUDIO_BYTES * 4) / 3) + 16) {
            throw new Error('单首内嵌音频超过 40MB 安全限制');
          }
          const approx = Math.floor((item.b64.replace(/=+$/, '').length * 3) / 4);
          if (approx > MAX_IMPORT_AUDIO_BYTES) throw new Error('单首内嵌音频超过 40MB 安全限制');
          cumulativeB64Bytes += approx;
          if (cumulativeB64Bytes > MAX_BACKUP_PACK_AUDIO_BYTES) throw new Error('内嵌音频累计总体积超过安全上限');
        }
        if (item.url && !isValidAudioUrl(normalizeAudioUrl(item.url), true)) {
          skippedInvalidUrlCount++;
          return;
        }

        const bindKey = forceSingleScope ? forcedKey : sanitizeScopeKey(item.charKey, forcedKey);
        const bindName = String(
          forceSingleScope ? forcedName : item.charName || (bindKey === '__GLOBAL__' ? '全局音乐：通用' : forcedName)
        ).slice(0, 120);
        const rawM = String(item.mood || 'default').trim();
        const isRetiredFavM = rawM === GLOBAL_CHAR_FAV_FOLDER_ID || rawM.endsWith('::cf_char_favorites');
        const isKnownB = BUILTIN_FOLDERS.some((bf) => bf.id === rawM);
        const mappedMood = isRetiredFavM
          ? 'default'
          : importFolderRemap[`${bindKey}@@${rawM}`] ||
            importFolderRemap[rawM] ||
            (isKnownB ? rawM : LEGACY_BUILTIN_REMAP[rawM] || sanitizeScopedFolderId(rawM, bindKey, 'cf_auto_')) ||
            'default';
        boundMoodsCollected.add(mappedMood);

        const scopeFolders = await getFoldersForScopeCached(bindKey);
        const fObj = scopeFolders.find((f) => f.id === mappedMood) || BUILTIN_FOLDERS[0];
        const cleanTitleStr = String(item.title || `曲目 ${i + 1}`).slice(0, 160);
        const cleanUrl = item.url ? normalizeAudioUrl(item.url) : '';
        const approxB64Bytes =
          typeof item.b64 === 'string'
            ? Math.floor((item.b64.replace(/=+$/, '').length * 3) / 4)
            : Number(item.size) || 0;
        const locSigPart = item.localFileName
          ? `localfn:${String(item.localFileName).toLowerCase()}`
          : `local:${approxB64Bytes}`;
        const itemSig = `${bindKey}||${cleanTitleStr.trim().toLowerCase()}||${cleanUrl || locSigPart}`;
        if (existingSigSet.has(itemSig)) return;

        const trackId = `trk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${i}`;
        const baseMeta = {
          id: trackId,
          layer: 'bgm',
          charKey: bindKey,
          charName: bindName,
          title: cleanTitleStr,
          mood: mappedMood,
          keywords: String(item.keywords !== undefined ? item.keywords : fObj.keywords || '').slice(0, 800),
          sceneRule: String(item.sceneRule || '').slice(0, 400),
          gainPct: item.gainPct !== undefined ? Number(item.gainPct) || 100 : 100,
          startSec: item.startSec !== undefined ? Number(item.startSec) || 0 : 0,
          isDefault: Boolean(item.isDefault),
          mime: safeImportedMime(item.mime),
          order: item.order !== undefined ? Number(item.order) || i : i,
          fromEmbeddedCard: Boolean(item.fromEmbeddedCard),
          addedAt: Number(item.addedAt) || Date.now() + i,
          playCount: Number(item.playCount) || 0
        };
        if (item.cover && typeof item.cover === 'string') {
          baseMeta.cover = String(item.cover).slice(0, 2048);
        }
        if (Number(item.playBaseCount) > 0) {
          baseMeta.playBaseCount = Math.max(0, Math.floor(Number(item.playBaseCount) || 0));
        }
        if (item.playByClient && typeof item.playByClient === 'object') {
          const cleanPlayMap = {};
          Object.keys(item.playByClient).forEach((cid) => {
            if (!cid || isUnsafeObjKey(cid)) return;
            const v = Math.floor(Number(item.playByClient[cid]) || 0);
            if (v > 0) cleanPlayMap[String(cid).slice(0, 80)] = v;
          });
          if (Object.keys(cleanPlayMap).length > 0) {
            baseMeta.playByClient = cleanPlayMap;
          }
        }

        if (cleanUrl && isSafeSameOriginAudioPath(cleanUrl)) {
          baseMeta.originType = 'pack';
          baseMeta.originalUrl = '';
          baseMeta.sourceType = 'imported_pack';
          baseMeta.serverPath = cleanUrl;
          baseMeta.url = cleanUrl;
          baseMeta.size = Number(item.size) || 0;
          await trackRepo.saveTrackMeta(baseMeta, { creationSource: 'PACK_OR_CARD_IMPORT' });
          existingSigSet.add(itemSig);
          count++;
        } else if (cleanUrl) {
          baseMeta.originType = 'url';
          baseMeta.originalUrl = cleanUrl;
          baseMeta.sourceType = 'url';
          baseMeta.url = cleanUrl;
          baseMeta.size = 0;
          await trackRepo.saveTrackMeta(baseMeta, { creationSource: 'PACK_OR_CARD_IMPORT' });
          existingSigSet.add(itemSig);
          count++;
        } else if (item.b64) {
          const cleanB64 = stripDataUrlBase64Prefix(item.b64);
          if (!looksLikeValidBase64AudioPayload(cleanB64)) {
            item.b64 = '';
            skippedInvalidUrlCount++;
            return;
          }
          const approxBytes = Math.floor((cleanB64.replace(/=+$/, '').length * 3) / 4);
          baseMeta.originType = 'local';
          baseMeta.sourceType = 'imported_pack';
          baseMeta.localFileName = String(item.localFileName || '').slice(0, 180);
          const upRes = await diskStore.uploadPackAudio(
            trackId,
            cleanB64,
            baseMeta.mime,
            baseMeta.localFileName || cleanTitleStr
          );
          item.b64 = '';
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
          existingSigSet.add(itemSig);
          count++;
          await new Promise((r) => setTimeout(r, 0));
        } else if (item.sourceType === 'local_file' || item.originType === 'local') {
          baseMeta.originType = 'local';
          baseMeta.sourceType = 'local_file';
          baseMeta.localFileName = String(item.localFileName || `${cleanTitleStr}.mp3`).slice(0, 180);
          baseMeta.localRelPath = String(item.localRelPath || '').slice(0, 260);
          baseMeta.hasFileHandle = false;
          baseMeta.serverFileName = '';
          baseMeta.serverPath = '';
          baseMeta.url = '';
          baseMeta.size = Number(item.size) || 0;
          await trackRepo.saveTrackMeta(baseMeta, { creationSource: 'PACK_OR_CARD_IMPORT' });
          diskStore.setLocalTrackMissing(trackId, true);
          existingSigSet.add(itemSig);
          count++;
        }
      };

      let headerData = null;
      const useStreaming = file.size > STREAM_THRESHOLD_BYTES && typeof file.slice === 'function';

      if (useStreaming) {
        if (notify) notify('⏳ 检测到超大容量备份包，已启用 4MB 流式分块安全恢复…', 'info');
        let earlyHeaderApplied = false;
        const streamRes = await parseLargeBgmPackStreaming(
          file,
          async (hdr, isEarly) => {
            if (isEarly && !earlyHeaderApplied) {
              earlyHeaderApplied = true;
              await applyImportedHeaderMetadata(hdr, forceSingleScope, forcedKey, importFolderRemap);
              foldersByScopeCache.clear();
            } else if (!isEarly) {
              await applyImportedHeaderMetadata(hdr, forceSingleScope, forcedKey, importFolderRemap);
            }
          },
          processOneTrackItem
        );
        headerData = streamRes.header;
      } else {
        const text = typeof file.text === 'function'
          ? await file.text()
          : new TextDecoder('utf-8').decode(await file.arrayBuffer());
        const data = JSON.parse(text);
        if (!data || !Array.isArray(data.tracks)) {
          if (notify) notify('无效的音乐包文件格式（需为 .bgmpack.json）', 'error');
          return 0;
        }
        if (!validateEmbeddedPack(data, { allowLargeBackup: true, allowSkipInvalidUrls: true })) {
          if (notify) notify('音乐包超过安全限制：请确认曲目数及单首内嵌音频不超过 40MB 安全配额', 'error');
          return 0;
        }
        headerData = data;
        await applyImportedHeaderMetadata(data, forceSingleScope, forcedKey, importFolderRemap);
        for (let i = 0; i < data.tracks.length; i++) {
          await processOneTrackItem(data.tracks[i], i);
        }
      }

      // 恢复单角色作用域绑定分类列表
      if (forceSingleScope && forcedKey !== '__GLOBAL__' && headerData) {
        const boundIds = new Set(Array.from(boundMoodsCollected));
        const remapOneBoundId = (rawId) => {
          const s = String(rawId || '').trim();
          if (!s) return '';
          const isB = BUILTIN_FOLDERS.some((bf) => bf.id === s);
          return (
            importFolderRemap[`${forcedKey}@@${s}`] ||
            importFolderRemap[s] ||
            (isB ? s : sanitizeScopedFolderId(s, forcedKey, ''))
          );
        };
        if (Array.isArray(headerData.boundFolderIds)) {
          headerData.boundFolderIds.forEach((fid) => {
            const mapped = remapOneBoundId(fid);
            if (mapped) boundIds.add(mapped);
          });
        } else if (headerData.charBoundFolders && typeof headerData.charBoundFolders === 'object') {
          Object.keys(headerData.charBoundFolders).forEach((sk) => {
            if (Array.isArray(headerData.charBoundFolders[sk])) {
              headerData.charBoundFolders[sk].forEach((fid) => {
                const mapped = remapOneBoundId(fid);
                if (mapped) boundIds.add(mapped);
              });
            }
          });
        }
        if (Array.isArray(headerData.customFolders)) {
          headerData.customFolders.forEach((cf) => {
            if (cf && cf.id) boundIds.add(remapOneBoundId(cf.id));
          });
        }
        const existingCharTrks = await trackRepo.getTracksByChar(forcedKey, forcedName);
        existingCharTrks.forEach((et) => {
          if (et && et.mood) boundIds.add(et.mood);
        });
        if (boundIds.size > 0) {
          const charBoundAll = await folderRepo.getCharBoundFoldersAll();
          charBoundAll[forcedKey] = Array.from(new Set([].concat(charBoundAll[forcedKey] || [], Array.from(boundIds)))).filter(Boolean);
          await folderRepo.saveCharBoundFoldersAll(charBoundAll);
        }
      }

      if (modeStr === 'char') store.setState({ viewScopeKey: null }, 'pack:scope_char');
      else if (modeStr === 'global') store.setState({ viewScopeKey: '__GLOBAL__' }, 'pack:scope_global');

      if (skippedInvalidUrlCount > 0 && notify) {
        notify(`已自动跳过 ${skippedInvalidUrlCount} 条非法或不安全的外链曲目，其余有效数据已正常恢复`, 'warning');
      }
      await folderRepo.dedupeIdenticalFolders();
      if (reloadViewTracks) await reloadViewTracks();
      await diskStore.probeAllLocalTracksAvailability(store.getState().allTracksCache);
      if (getEffectiveBgmPool && onSyncAiDirectorPrompt) {
        const pool = await getEffectiveBgmPool();
        onSyncAiDirectorPrompt(pool);
      }
      return count;
    } catch (err) {
      if (notify) notify(`导入音乐包失败：${err.message || err}`, 'error');
      return 0;
    }
  }

  return {
    resolveMusicPackExportTarget,
    exportMusicPack,
    importMusicPackFile
  };
}
