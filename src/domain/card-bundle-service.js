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
  FOLDER_COLOR_SWATCHES,
  MAX_IMPORT_AUDIO_BYTES,
  MAX_IMPORT_PACK_AUDIO_BYTES
} from '../core/constants.js?v=8.0.14';
import {
  isUnsafeObjKey,
  safeCssColor,
  sanitizeScopeKey,
  sanitizeScopedFolderId,
  sanitizeBuiltinOverridesMap,
  sanitizeCustomFolderForExport,
  formatBytes
} from '../core/utils.js?v=8.0.14';
import { normalizeAudioUrl, extractHostForDisplay } from '../security/url-normalizer.js?v=8.0.14';
import {
  classifyCardShareAudioUrl,
  isTrustedPublicCardAudioUrl,
  inspectEmbeddedCardPack
} from '../security/url-policy-guard.js?v=8.0.14';
import { safeImportedMime, looksLikeValidBase64AudioPayload } from '../security/audio-content-validator.js?v=8.0.14';
import {
  stripDataUrlBase64Prefix,
  blobToBase64,
  base64ToBlob,
  getSafeCanonicalDiskPath,
  isUrlOriginTrack
} from '../storage/tavern-disk-store.js?v=8.0.14';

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

  function findEmbeddedPackFromCardSources() {
    try {
      const resolved = resolveActiveSTCharacterEntry();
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
    const common = {
      layer: 'bgm',
      charKey: t.charKey,
      charName: t.charName,
      title: t.title,
      mood: t.mood || 'default',
      keywords: t.keywords,
      sceneRule: t.sceneRule || '',
      gainPct: t.gainPct !== undefined ? Number(t.gainPct) : 100,
      startSec: t.startSec !== undefined ? Number(t.startSec) : 0,
      isDefault: Boolean(t.isDefault),
      mime: t.mime || 'audio/mpeg',
      order: t.order !== undefined ? t.order : index,
      fromEmbeddedCard: t.fromEmbeddedCard ? true : undefined,
      favOriginTrackId: t.favOriginTrackId || undefined,
      favFromCharName: t.favFromCharName || undefined,
      addedAt: t.addedAt || undefined,
      collectedAt: t.collectedAt || undefined,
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
            reason: '音频外链 URL 为空，请补充有效的白名单公共平台音频直链'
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
            reason: verifyRes.reason || '可信平台 HTTP 自动升级 HTTPS 验证失败（未放行明文 HTTP）'
          });
          continue;
        }

        failedItems.push({
          trackId: t.id,
          title: trackTitle,
          host: cls.host || extractHostForDisplay(normTrackUrl || rawTrackUrl),
          url: normTrackUrl || rawTrackUrl,
          reason: cls.reason || '该链接不在随卡分享公共音频平台白名单内或不符合安全规范'
        });
        continue;
      }

      validTracks.push(t);
    }

    if (autoUpgradedItems.length > 0 && reloadViewTracks) {
      await reloadViewTracks();
    }

    return {
      allPassed: failedItems.length === 0,
      totalInputCount: arr.length,
      validTracks,
      validCount: validTracks.length,
      failedItems,
      autoUpgradedItems
    };
  }

  async function writeExtensionPackOnChar(packObjOrNull) {
    const resolved = resolveActiveSTCharacterEntry();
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
    } else {
      delete ch.data.extensions[EMBED_VAR_KEY];
      if (ch.extensions) delete ch.extensions[EMBED_VAR_KEY];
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

    if (!ok && fetchFn) {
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
    let list = rawList;
    if (!opts._preflightVerifiedList) {
      const preflight = await runAuthorCardPackPreflight(rawList);
      if (!preflight.allPassed && !skipFailedTracks) {
        store.setState({
          activeSubModal: {
            type: 'pack_check',
            kind: 'card_bundle_only',
            totalInputCount: preflight.totalInputCount,
            validCount: preflight.validCount,
            failedItems: preflight.failedItems,
            autoUpgradedItems: preflight.autoUpgradedItems
          },
          packModalUrlHelpOpen: false,
          exportingCard: false,
          modalOpen: true
        }, 'pack:preflight_failed');
        return false;
      }
      list = skipFailedTracks ? preflight.validTracks : rawList;
      if (list.length === 0) {
        if (notify) notify('跳过失败歌曲后没有剩余可打包的合规歌曲，请先修改歌曲外链', 'warning');
        return false;
      }
    } else {
      list = opts._preflightVerifiedList;
    }

    if (opts.embedLocalFiles === undefined) {
      const localCheck = await inspectLocalTracksForExportPrompt(list);
      if (localCheck.hasLocal) {
        store.setState({
          activeSubModal: {
            type: 'local_embed',
            kind: 'card_bundle_only',
            skipFailedTracks,
            scopeTitle: `角色音乐：${st.currentChar.name}`,
            items: localCheck.items,
            totalBytes: localCheck.totalBytes,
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
      const forbiddenUrlForCard = Boolean(preCls && !preCls.allowedNow);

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
        if (serCls.tier !== 'trusted_platform' || !serCls.allowedNow) {
          sizeFailedItems.push({
            trackId: t.id,
            title: t.title || `曲目 #${i + 1}`,
            host: serCls.host || extractHostForDisplay(ser.url || normTrackUrl),
            url: ser.url || normTrackUrl,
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

    await settingsRepo.setArbitrarySetting(`unpacked_${st.currentChar.key}_${newPackId}`, true);
    await settingsRepo.setArbitrarySetting(`card_url_consent_${st.currentChar.key}_${newPackId}`, 'approved');

    const savedOk = await writeExtensionPackOnChar(packObj);
    if (savedOk) {
      store.setState({
        pendingCardPackConsent: null,
        bundledInfoCache: packObj || findEmbeddedPackFromCardSources(),
        activeSubModal: null
      }, 'pack:bundled_ok');
      if (!opts.quietSuccess && notify) {
        const sizeNote = totalBytes > 0 ? `内嵌音频约 ${formatBytes(totalBytes)}` : '几乎零额外体积';
        const localDetail =
          localCount > 0
            ? localEmbeddedCount > 0 && localMetaOnlyCount > 0
              ? `本地内嵌 ${localEmbeddedCount} + 本地仅配置 ${localMetaOnlyCount}`
              : localEmbeddedCount > 0
              ? `本地内嵌 ${localEmbeddedCount}`
              : `本地仅配置 ${localMetaOnlyCount}`
            : '本地 0';
        notify(`已将 ${packedTracks.length} 首角色音乐（${localDetail} / 外链 ${urlCount}，${sizeNote}）写入当前角色卡！`, 'success');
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
      const hadExt = Boolean(getBundledInfo());
      const clearedOk = await writeExtensionPackOnChar(null);
      if (!clearedOk) {
        if (notify) notify('卸载内嵌数据失败：未能写入当前角色卡扩展数据，请确认酒馆后端接口正常', 'error');
        return false;
      }
      store.setState({
        bundledInfoCache: null,
        pendingCardPackConsent: null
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
    let preTracks = rawPreTracks;

    if (rawPreTracks.length > 0) {
      const preflight = await runAuthorCardPackPreflight(rawPreTracks);
      if (!preflight.allPassed && !skipFailedTracks) {
        store.setState({
          activeSubModal: {
            type: 'pack_check',
            kind: 'card_bundle_and_export',
            formatChoice: fmt,
            skipBundleIfEmpty: Boolean(skipBundleIfEmpty),
            totalInputCount: preflight.totalInputCount,
            validCount: preflight.validCount,
            failedItems: preflight.failedItems,
            autoUpgradedItems: preflight.autoUpgradedItems
          },
          packModalUrlHelpOpen: false,
          exportingCard: false,
          modalOpen: true
        }, 'pack:export_preflight_failed');
        return false;
      }
      preTracks = skipFailedTracks ? preflight.validTracks : rawPreTracks;
      if (preTracks.length === 0 && skipFailedTracks) {
        if (notify) notify('跳过失败歌曲后没有剩余可打包的合规歌曲，请先修改歌曲外链', 'warning');
        return false;
      }
      if (preTracks.length > 0 && cardExportOpts.embedLocalFiles === undefined) {
        const localCheck = await inspectLocalTracksForExportPrompt(preTracks);
        if (localCheck.hasLocal) {
          store.setState({
            activeSubModal: {
              type: 'local_embed',
              kind: 'card_bundle_and_export',
              formatChoice: fmt,
              skipBundleIfEmpty: Boolean(skipBundleIfEmpty),
              skipFailedTracks,
              scopeTitle: `角色音乐：${st.currentChar.name}`,
              items: localCheck.items,
              totalBytes: localCheck.totalBytes,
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
      if (preTracks.length > 0) {
        if (notify) notify(`正在打包角色音乐并生成角色卡 ${fmtUpper}，请稍候…`, 'info');
        const ok = await bundleIntoCharacterCard({
          quietStart: true,
          quietSuccess: true,
          embedLocalFiles: embedLocal,
          skipFailedTracks,
          _preflightVerifiedList: preTracks
        });
        if (!ok) {
          store.setState({ exportingCard: false }, 'pack:export_card_aborted');
          return false;
        }
        await new Promise((r) => setTimeout(r, 250));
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
      const outBlob = await resp.blob();
      if (!outBlob || outBlob.size === 0) {
        throw new Error(`导出的 ${fmtUpper} 数据为空`);
      }

      const safeName = String(ch.name || avatar.replace(/\.png$/i, '') || '角色卡').replace(/[\\/:*?"<>|]/g, '_');
      const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
      if (doc && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        const dlUrl = URL.createObjectURL(outBlob);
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

      store.setState({
        exportingCard: false,
        bundledInfoCache: findEmbeddedPackFromCardSources()
      }, 'pack:export_card_done');
      if (notify) notify(`🎉 已成功导出角色卡 ${fmtUpper}（${formatBytes(outBlob.size)}）！`, 'success');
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
      const pack = unpackOpts.explicitPack || findEmbeddedPackFromCardSources();
      if (!pack || !Array.isArray(pack.tracks) || pack.tracks.length === 0) {
        return { unpacked: false, consentState: null };
      }

      const charInfo = targetCharInfo || getCurrentCharacterInfo();
      if (!charInfo || !charInfo.isCharacter) return { unpacked: false, consentState: null };
      const bindKey = sanitizeScopeKey(charInfo.key, '__GLOBAL__');
      if (bindKey === '__GLOBAL__') return { unpacked: false, consentState: null };
      const bindName = String(charInfo.name || '随卡导入角色').slice(0, 120);
      const safePackId = String(pack.packId || 'v1').slice(0, 80);
      const unpackStampKey = `unpacked_${bindKey}_${safePackId}`;
      const consentKey = `card_url_consent_${bindKey}_${safePackId}`;
      const explicitAction = unpackOpts.action;

      const info = inspectEmbeddedCardPack(pack);
      if (!info.validStructure) {
        if (notify) notify('角色卡音乐包超过安全限制（单曲≤40MB、总体积≤100MB、曲目≤300首），已拒绝载入', 'warning');
        return { unpacked: false, consentState: null };
      }
      if (info.localCount === 0 && info.trustedUrlCount === 0 && info.blockedUrlCount === 0 && !info.blockedB64Count) {
        return { unpacked: false, consentState: null };
      }

      if (explicitAction === 'approve') {
        await settingsRepo.setArbitrarySetting(consentKey, 'approved');
        await settingsRepo.setArbitrarySetting(unpackStampKey, false);
      } else if (explicitAction === 'local_only') {
        await settingsRepo.setArbitrarySetting(consentKey, 'local_only');
        await settingsRepo.setArbitrarySetting(unpackStampKey, false);
      } else if (explicitAction === 'reject') {
        await settingsRepo.setArbitrarySetting(consentKey, 'rejected');
        return {
          unpacked: false,
          consentState:
            info.trustedUrlCount > 0 || info.localCount > 0
              ? Object.assign({ status: 'rejected', charKey: bindKey, charName: bindName, packId: safePackId }, info)
              : null
        };
      }

      const savedConsent = await settingsRepo.getArbitrarySetting(consentKey, null);
      if (await settingsRepo.getArbitrarySetting(unpackStampKey, false)) {
        return { unpacked: false, consentState: null };
      }

      if (info.trustedUrlCount === 0 && info.localCount === 0 && (info.blockedUrlCount > 0 || info.blockedB64Count > 0)) {
        if (savedConsent === 'rejected') return { unpacked: false, consentState: null };
        return {
          unpacked: false,
          consentState: Object.assign({ status: 'all_blocked', charKey: bindKey, charName: bindName, packId: safePackId }, info)
        };
      }

      let requireManualUrlConfirm = Boolean(unpackOpts.requireManualUrlConfirm);
      if (unpackOpts.requireManualUrlConfirm === undefined) {
        requireManualUrlConfirm = Boolean(store.getState().settings.requireFirstCardUrlConfirm);
      }

      if ((info.trustedUrlCount > 0 || info.localCount > 0) && savedConsent !== 'approved' && savedConsent !== 'local_only') {
        if (requireManualUrlConfirm) {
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
      }

      const allowTrustedExternalUrls =
        savedConsent === 'approved' || (!requireManualUrlConfirm && savedConsent !== 'local_only');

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

      const existingTracks = await trackRepo.getTracksByChar(bindKey, bindName);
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
        const isLocalMetaOnlyItem = Boolean(
          !isUrlItem && !item.b64 && (item.sourceType === 'local_file' || item.originType === 'local')
        );

        if (isUrlItem) {
          if (!allowTrustedExternalUrls) continue;
          const cardCls = classifyCardShareAudioUrl(item.url);
          if (cardCls.tier !== 'trusted_platform' || !cardCls.allowedNow) {
            skippedBlockedInLoop++;
            continue;
          }
          candUrl = cardCls.normalizedUrl;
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
          fromEmbeddedCard: true,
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
      await settingsRepo.setArbitrarySetting(unpackStampKey, true);

      const totalStaticBlocked = Number(info.blockedUrlCount || 0) + Number(info.blockedB64Count || 0);
      if (importedCount > 0 || repairedCount > 0 || skippedBlockedInLoop > 0 || totalStaticBlocked > 0) {
        const blkCnt = Math.max(skippedBlockedInLoop, (!allowTrustedExternalUrls ? Number(info.blockedB64Count || 0) : totalStaticBlocked));
        const blkMsg = blkCnt > 0 ? `（已自动拦截剔除 ${blkCnt} 首非合规外链或伪造音频数据）` : '';
        if (notify) {
          if (importedCount > 0) {
            notify(`已载入 ${importedCount} 首随卡专属配乐（${bindName}）${blkMsg}`, 'success');
          } else if (blkCnt > 0) {
            notify(`🛡️ 已自动拦截随卡非白名单或不安全外链 ${blkCnt} 首`, 'warning');
          }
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

  return {
    resolveActiveSTCharacterEntry,
    findEmbeddedPackFromCardSources,
    getBundledInfo,
    inspectLocalTracksForExportPrompt,
    serializeTrackForExport,
    runAuthorCardPackPreflight,
    writeExtensionPackOnChar,
    bundleIntoCharacterCard,
    clearBundledCardData,
    bundleAndExportCharacterCard,
    checkAndUnpackEmbedded
  };
}
