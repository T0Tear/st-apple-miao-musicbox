/**
 * @module src/ui/views/cache-view
 * @layer UI Presentation (Layer 5)
 * @responsibility 缓存管理视图（物理去重计量总览、角色/全局双子栏、存储类型四态筛选、默认全收拢策略、
 *   5 处汇总级实心红色「🗑️ 删除本地导入」按钮与范围计算、孤儿角色卡迁移重绑与跳转作者编辑）
 * @dependencies ../../core/utils.js, ../../security/url-normalizer.js, ../../storage/tavern-disk-store.js,
 *   ../../storage/folder-repository.js, ../../integrations/st-context.js,
 *   ../theme/palettes.js, ../primitives/dom.js, ../primitives/controls.js, ./library-view.js
 * @publicExports buildCacheManagerData, getMatchedRoleCacheEntries, buildGlobalCacheCategoryGroups,
 *   computeDeleteLocalImportScopePayload, renderRoleCacheGroupsDom, renderGlobalCacheListDom, renderCacheManagerTabDom
 */

import { clampSettingNumber, formatBytes } from '../../core/utils.js?v=8.0.13';
import { normalizeAudioUrl } from '../../security/url-normalizer.js?v=8.0.13';
import {
  getPackTavernDiskPath,
  isUrlOriginTrack,
  isPackImportedTrack,
  isTrueLocalOriginalLinkTrack,
  isBrowserCachedUrlTrack,
  getLocalRefKeyForTrack,
  getSharedBlobKeyForTrack
} from '../../storage/tavern-disk-store.js?v=8.0.13';
import { getFoldersVisibleForScope } from '../../storage/folder-repository.js?v=8.0.13';
import {
  resolveLiveCharCardDisplayName,
  collectAliveCharKeySet
} from '../../integrations/st-context.js?v=8.0.13';
import { UI_ICONS } from '../theme/palettes.js?v=8.0.13';
import { el, svgEl } from '../primitives/dom.js?v=8.0.13';
import {
  createColorDot,
  createCategoryBadge,
  createConfirmBtn
} from '../primitives/controls.js?v=8.0.13';
import { getTrackSearchableCharNames } from './library-view.js?v=8.0.13';

export function buildCacheManagerData(state, diskStore) {
  const all = state.allTracksCache || [];
  const blobMap = state.blobSizeMap || {};
  const aliveCharKeys = collectAliveCharKeySet();
  const hasLoadedChars = aliveCharKeys.size > 0;

  const groupsMap = Object.create(null);
  let totalLocalOriginalBytes = 0;
  let totalLocalOriginalCount = 0;
  let totalPackImportBytes = 0;
  let totalPackImportCount = 0;
  let totalUrlTrackCount = 0;
  let totalBrowserCachedUrlBytes = 0;
  let totalBrowserCachedUrlCount = 0;
  let totalUncachedUrlCount = 0;

  let roleUrlCount = 0;
  let roleLocalCount = 0;
  let rolePackCount = 0;
  let globalUrlCount = 0;
  let globalLocalCount = 0;
  let globalPackCount = 0;

  // 先处理角色原始曲目再处理收藏至全局的副本，确保共享 URL 缓存与共享磁盘文件物理上只计一次体积
  const orderedAll = all.slice().sort((a, b) => {
    const aFav = Boolean(a && a.favOriginTrackId);
    const bFav = Boolean(b && b.favOriginTrackId);
    if (aFav !== bFav) return aFav ? 1 : -1;
    const aGlb = Boolean(a && a.charKey === '__GLOBAL__');
    const bGlb = Boolean(b && b.charKey === '__GLOBAL__');
    if (aGlb !== bGlb) return aGlb ? 1 : -1;
    return 0;
  });

  const accountedCachedUrls = new Set();
  const accountedSharedPackSources = new Set();
  const accountedSharedLocalSources = new Set();

  orderedAll.forEach((t) => {
    const key = t.charKey || '__GLOBAL__';
    const isGlobal = key === '__GLOBAL__';
    const label = isGlobal ? '🌐 全局音乐：通用' : resolveLiveCharCardDisplayName(key, t.charName);
    if (!groupsMap[key]) {
      const isOrphaned = Boolean(!isGlobal && hasLoadedChars && key.startsWith('char::') && !aliveCharKeys.has(key));
      groupsMap[key] = {
        key,
        label,
        isGlobal,
        isOrphaned,
        tracks: [],
        bytes: 0,
        cachedUrlCount: 0,
        urlCacheBytes: 0
      };
    }
    const g = groupsMap[key];
    const isUrl = isUrlOriginTrack(t);
    const isPackImp = !isUrl && isPackImportedTrack(t);
    const browserCachedUrl = Boolean(isUrl && isBrowserCachedUrlTrack(t));
    const uncachedUrl = Boolean(isUrl && !browserCachedUrl);
    const localOriginalRef = !isUrl && !isPackImp;

    const storageKind = isUrl ? 'url_browser' : isPackImp ? 'pack_import' : 'local_import';
    let bytes = 0;
    let rawCachedBytes = 0;
    let isSharedCacheDup = false;

    if (isUrl) {
      totalUrlTrackCount++;
      if (isGlobal) globalUrlCount++;
      else roleUrlCount++;
      if (browserCachedUrl) {
        const normU = normalizeAudioUrl(t.url || t.originalUrl || '');
        rawCachedBytes = Number(t.browserCacheBytes) || 0;
        g.cachedUrlCount++;
        g.urlCacheBytes += rawCachedBytes;
        if (normU && accountedCachedUrls.has(normU)) {
          isSharedCacheDup = true;
          bytes = 0;
        } else {
          if (normU) accountedCachedUrls.add(normU);
          bytes = rawCachedBytes;
          totalBrowserCachedUrlCount++;
          totalBrowserCachedUrlBytes += bytes;
        }
      } else {
        bytes = 0;
        totalUncachedUrlCount++;
      }
    } else if (isPackImp) {
      totalPackImportCount++;
      if (isGlobal) globalPackCount++;
      else rolePackCount++;
      const diskPath = getPackTavernDiskPath(t);
      const sbKey = getSharedBlobKeyForTrack(t);
      const packDedupKey = diskPath ? `disk::${diskPath}` : sbKey ? `blob::${sbKey}` : '';
      rawCachedBytes = Number(t.size) > 0 ? Number(t.size) : 0;
      if (packDedupKey && accountedSharedPackSources.has(packDedupKey)) {
        isSharedCacheDup = true;
        bytes = 0;
      } else {
        if (packDedupKey) accountedSharedPackSources.add(packDedupKey);
        bytes = rawCachedBytes;
        totalPackImportBytes += bytes;
      }
    } else {
      totalLocalOriginalCount++;
      if (isGlobal) globalLocalCount++;
      else roleLocalCount++;
      const locDiskPath = getPackTavernDiskPath(t);
      const locRefKey = getLocalRefKeyForTrack(t);
      const locDedupKey = locDiskPath ? `disk::${locDiskPath}` : locRefKey ? `loc::${locRefKey}` : '';
      const isMissing = diskStore ? diskStore.isLocalTrackMarkedMissing(t) : false;
      rawCachedBytes = locDiskPath && !isMissing && Number(t.size) > 0 ? Number(t.size) : 0;
      if (rawCachedBytes > 0 && locDedupKey && accountedSharedLocalSources.has(locDedupKey)) {
        isSharedCacheDup = true;
        bytes = 0;
      } else {
        if (rawCachedBytes > 0 && locDedupKey) accountedSharedLocalSources.add(locDedupKey);
        bytes = rawCachedBytes;
        totalLocalOriginalBytes += bytes;
      }
    }

    g.tracks.push({
      track: t,
      storageKind,
      isUrl,
      isPackImport: isPackImp,
      uncachedUrl,
      browserCachedUrl,
      localOriginalRef,
      bytes,
      rawCachedBytes,
      isSharedCacheDup,
      inIdb: Boolean(blobMap[getSharedBlobKeyForTrack(t)])
    });
    g.bytes += bytes;
  });

  const curCharKey = (state.currentChar && state.currentChar.key) || '';
  const roleGroups = Object.values(groupsMap)
    .filter((g) => !g.isGlobal)
    .sort((a, b) => {
      if (a.key === curCharKey) return -1;
      if (b.key === curCharKey) return 1;
      return b.bytes - a.bytes;
    });

  let roleTrackCount = 0;
  let roleTotalBytes = 0;
  roleGroups.forEach((rg) => {
    roleTrackCount += rg.tracks.length;
    roleTotalBytes += rg.bytes;
  });

  const globalGroup = groupsMap['__GLOBAL__'] || {
    key: '__GLOBAL__',
    label: '🌐 全局音乐：通用',
    isGlobal: true,
    tracks: [],
    bytes: 0,
    cachedUrlCount: 0,
    urlCacheBytes: 0
  };

  return {
    allCount: all.length,
    roleGroups,
    roleTrackCount,
    roleTotalBytes,
    roleUrlCount,
    roleLocalCount,
    rolePackCount,
    globalGroup,
    globalUrlCount,
    globalLocalCount,
    globalPackCount,
    totalUrlTrackCount,
    totalLocalOriginalBytes,
    totalLocalOriginalCount,
    totalPackImportBytes,
    totalPackImportCount,
    totalBrowserCachedUrlBytes,
    totalBrowserCachedUrlCount,
    totalUncachedUrlCount
  };
}

