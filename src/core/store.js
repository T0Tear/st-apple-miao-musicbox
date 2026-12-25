/**
 * @module src/core/store
 * @layer Foundation (Layer 1)
 * @responsibility 细粒度响应式状态容器，支持按 selector 切片精准订阅与批量状态合并，替代全量 innerHTML 刷新
 * @dependencies ./constants.js
 * @publicExports createAppStore, createInitialAppState
 */

import { buildFactoryDefaultSettings } from './constants.js?v=1.2.17';

export function createInitialAppState(initialCharInfo) {
  return {
    settings: buildFactoryDefaultSettings(),
    currentChar: initialCharInfo || { key: '__GLOBAL__', name: '酒馆大厅 (全局通用库)', avatar: '', isCharacter: false },
    viewScopeKey: null,            // 仅控制曲库界面当前浏览页签 (null = 角色音乐列表, '__GLOBAL__' = 全局音乐列表)
    activePlayScopeKey: null,      // 控制当前实际播放池归属 (null = 当前角色/回退规则, '__GLOBAL__' = 用户主动点播全局曲库)
    inspectCharOverride: null,     // 从缓存页跳转检视非当前聊天角色时的覆盖角色信息
    selectedFolderFilter: '__ALL__',
    searchQuery: '',
    searchMode: 'all',             // 'all' | 'title' | 'char' | 'category' | 'tag'
    cacheSubTab: 'role',           // 'role' | 'global'
    cacheCharSearch: '',
    cacheGlobalSearch: '',
    cacheRoleStorageFilter: '__ALL__',
    cacheGlobalStorageFilter: '__ALL__',
    openDropdownKey: '',
    hasPreResetSnapshot: false,
    allFolders: [],
    charBoundFoldersMap: {},
    scopedBuiltinOverridesMap: {},
    deletedBuiltinsMap: {},
    customFoldersRaw: [],
    tracks: [],
    allTracksCache: [],
    blobSizeMap: {},
    bundledInfoCache: null,
    pendingCardPackConsent: null,
    cardConfirmDontAskAgain: false,
    currentTrack: null,
    isPlaying: false,
    isTtsSpeaking: false,
    duckFactor: 1.0,
    activeTab: 'library',          // 'library' | 'plot' (设置) | 'cache' | 'pack'
    modalOpen: false,
    miniOpen: false,
    // 统一子弹窗状态（同时兼容细粒度弹窗类型：'reset_confirm' | 'export_format' | 'pack_check' | 'local_embed' | 'delete_local' | 'play_fail_diag'）
    activeSubModal: null,
    packModalUrlHelpOpen: false,
    bundledCardsPanelOpen: false,
    bundledCardsScanLoading: false,
    bundledCardsScanProgress: '',
    bundledCardsList: [],
    scrollPositions: {},
    editingTrackId: null,
    editUrlTipOpenId: null,
    downloadingTrackId: null,
    urlLoadingProgress: {},        // 外链音频实时加载进度映射 { [trackId]: 1..100 }（加载完毕后自动消失）
    urlImportFailures: [],         // 个人 URL 导入未通过校验的明细列表 [{ lineNum, title, rawUrl, host, reason }]
    urlTrackFailureReasons: {},    // 已导入 URL 歌曲播放/拉取失败的具体原因映射 { [trackId]: reasonText }
    urlDrawerOpen: false,
    urlGuideOpen: false,
    urlNewFolderOpen: false,
    urlDraftTitle: '',
    urlDraftMood: 'auto',
    urlDraftText: '',
    folderDrawerOpen: false,
    editingFolderId: null,
    folderDraftLabel: '',
    folderDraftColor: '#a78bfa',
    folderDraftKeywords: '',
    authorMode: false,
    confirmingKey: '',
    confirmingAt: 0,
    exportingCard: false,
    cacheOverviewDetailOpen: false,
    expandedCacheGroups: {},
    expandedSettingSecs: {},
    keyboardCompactActive: false,  // 移动端输入法弹起时的紧凑避让标记
    extUpdateStatus: {
      checking: false,
      updating: false,
      checkedAt: 0,
      isGitRepo: false,
      canApiUpdate: false,
      hasUpdate: false,
      updatedNeedReload: false,
      extensionName: '',
      isGlobal: false,
      branch: '',
      localCommit: '',
      remoteCommit: '',
      remoteVersion: '',
      remoteUrl: '',
      statusType: 'idle',
      message: '尚未检测插件更新'
    },
    lastKnownMsgCount: 0
  };
}

function shallowEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(b, k) || !Object.is(a[k], b[k])) {
      return false;
    }
  }
  return true;
}

export function createAppStore(initialCharInfo) {
  let state = createInitialAppState(initialCharInfo);
  const subscribers = new Set();
  let batchDepth = 0;
  let pendingNotify = false;
  let lastActionTag = '';
  let disposed = false;

  function getState() {
    return state;
  }

  function flushNotifications(prevSnapshot, actionTag) {
    if (disposed) return;
    const snapSubs = Array.from(subscribers);
    for (let i = 0; i < snapSubs.length; i++) {
      const sub = snapSubs[i];
      try {
        if (sub.selector) {
          const nextSlice = sub.selector(state);
          if (!shallowEqual(sub.lastSlice, nextSlice)) {
            const prevSlice = sub.lastSlice;
            sub.lastSlice = nextSlice;
            sub.listener(nextSlice, prevSlice, state, actionTag);
          }
        } else {
          sub.listener(state, prevSnapshot, actionTag);
        }
      } catch (err) {
        console.error('[苹果喵音乐盒] Store subscriber error:', err);
      }
    }
  }

  function setState(patchOrFn, actionTag = '') {
    if (disposed) return state;
    const prev = state;
    const patch = typeof patchOrFn === 'function' ? patchOrFn(state) : patchOrFn;
    if (!patch || typeof patch !== 'object') return state;
    state = Object.assign({}, state, patch);
    lastActionTag = actionTag || lastActionTag;
    if (batchDepth > 0) {
      pendingNotify = true;
    } else {
      flushNotifications(prev, actionTag);
    }
    return state;
  }

  function updateSettings(settingsPatch, actionTag = 'settings') {
    return setState((cur) => ({
      settings: Object.assign({}, cur.settings, settingsPatch)
    }), actionTag);
  }

  function batch(fn, actionTag = 'batch') {
    const prev = state;
    batchDepth++;
    try {
      fn();
    } finally {
      batchDepth = Math.max(0, batchDepth - 1);
      if (batchDepth === 0 && pendingNotify) {
        pendingNotify = false;
        flushNotifications(prev, actionTag || lastActionTag);
        lastActionTag = '';
      }
    }
  }

  function subscribe(selectorOrListener, maybeListener) {
    if (disposed) return () => {};
    const hasSelector = typeof maybeListener === 'function';
    const sub = {
      selector: hasSelector ? selectorOrListener : null,
      listener: hasSelector ? maybeListener : selectorOrListener,
      lastSlice: hasSelector ? selectorOrListener(state) : undefined
    };
    if (typeof sub.listener !== 'function') return () => {};
    subscribers.add(sub);
    return function unsubscribe() {
      subscribers.delete(sub);
    };
  }

  function destroy() {
    disposed = true;
    subscribers.clear();
  }

  return {
    getState,
    setState,
    updateSettings,
    batch,
    subscribe,
    subscriberCount: () => subscribers.size,
    destroy
  };
}