export function getMatchedRoleCacheEntries(state, roleGroups, getFolderMetaByIdForScope) {
  const rq = String(state.cacheCharSearch || '').trim().toLowerCase();
  const locFilter = state.cacheRoleStorageFilter || '__ALL__';
  const matchedEntries = [];

  (roleGroups || []).forEach((g) => {
    const locScopedTracks =
      locFilter === '__ALL__' ? g.tracks : g.tracks.filter((item) => item.storageKind === locFilter);
    if (locScopedTracks.length === 0) return;

    if (!rq) {
      matchedEntries.push({ group: g, visibleTracks: locScopedTracks });
      return;
    }

    const cardMatch =
      String(g.label || '').toLowerCase().includes(rq) ||
      String(g.key || '').replace(/^char::/, '').replace(/\.(png|json|webp)$/i, '').toLowerCase().includes(rq);

    const matchingTracks = locScopedTracks.filter((item) => {
      const t = item.track;
      const fMeta = getFolderMetaByIdForScope ? getFolderMetaByIdForScope(t.mood || 'default', g.key) : null;
      return (
        String(t.title || '').toLowerCase().includes(rq) ||
        String((fMeta && fMeta.label) || '').toLowerCase().includes(rq) ||
        getTrackSearchableCharNames(t).toLowerCase().includes(rq) ||
        String(g.label || '').toLowerCase().includes(rq)
      );
    });

    if (cardMatch || matchingTracks.length > 0) {
      matchedEntries.push({
        group: g,
        visibleTracks: cardMatch ? locScopedTracks : matchingTracks
      });
    }
  });

  return matchedEntries;
}

export function buildGlobalCacheCategoryGroups(state, globalGroup, libraryService, plotDirector) {
  if (!globalGroup || !Array.isArray(globalGroup.tracks) || globalGroup.tracks.length === 0) return [];
  const gq = String(state.cacheGlobalSearch || '').trim().toLowerCase();
  const locFilter = state.cacheGlobalStorageFilter || '__ALL__';
  const getFolderMeta = plotDirector ? plotDirector.getFolderMetaByIdForScope : null;

  const filtered = globalGroup.tracks.filter((item) => {
    const t = item.track;
    const rawMood = t.mood || 'default';
    const fMeta = getFolderMeta ? getFolderMeta(rawMood, '__GLOBAL__') : { label: '默认 / 日常' };
    if (locFilter !== '__ALL__' && item.storageKind !== locFilter) return false;
    if (!gq) return true;
    return (
      String(t.title || '').toLowerCase().includes(gq) ||
      String(fMeta.label || '').toLowerCase().includes(gq) ||
      getTrackSearchableCharNames(t).toLowerCase().includes(gq)
    );
  });

  if (filtered.length === 0) return [];

  const glbFolders = libraryService
    ? getFoldersVisibleForScope(
        libraryService.buildFoldersForScopeSync('__GLOBAL__'),
        '__GLOBAL__',
        state.charBoundFoldersMap || {},
        []
      )
    : [];
  const orderMap = Object.create(null);
  glbFolders.forEach((f, idx) => {
    if (f && f.id) orderMap[f.id] = idx;
  });

  const catMap = Object.create(null);
  filtered.forEach((item) => {
    const rawMood = item.track.mood || 'default';
    const fMeta = getFolderMeta ? getFolderMeta(rawMood, '__GLOBAL__') : { id: rawMood, label: '默认 / 日常', color: '#94a3b8' };
    const fid = fMeta.id || rawMood;
    if (!catMap[fid]) {
      catMap[fid] = {
        folderId: fid,
        expKey: `glbcat::${fid}`,
        label: fMeta.label || '默认 / 日常',
        color: fMeta.color || '#94a3b8',
        orderIdx: Object.prototype.hasOwnProperty.call(orderMap, fid) ? orderMap[fid] : 9999,
        tracks: [],
        bytes: 0,
        cachedUrlCount: 0,
        urlCacheBytes: 0
      };
    }
    catMap[fid].tracks.push(item);
    catMap[fid].bytes += Number(item.bytes) || 0;
    if (item.isUrl && item.browserCachedUrl) {
      catMap[fid].cachedUrlCount++;
      catMap[fid].urlCacheBytes += Number(item.rawCachedBytes) || Number(item.bytes) || 0;
    }
  });

  return Object.values(catMap).sort((a, b) => {
    if (a.orderIdx !== b.orderIdx) return a.orderIdx - b.orderIdx;
    return String(a.label).localeCompare(String(b.label), 'zh-CN');
  });
}

export function computeDeleteLocalImportScopePayload({
  delScope,
  targetCharKey,
  targetFolderId,
  allTracksNow,
  state,
  diskStore,
  plotDirector
}) {
  const getFolderMeta = plotDirector ? plotDirector.getFolderMetaByIdForScope : null;
  let matchedLocalTracks = [];
  let scopeLabel = '全部曲库';

  if (delScope === 'char' && targetCharKey) {
    const rq = String(state.cacheCharSearch || '').trim().toLowerCase();
    const cLabel = resolveLiveCharCardDisplayName(targetCharKey, '');
    scopeLabel = `角色「${cLabel}」`;
    const cardLocals = allTracksNow.filter(
      (t) => t && (t.charKey || '__GLOBAL__') === targetCharKey && isTrueLocalOriginalLinkTrack(t)
    );
    if (rq) {
      const cardNameMatches =
        String(cLabel).toLowerCase().includes(rq) ||
        String(targetCharKey).replace(/^char::/, '').replace(/\.(png|json|webp)$/i, '').toLowerCase().includes(rq);
      matchedLocalTracks = cardNameMatches
        ? cardLocals
        : cardLocals.filter((t) => {
            const fMeta = getFolderMeta ? getFolderMeta(t.mood || 'default', targetCharKey) : null;
            return (
              String(t.title || '').toLowerCase().includes(rq) ||
              String((fMeta && fMeta.label) || '').toLowerCase().includes(rq) ||
              getTrackSearchableCharNames(t).toLowerCase().includes(rq)
            );
          });
    } else {
      matchedLocalTracks = cardLocals;
    }
  } else if (delScope === 'role_all') {
    const rqAll = String(state.cacheCharSearch || '').trim().toLowerCase();
    scopeLabel = rqAll ? '角色缓存（当前搜索匹配范围）' : '角色缓存（全部角色）';
    const dSnap = buildCacheManagerData(state, diskStore);
    const matchedRoleEnts = getMatchedRoleCacheEntries(state, dSnap.roleGroups, getFolderMeta);
    const allowedRoleTrackIds = new Set();
    matchedRoleEnts.forEach((ent) => {
      (ent.visibleTracks || []).forEach((it) => {
        if (it && it.track && isTrueLocalOriginalLinkTrack(it.track)) {
          allowedRoleTrackIds.add(it.track.id);
        }
      });
    });
    matchedLocalTracks = allTracksNow.filter(
      (t) =>
        t &&
        (t.charKey || '__GLOBAL__') !== '__GLOBAL__' &&
        isTrueLocalOriginalLinkTrack(t) &&
        allowedRoleTrackIds.has(t.id)
    );
  } else if (delScope === 'global_all') {
    const gqAll = String(state.cacheGlobalSearch || '').trim().toLowerCase();
    scopeLabel = gqAll ? '全局缓存（当前搜索匹配范围）' : '全局缓存（全部全局曲目）';
    matchedLocalTracks = allTracksNow.filter((t) => {
      if (!t || (t.charKey || '__GLOBAL__') !== '__GLOBAL__' || !isTrueLocalOriginalLinkTrack(t)) return false;
      if (!gqAll) return true;
      const fMeta = getFolderMeta ? getFolderMeta(t.mood || 'default', '__GLOBAL__') : null;
      return (
        String(t.title || '').toLowerCase().includes(gqAll) ||
        String((fMeta && fMeta.label) || '').toLowerCase().includes(gqAll) ||
        getTrackSearchableCharNames(t).toLowerCase().includes(gqAll)
      );
    });
  } else if (delScope === 'global_cat' && targetFolderId) {
    const gq = String(state.cacheGlobalSearch || '').trim().toLowerCase();
    const catMeta = getFolderMeta ? getFolderMeta(targetFolderId, '__GLOBAL__') : null;
    scopeLabel = `全局音乐「${(catMeta && catMeta.label) || '该分类'}」`;
    matchedLocalTracks = allTracksNow.filter((t) => {
      if (!t || (t.charKey || '__GLOBAL__') !== '__GLOBAL__' || !isTrueLocalOriginalLinkTrack(t)) return false;
      const fMeta = getFolderMeta ? getFolderMeta(t.mood || 'default', '__GLOBAL__') : null;
      const fid = (fMeta && fMeta.id) || t.mood || 'default';
      if (fid !== targetFolderId) return false;
      if (!gq) return true;
      return (
        String(t.title || '').toLowerCase().includes(gq) ||
        String((fMeta && fMeta.label) || '').toLowerCase().includes(gq) ||
        getTrackSearchableCharNames(t).toLowerCase().includes(gq)
      );
    });
  } else {
    scopeLabel = '全部曲库（缓存总览）';
    matchedLocalTracks = allTracksNow.filter((t) => t && isTrueLocalOriginalLinkTrack(t));
  }

  const seenDiskPaths = new Set();
  let sumBytes = 0;
  matchedLocalTracks.forEach((t) => {
    const dp = getPackTavernDiskPath(t);
    const sz = Number(t.size) > 0 ? Number(t.size) : 0;
    if (dp) {
      if (!seenDiskPaths.has(dp)) {
        seenDiskPaths.add(dp);
        sumBytes += sz;
      }
    } else {
      sumBytes += sz;
    }
  });

  return {
    scopeLabel,
    trackIds: matchedLocalTracks.map((t) => t.id),
    count: matchedLocalTracks.length,
    totalBytes: sumBytes
  };
}

function renderCacheStorageFilterDropdownNode(state, isGlobal, totalCount, urlCount, localCount, packCount) {
  const ddKey = isGlobal ? 'cache-global-loc' : 'cache-role-loc';
  const actPick = isGlobal ? 'pick-cache-global-loc' : 'pick-cache-role-loc';
  const safePackCnt = Number(packCount) || 0;
  let curFilter = isGlobal ? state.cacheGlobalStorageFilter || '__ALL__' : state.cacheRoleStorageFilter || '__ALL__';
  if (!['__ALL__', 'url_browser', 'local_import', 'pack_import'].includes(curFilter)) {
    curFilter = '__ALL__';
  }
  const isOpen = state.openDropdownKey === ddKey;
  let trigLabel = `📍 全部 (${totalCount})`;
  if (curFilter === 'url_browser') trigLabel = `URL导入 (${urlCount})`;
  else if (curFilter === 'local_import') trigLabel = `本地导入 (${localCount})`;
  else if (curFilter === 'pack_import') trigLabel = `音乐包导入 (${safePackCnt})`;

  const options = [
    { key: '__ALL__', label: '📍 全部', count: totalCount },
    { key: 'url_browser', label: 'URL导入', count: urlCount },
    { key: 'local_import', label: '本地导入', count: localCount },
    { key: 'pack_import', label: '音乐包导入', count: safePackCnt }
  ];

  return el('div', { className: 'cdrop-wrap cache-cat-dd' }, [
    el(
      'button',
      {
        type: 'button',
        className: `cdrop-trig${isOpen ? ' open' : ''}${curFilter !== '__ALL__' ? ' active-val' : ''}`,
        dataset: { act: 'toggle-cdrop', dd: ddKey },
        title: '筛选：URL导入 / 本地导入 / 音乐包导入'
      },
      [
        el('span', { className: 'cdrop-lbl' }, [el('span', { className: 'cdrop-txt' }, trigLabel)]),
        el('span', { className: 'cdrop-arrow' }, isOpen ? '▴' : '▾')
      ]
    ),
    isOpen
      ? el(
          'div',
          { className: 'cdrop-menu align-right', style: { minWidth: '172px' } },
          options.map((opt) => {
            const isSel = curFilter === opt.key;
            return el(
              'button',
              {
                type: 'button',
                className: `cdrop-item${isSel ? ' active' : ''}`,
                dataset: { act: actPick, sfilter: opt.key }
              },
              [
                el('span', { className: 'cdrop-lbl' }, [el('span', { className: 'cdrop-txt' }, opt.label)]),
                el(
                  'span',
                  { style: { fontSize: '11px', color: isSel ? 'var(--accent-fg)' : 'var(--muted)', flexShrink: '0' } },
                  `${opt.count}${isSel ? ' ✓' : ''}`
                )
              ]
            );
          })
        )
      : null
  ]);
}

function renderCacheTrackRowNode(item, scopeKey, state, diskStore, plotDirector) {
  const t = item.track;
  const fMeta = plotDirector
    ? plotDirector.getFolderMetaByIdForScope(t.mood || 'default', scopeKey)
    : { label: '默认 / 日常', color: '#94a3b8' };
  const pctSuffix =
    item.browserCachedUrl && t.browserCachePct && Number(t.browserCachePct) < 96
      ? ` · 已缓冲${Number(t.browserCachePct)}%`
      : '';

  let storageBadgeNode;
  let actionBtnNode = null;

  if (item.isUrl) {
    if (item.browserCachedUrl) {
      storageBadgeNode = item.isSharedCacheDup
        ? el('span', { className: 'tag disk', title: '与原歌曲共享同一份 URL浏览器缓存，不重复占用手机内存' }, '🌐 URL浏览器缓存 · 共享缓存 (0 B 额外占用)')
        : el('span', { className: 'tag disk', title: '储存位置：URL浏览器缓存（缓存在浏览器内，不写入酒馆目录）' }, `🌐 URL浏览器缓存 · ${formatBytes(item.bytes)}${pctSuffix}`);
      actionBtnNode = createConfirmBtn({
        cfmKey: `purgeoff:${t.id}`,
        confirmingKey: state.confirmingKey,
        normalAct: 'purge-single-offline-only',
        extraDataset: { id: t.id },
        normalLabel: '🧹 清浏览器缓存',
        confirmLabel: '⚠️ 确认清缓存',
        btnClass: 'btn',
        style: { height: '24px', padding: '0 8px' }
      });
    } else {
      storageBadgeNode = el(
        'span',
        { className: 'tag url', title: '储存位置：URL导入（首次播放自动缓存在浏览器内，不写入酒馆目录）' },
        '🔗 URL导入（待缓存 · 0 B）'
      );
    }
  } else if (item.isPackImport) {
    const dispSize = formatBytes(item.rawCachedBytes || item.bytes);
    storageBadgeNode = item.isSharedCacheDup
      ? el('span', { className: 'tag pack-imp', title: '与原歌曲共享同一份音乐包源文件，不重复占用内存' }, `📦 音乐包导入 · 共享源文件（原文件 ${dispSize}，0 B 额外占用）`)
      : el('span', { className: 'tag pack-imp', title: '随音乐包或角色卡直接导入保存的歌曲源文件' }, `📦 音乐包导入 · ${dispSize}`);
    actionBtnNode = el(
      'button',
      {
        type: 'button',
        className: 'btn',
        style: { height: '24px', padding: '0 8px' },
        dataset: { act: 'jump-pack-track-author-edit', id: t.id },
        title: '自动跳转到作者模式的该曲目编辑栏，方便编辑或删除'
      },
      '🛠️ 跳转作者编辑'
    );
  } else {
    const dispLocSize = formatBytes(item.rawCachedBytes || item.bytes || Number(t.size) || 0);
    const isMissing = diskStore ? diskStore.isLocalTrackMarkedMissing(t) : false;
    const hasDiskCopy = Boolean(getPackTavernDiskPath(t)) && !isMissing;
    storageBadgeNode = !hasDiskCopy
      ? el(
          'button',
          {
            type: 'button',
            className: 'tag local-missing',
            style: { cursor: 'pointer' },
            dataset: { act: 'replace-edit-local-file', id: t.id, role: 'local-missing-badge' },
            title: '该本地曲目尚未存入酒馆 user/files/ 目录；回原导入浏览器打开一次可自动补传，或直接点击此处补选音频文件即可永久修复'
          },
          '⚠️ 本地文件不存在 · 点此补选'
        )
      : item.isSharedCacheDup
      ? el('span', { className: 'tag local-ref', title: '与原歌曲共享同一份酒馆目录 user/files/ 音频文件，不重复占用空间' }, `📱 本地导入 · 共享源文件（原文件 ${dispLocSize}，0 B 额外占用）`)
      : el('span', { className: 'tag local-ref', title: '储存位置：酒馆本地文件目录 user/files/（不占用手机浏览器数据库缓存）' }, `📱 本地导入 · ${dispLocSize}`);
    actionBtnNode = el(
      'button',
      {
        type: 'button',
        className: 'btn',
        style: { height: '24px', padding: '0 8px' },
        dataset: { act: 'jump-pack-track-author-edit', id: t.id },
        title: '跳转到作者模式的该曲目编辑栏，可更换本地音频或删除并清理酒馆目录对应文件'
      },
      '🛠️ 跳转作者编辑'
    );
  }

  const catBadgeNode = createCategoryBadge(fMeta.label, fMeta.color);
  const fromCardBadgeNode =
    scopeKey === '__GLOBAL__' && state.authorMode && t.favFromCharName
      ? el(
          'span',
          {
            className: 'tag',
            style: { background: 'var(--accent-soft)', color: 'var(--accent-fg)', border: '1px solid var(--border)' }
          },
          `🃏 出自：${t.favFromCharName}`
        )
      : null;

  return el(
    'div',
    {
      dataset: { role: 'cache-track-row' },
      style: {
        fontSize: '11.5px',
        padding: '7px 9px',
        borderRadius: '8px',
        background: 'transparent',
        border: '1px solid var(--border)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'stretch',
        gap: '5px'
      }
    },
    [
      el('div', { dataset: { role: 'cache-track-title-row' }, style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } }, [
        el('div', { style: { fontWeight: '700', fontSize: '12px', color: 'var(--fg)', lineHeight: '1.38', wordBreak: 'break-word', flex: '1', minWidth: '0' } }, t.title || '未命名曲目'),
        actionBtnNode
          ? el('div', { dataset: { role: 'cache-track-title-actions' }, style: { display: 'flex', alignItems: 'center', flexShrink: '0', marginLeft: 'auto' } }, [actionBtnNode])
          : null
      ]),
      el('div', { dataset: { role: 'cache-track-tags-row' }, style: { display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' } }, [
        storageBadgeNode,
        catBadgeNode,
        fromCardBadgeNode
      ])
    ]
  );
}

export function renderRoleCacheGroupsDom(roleGroups, ctx) {
  const { state, diskStore, plotDirector } = ctx;
  if (!roleGroups || roleGroups.length === 0) {
    return [el('div', { className: 'empty' }, '当前暂无任何角色音乐或缓存记录。')];
  }

  const rq = String(state.cacheCharSearch || '').trim().toLowerCase();
  const hasCatFilter = Boolean(state.cacheRoleStorageFilter && state.cacheRoleStorageFilter !== '__ALL__');
  const matchedEntries = getMatchedRoleCacheEntries(
    state,
    roleGroups,
    plotDirector ? plotDirector.getFolderMetaByIdForScope : null
  );

  if (matchedEntries.length === 0) {
    return [
      el('div', { className: 'empty' }, [
        '未在角色缓存中找到匹配的歌曲。',
        el('br'),
        el('button', { type: 'button', className: 'btn', style: { marginTop: '6px' }, dataset: { act: 'clear-cache-role-search' } }, '重置搜索与位置筛选')
      ])
    ];
  }

  return matchedEntries.map((entry) => {
    const g = entry.group;
    const visTracks = entry.visibleTracks;
    const isOpen = Boolean(state.expandedCacheGroups && state.expandedCacheGroups[g.key] === true);
    const countBadgeText =
      (rq || hasCatFilter) && visTracks.length < g.tracks.length
        ? `匹配 ${visTracks.length} / ${g.tracks.length} 首 · ${formatBytes(g.bytes)}`
        : `${g.tracks.length} 首 · ${formatBytes(g.bytes)}`;

    const actionButtons = [];
    if (g.isOrphaned) {
      if (state.currentChar && state.currentChar.isCharacter && state.currentChar.key !== g.key) {
        actionButtons.push(
          createConfirmBtn({
            cfmKey: `rebindchar:${g.key}`,
            confirmingKey: state.confirmingKey,
            normalAct: 'cache-rebind-orphan-char',
            extraDataset: { ckey: g.key },
            normalLabel: '🔗 迁移至当前角色',
            confirmLabel: '⚠️ 确认迁移',
            btnClass: 'btn',
            style: { height: '25px', padding: '0 8px' }
          })
        );
      }
      actionButtons.push(
        createConfirmBtn({
          cfmKey: `delorphan:${g.key}`,
          confirmingKey: state.confirmingKey,
          normalAct: 'cache-del-orphan-char',
          extraDataset: { ckey: g.key },
          normalLabel: '🗑️ 删歌单与缓存',
          confirmLabel: '⚠️ 确认彻删',
          btnClass: 'btn danger',
          style: { height: '25px', padding: '0 8px' }
        })
      );
    }

    if (state.cacheRoleStorageFilter === 'local_import') {
      actionButtons.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn danger-solid',
            style: { height: '25px', padding: '0 8px' },
            dataset: { act: 'ask-delete-local-import', delScope: 'char', ckey: g.key }
          },
          '🗑️ 删除本地导入'
        )
      );
    }

    if (Number(g.urlCacheBytes) > 0) {
      actionButtons.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn cache-clear-grp-btn',
            dataset: {
              act: 'ask-clear-cache-group',
              clearKind: 'role_char',
              ckey: g.key,
              glabel: g.label,
              ccount: String(g.cachedUrlCount || 0),
              cbytes: String(g.urlCacheBytes || 0)
            },
            title: `清空角色「${g.label}」的 URL 浏览器离线缓存（保留歌单链接）`
          },
          [svgEl(UI_ICONS.trash), el('span', null, '清空')]
        )
      );
    }

    const isCurChar = Boolean(state.currentChar && state.currentChar.isCharacter && state.currentChar.key === g.key);
    return el('div', { className: 'cache-group-card' }, [
      el(
        'div',
        {
          className: 'cache-group-hd'
        },
        [
          el(
            'div',
            {
              style: { minWidth: '0', flex: '1', cursor: 'pointer' },
              dataset: { act: 'toggle-cache-group', ckey: g.key }
            },
            [
              el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } }, [
                el('span', { style: { fontWeight: '700', fontSize: '12.6px', wordBreak: 'break-word' } }, `👤 ${g.label}`),
                isCurChar ? el('span', { className: 'tag-pill accent' }, '当前角色') : null,
                g.isOrphaned
                  ? el(
                      'span',
                      {
                        className: 'tag-pill warn',
                        title: '当前酒馆角色列表中未找到同名头像（可能是角色改名或尚未导入该卡），歌单已安全保留'
                      },
                      '⚠️ 未匹配角色卡'
                    )
                  : null
              ]),
              el('div', { style: { fontSize: '11px', color: 'var(--muted)', marginTop: '2px' } }, `共 ${countBadgeText}`)
            ]
          ),
          el('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', flexShrink: '0', flexWrap: 'wrap', justifyContent: 'flex-end' } }, [
            ...(isOpen && actionButtons.length > 0 ? actionButtons : []),
            el(
              'span',
              {
                className: 'cache-group-chev',
                style: { cursor: 'pointer' },
                dataset: { act: 'toggle-cache-group', ckey: g.key }
              },
              [svgEl(isOpen ? UI_ICONS.chevUp : UI_ICONS.chevDown)]
            )
          ])
        ]
      ),
      isOpen
        ? el(
            'div',
            { className: 'cache-group-body' },
            visTracks.map((item) => renderCacheTrackRowNode(item, g.key, state, diskStore, plotDirector))
          )
        : null
    ]);
  });
}

export function renderGlobalCacheListDom(globalGroup, ctx) {
  const { state, libraryService, diskStore, plotDirector } = ctx;
  if (!globalGroup || globalGroup.tracks.length === 0) {
    return [el('div', { className: 'empty' }, '当前暂无任何全局音乐：通用或缓存记录。')];
  }

  const catGroups = buildGlobalCacheCategoryGroups(state, globalGroup, libraryService, plotDirector);
  if (catGroups.length === 0) {
    return [
      el('div', { className: 'empty' }, [
        '未在全局缓存中找到匹配的歌曲。',
        el('br'),
        el('button', { type: 'button', className: 'btn', style: { marginTop: '6px' }, dataset: { act: 'clear-cache-global-search' } }, '重置搜索与位置筛选')
      ])
    ];
  }

  return catGroups.map((cg) => {
    const isOpen = Boolean(state.expandedCacheGroups && state.expandedCacheGroups[cg.expKey] === true);
    const actionButtons = [];
    if (state.cacheGlobalStorageFilter === 'local_import') {
      actionButtons.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn danger-solid',
            style: { height: '25px', padding: '0 8px' },
            dataset: { act: 'ask-delete-local-import', delScope: 'global_cat', fid: cg.folderId }
          },
          '🗑️ 删除本地导入'
        )
      );
    }
    if (Number(cg.urlCacheBytes) > 0) {
      actionButtons.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn cache-clear-grp-btn',
            dataset: {
              act: 'ask-clear-cache-group',
              clearKind: 'global_cat',
              fid: cg.folderId,
              glabel: cg.label,
              ccount: String(cg.cachedUrlCount || 0),
              cbytes: String(cg.urlCacheBytes || 0)
            },
            title: `清空全局分类「${cg.label}」的 URL 浏览器离线缓存（保留歌单链接）`
          },
          [svgEl(UI_ICONS.trash), el('span', null, '清空')]
        )
      );
    }

    return el('div', { className: 'cache-group-card' }, [
      el(
        'div',
        {
          className: 'cache-group-hd'
        },
        [
          el(
            'div',
            {
              style: { minWidth: '0', flex: '1', cursor: 'pointer' },
              dataset: { act: 'toggle-cache-group', ckey: cg.expKey }
            },
            [
              el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } }, [
                createColorDot(cg.color),
                el('span', { style: { fontWeight: '700', fontSize: '12.6px', wordBreak: 'break-word' } }, cg.label)
              ]),
              el('div', { style: { fontSize: '11px', color: 'var(--muted)', marginTop: '2px' } }, `共 ${cg.tracks.length} 首 · ${formatBytes(cg.bytes)}`)
            ]
          ),
          el('div', { style: { display: 'inline-flex', alignItems: 'center', gap: '5px', flexShrink: '0', flexWrap: 'wrap', justifyContent: 'flex-end' } }, [
            ...(isOpen && actionButtons.length > 0 ? actionButtons : []),
            el(
              'span',
              {
                className: 'cache-group-chev',
                style: { cursor: 'pointer' },
                dataset: { act: 'toggle-cache-group', ckey: cg.expKey }
              },
              [svgEl(isOpen ? UI_ICONS.chevUp : UI_ICONS.chevDown)]
            )
          ])
        ]
      ),
      isOpen
        ? el(
            'div',
            { className: 'cache-group-body' },
            cg.tracks.map((item) => renderCacheTrackRowNode(item, '__GLOBAL__', state, diskStore, plotDirector))
          )
        : null
    ]);
  });
}

export function renderCacheManagerTabDom(ctx) {
  const { state, libraryService, diskStore, plotDirector } = ctx;
  const d = buildCacheManagerData(state, diskStore);
  const isGlobalSub = state.cacheSubTab === 'global';
  const getFolderMeta = plotDirector ? plotDirector.getFolderMetaByIdForScope : null;

  const matchedRoleEntries = getMatchedRoleCacheEntries(state, d.roleGroups, getFolderMeta);
  const glbCatGroups = buildGlobalCacheCategoryGroups(state, d.globalGroup, libraryService, plotDirector);

  const isOvOpen = Boolean(state.cacheOverviewDetailOpen);
  const settings = state.settings || {};
  const maxCapMb = clampSettingNumber(settings.maxUrlBrowserCacheMb, 20, 4096, 200, true);
  const purgeDays = clampSettingNumber(settings.autoPurgeUrlCacheDays, 1, 3650, 15, true);

  const activeSearchLocFilter = isGlobalSub
    ? state.cacheGlobalStorageFilter || '__ALL__'
    : state.cacheRoleStorageFilter || '__ALL__';
  const showDeleteLocalImportInOverview = activeSearchLocFilter === 'local_import';

  const overviewSecNode = el('div', { className: 'sec' }, [
    el(
      'div',
      { className: 'sec-fold-hd', dataset: { act: 'toggle-cache-overview-detail' }, title: '点击展开或收起完整存储说明' },
      [
        el('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } }, [
          el('span', null, '📊 音乐存储与缓存总览'),
          el('span', { className: 'tag disk' }, `共 ${d.allCount} 首`)
        ]),
        el(
          'span',
          { style: { display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', fontWeight: '500', color: 'var(--muted)' } },
          [isOvOpen ? '收起说明 ' : '展开说明 ', svgEl(isOvOpen ? UI_ICONS.chevUp : UI_ICONS.chevDown)]
        )
      ]
    ),
    el(
      'div',
      {
        dataset: { role: 'cache-overview-compact' },
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: '4px',
          fontSize: '11.5px',
          color: 'var(--fg)',
          padding: '6px 8px',
          borderRadius: '8px',
          border: '1px solid var(--border)'
        }
      },
      [
        el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
          el('span', null, ['🌐 ', el('b', null, 'URL导入'), '：共 ', el('b', null, String(d.totalUrlTrackCount)), ` 首（已缓存 ${d.totalBrowserCachedUrlCount} 首）`]),
          el('span', { className: 'tag disk' }, formatBytes(d.totalBrowserCachedUrlBytes))
        ]),
        el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
          el('span', null, ['📱 ', el('b', null, '本地导入'), '：共 ', el('b', null, String(d.totalLocalOriginalCount)), ' 首（酒馆目录）']),
          el('span', { className: 'tag local-ref' }, formatBytes(d.totalLocalOriginalBytes))
        ]),
        el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, [
          el('span', null, ['📦 ', el('b', null, '音乐包导入'), '：共 ', el('b', null, String(d.totalPackImportCount)), ' 首（酒馆目录）']),
          el('span', { className: 'tag pack-imp' }, formatBytes(d.totalPackImportBytes))
        ])
      ]
    ),
    isOvOpen
      ? el(
          'div',
          {
            className: 'sec-desc',
            dataset: { role: 'cache-overview-full-desc' },
            style: { padding: '7px 9px', borderRadius: '8px', border: '1px dashed var(--border)' }
          },
          [
            '• ',
            el('b', null, '🌐 URL导入（URL浏览器缓存）'),
            '：共 ',
            el('b', null, String(d.totalUrlTrackCount)),
            ' 首（独立已缓存 ',
            el('b', null, String(d.totalBrowserCachedUrlCount)),
            ' 首 · 共占 ',
            el('b', null, formatBytes(d.totalBrowserCachedUrlBytes)),
            '，从角色音乐收藏至全局音乐的，共享同一份缓存不重复占内存；',
            settings.enableAutoPurgeUrlCache !== false
              ? ['超过 ', el('b', null, `${purgeDays} 天`), '未播放自动清除浏览器缓存释放空间，只清缓存不会删歌，可放心清理，也可在设置内修改清理天数']
              : '超期自动清缓存已关闭，可在设置内开启并修改清理天数',
            settings.enableUrlCacheCap !== false
              ? ['；浏览器缓存容量上限 ', el('b', null, `${maxCapMb} MB`), '，超出时自动释放最早听过的旧歌缓存，绝不删歌单']
              : null,
            '）。',
            el('br'),
            '• ',
            el('b', null, '📱 本地导入（酒馆目录存储）'),
            '：共 ',
            el('b', null, String(d.totalLocalOriginalCount)),
            ' 首（共占酒馆目录 ',
            el('b', null, formatBytes(d.totalLocalOriginalBytes)),
            '，导入时直接存入酒馆 ',
            el('code', null, 'user/files/'),
            ' 目录，不占用手机浏览器数据库缓存，刷新网页或清理手机本地临时文件后依然可正常播放与打包；可点击曲目右侧跳转按键前往作者模式更换音频或删除并同步清理酒馆目录文件）。',
            el('br'),
            '• ',
            el('b', null, '📦 音乐包导入（酒馆目录存储）'),
            '：共 ',
            el('b', null, String(d.totalPackImportCount)),
            ' 首（共占酒馆目录 ',
            el('b', null, formatBytes(d.totalPackImportBytes)),
            '，随音乐包或角色卡嵌入导入的歌曲源文件同样保存在酒馆 ',
            el('code', null, 'user/files/'),
            ' 目录中，不占浏览器数据库；统一在作者模式删除并同步清理对应文件，可点击曲目右侧跳转按键直达编辑栏）。'
          ]
        )
      : null,
    el('div', { style: { display: 'flex', gap: '7px', flexWrap: 'wrap' } }, [
      createConfirmBtn({
        cfmKey: 'clearurlcache',
        confirmingKey: state.confirmingKey,
        normalAct: 'clear-url-caches-only',
        normalLabel: '🧹 仅清空外链浏览器缓存 (保留歌单)',
        confirmLabel: '⚠️ 确认仅清缓存',
        btnClass: 'btn',
        style: {
          flex: '1 1 220px',
          minHeight: '34px',
          height: 'auto',
          padding: '6px 12px',
          whiteSpace: 'normal',
          lineHeight: '1.3'
        }
      }),
      showDeleteLocalImportInOverview
        ? el(
            'button',
            {
              type: 'button',
              className: 'btn danger-solid',
              style: { flex: '1 1 160px' },
              dataset: { act: 'ask-delete-local-import', delScope: 'overview' }
            },
            '🗑️ 删除本地导入'
          )
        : null
    ])
  ]);

  const subTabSwitcherNode = el('div', { className: 'lib-group scope-grp', style: { width: '100%' }, title: '并排切换查看角色缓存与全局缓存' }, [
    el(
      'button',
      {
        type: 'button',
        className: `gbtn${!isGlobalSub ? ' active' : ''}`,
        style: { height: '30px' },
        dataset: { act: 'switch-cache-subtab', sub: 'role' }
      },
      ['👤 ', el('span', null, '角色缓存')]
    ),
    el(
      'button',
      {
        type: 'button',
        className: `gbtn${isGlobalSub ? ' active' : ''}`,
        style: { height: '30px' },
        dataset: { act: 'switch-cache-subtab', sub: 'global' }
      },
      ['🌐 ', el('span', null, '全局缓存')]
    )
  ]);

  // 去掉底下重复标题的外框，将「搜索框 + 筛选按键 + 展开/折叠」并排做在同一行，按钮纯文字「展开/折叠」不带符号
  const subToolbarNode = !isGlobalSub
    ? el('div', { className: 'cache-toolbar-row' }, [
        el('div', { className: 'search-bar', dataset: { role: 'cache-role-search-bar' } }, [
          el('span', { style: { color: 'var(--muted)', display: 'inline-flex' } }, [svgEl(UI_ICONS.search)]),
          el('input', {
            className: 'search-inp',
            dataset: { role: 'cache-role-search' },
            placeholder: '搜索角色名或曲目…',
            value: state.cacheCharSearch || ''
          }),
          state.cacheCharSearch
            ? el('button', { type: 'button', className: 'btn', style: { height: '22px', minWidth: '22px', padding: '0 5px' }, dataset: { act: 'clear-cache-role-search' } }, '✕')
            : null
        ]),
        renderCacheStorageFilterDropdownNode(state, false, d.roleTrackCount, d.roleUrlCount, d.roleLocalCount, d.rolePackCount),
        el(
          'button',
          {
            type: 'button',
            className: 'btn cache-fold-btn',
            dataset: { role: 'btn-toggle-all-role-cache', act: 'toggle-all-role-cache' }
          },
          '展开/折叠'
        )
      ])
    : el('div', { className: 'cache-toolbar-row' }, [
        el('div', { className: 'search-bar', dataset: { role: 'cache-global-search-bar' } }, [
          el('span', { style: { color: 'var(--muted)', display: 'inline-flex' } }, [svgEl(UI_ICONS.search)]),
          el('input', {
            className: 'search-inp',
            dataset: { role: 'cache-global-search' },
            placeholder: '搜索全局分类或曲目…',
            value: state.cacheGlobalSearch || ''
          }),
          state.cacheGlobalSearch
            ? el('button', { type: 'button', className: 'btn', style: { height: '22px', minWidth: '22px', padding: '0 5px' }, dataset: { act: 'clear-cache-global-search' } }, '✕')
            : null
        ]),
        renderCacheStorageFilterDropdownNode(state, true, d.globalGroup.tracks.length, d.globalUrlCount, d.globalLocalCount, d.globalPackCount),
        el(
          'button',
          {
            type: 'button',
            className: 'btn cache-fold-btn',
            dataset: { role: 'btn-toggle-all-global-cache', act: 'toggle-all-global-cache' }
          },
          '展开/折叠'
        )
      ]);

  const subBatchLocalDeleteRow = !isGlobalSub
    ? (state.cacheRoleStorageFilter === 'local_import'
        ? el('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn danger-solid',
                style: { height: '27px', padding: '0 10px' },
                dataset: { act: 'ask-delete-local-import', delScope: 'role_all' }
              },
              '🗑️ 删除全部角色本地导入'
            )
          ])
        : null)
    : (state.cacheGlobalStorageFilter === 'local_import'
        ? el('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn danger-solid',
                style: { height: '27px', padding: '0 10px' },
                dataset: { act: 'ask-delete-local-import', delScope: 'global_all' }
              },
              '🗑️ 删除全局本地导入'
            )
          ])
        : null);

  const subGroupsListNode = !isGlobalSub
    ? el(
        'div',
        { dataset: { role: 'cache-role-wrap' }, style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        renderRoleCacheGroupsDom(d.roleGroups, ctx)
      )
    : el(
        'div',
        { dataset: { role: 'cache-global-wrap' }, style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        renderGlobalCacheListDom(d.globalGroup, ctx)
      );

  return [overviewSecNode, subTabSwitcherNode, subToolbarNode, subBatchLocalDeleteRow, subGroupsListNode];
}
