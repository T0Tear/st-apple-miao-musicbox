/**
 * @module index
 * @layer Entry Point (Layer 6)
 * @responsibility 「苹果喵音乐盒」SillyTavern 原生 ES Module 启动入口：按单向无环依赖组装 6 层模块，
 *   管理 `init / destroy` 完整生命周期、跨浏览器酒馆服务端歌单双向自动同步、无悬浮窗启动自播护航与 `window.__ST_APPLE_MIAO_BGM_EXT__` 桥接契约
 * @dependencies ./src/core/*, ./src/storage/*, ./src/audio/*, ./src/domain/*, ./src/integrations/*, ./src/ui/**
 * @publicExports createHostController, setExtensionEnabled, bootExtension, scheduleBoot
 */

import { VERSION } from './src/core/constants.js?v=1.2.18';
import { createEventBus } from './src/core/event-bus.js?v=1.2.18';
import { createAppStore } from './src/core/store.js?v=1.2.18';
import { createNotifier } from './src/core/logger.js?v=1.2.18';

import { createIdbAdapter } from './src/storage/idb-adapter.js?v=1.2.18';
import { createTavernDiskStore } from './src/storage/tavern-disk-store.js?v=1.2.18';
import { createTrackRepository } from './src/storage/track-repository.js?v=1.2.18';
import { createFolderRepository } from './src/storage/folder-repository.js?v=1.2.18';
import { createSettingsRepository } from './src/storage/settings-repository.js?v=1.2.18';
import { createServerLibrarySync } from './src/storage/server-library-sync.js?v=1.2.18';
import { createMigrationManager } from './src/storage/migration-manager.js?v=1.2.18';

import { createAudioFetcher } from './src/audio/audio-fetcher.js?v=1.2.18';
import { createUrlCacheManager } from './src/audio/url-cache-manager.js?v=1.2.18';
import { suppressBrowserMediaSession, restoreBrowserMediaSession } from './src/audio/audio-deck.js?v=1.2.18';
import { createPlaybackEngine } from './src/audio/playback-engine.js?v=1.2.18';

import { createFloorHistoryService } from './src/domain/floor-history.js?v=1.2.18';
import { createPlotDirectorService } from './src/domain/plot-director.js?v=1.2.18';
import { createLibraryService } from './src/domain/library-service.js?v=1.2.18';
import { createCardBundleService } from './src/domain/card-bundle-service.js?v=1.2.18';
import { createMusicPackService } from './src/domain/music-pack-service.js?v=1.2.18';

import {
  getSTContext,
  getCurrentCharacterInfo,
  resolveLiveCharCardDisplayName,
  collectAliveCharKeySet,
  collectExactAliveAvatarCharKeySet,
  getExtensionConfig,
  saveExtensionConfig,
  isDisabledByHostExtensionsManager,
  isExtensionEffectivelyEnabled
} from './src/integrations/st-context.js?v=1.2.18';
import { createStEventsBridge } from './src/integrations/st-events-bridge.js?v=1.2.18';
import { createChatChipDecorator } from './src/integrations/chat-chip-decorator.js?v=1.2.18';
import {
  createQrHelperBridge,
  purgeTavernHelperQrBridgeScriptStatic,
  primeTavernHelperButtonShimEarly
} from './src/integrations/qr-helper-bridge.js?v=1.2.18';
import {
  syncWandMenuButtonVisibility,
  mountExtensionPanelAndWandMenu
} from './src/integrations/ext-panel-wand.js?v=1.2.18';
import { createExtensionUpdater } from './src/integrations/extension-updater.js?v=1.2.18';

import { THEME_PALETTES } from './src/ui/theme/palettes.js?v=1.2.18';
import { createShadowUiShell } from './src/ui/shell/shadow-host.js?v=1.2.18';

const SCRIPT_META_URL = typeof import.meta !== 'undefined' && import.meta.url ? import.meta.url : '';

export function createHostController(envOverrides = {}) {
  let isDestroyed = false;
  let unhookCrossBrowserVisSync = null;
  const bgMaintenanceTimers = [];

  const eventBus = createEventBus();
  const store = createAppStore(getCurrentCharacterInfo());
  const notifier = createNotifier();
  const notify = (msg, type = 'info') => notifier.notify(msg, type);

  // 延迟相互回调句柄（破除模块文件级循环依赖）
  let playbackEngineRef = null;
  let libraryServiceRef = null;
  let plotDirectorRef = null;
  let musicPackServiceRef = null;
  let cardBundleServiceRef = null;
  let chatChipDecoratorRef = null;
  let qrHelperBridgeRef = null;
  let stEventsBridgeRef = null;
  let uiShellRef = null;

  // Layer 2B: Storage, Cross-Browser Server Sync & Migration
  const idb = createIdbAdapter(Object.assign({ notify }, envOverrides.idbOptions || {}));
  const diskStore = createTavernDiskStore({
    idb,
    getSTContext,
    getRequestHeaders: () => {
      const ctx = getSTContext();
      return ctx && typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
    },
    fetchFn: envOverrides.fetchFn
  });
  const trackRepo = createTrackRepository({ idb, diskStore });
  const folderRepo = createFolderRepository({ idb, trackRepo });
  const settingsRepo = createSettingsRepository({
    idb,
    getExtensionSettings: () => {
      const ctx = getSTContext();
      return (ctx && ctx.extensionSettings) || null;
    },
    saveSettingsDebounced: saveExtensionConfig
  });
  const serverLibrarySync = createServerLibrarySync({
    idb,
    diskStore,
    trackRepo,
    folderRepo,
    getExtensionSettings: () => {
      const ctx = getSTContext();
      return (ctx && ctx.extensionSettings) || null;
    },
    saveSettingsDebounced: saveExtensionConfig,
    onRemoteLibraryPulled: async () => {
      if (isDestroyed || !libraryServiceRef) return;
      await libraryServiceRef.reloadViewTracks();
      const curAfterPull = store.getState().currentTrack;
      if (
        curAfterPull &&
        curAfterPull.id &&
        playbackEngineRef &&
        !(store.getState().allTracksCache || []).some((t) => t && t.id === curAfterPull.id)
      ) {
        await playbackEngineRef.handleActiveTracksDeleted(new Set([curAfterPull.id]));
      }
      if (uiShellRef && !isDestroyed) {
        uiShellRef.refreshUI({ skipIfFormActive: true });
      }
    }
  });
  diskStore.setAutoRescueBlobHandler((trk, blob, allSnap) =>
    serverLibrarySync.rescueSingleTrackBlobToDisk(trk, blob, allSnap)
  );

  const migrationManager = createMigrationManager({
    idb,
    trackRepo,
    folderRepo,
    settingsRepo,
    diskStore
  });

  const syncWandMenuQuickButton = () => {
    const cfg = getExtensionConfig();
    const st = store.getState();
    const wantWand = Boolean(cfg.enabled !== false && st.settings && st.settings.showWandQuickBtn === true);
    syncWandMenuButtonVisibility(wantWand);
  };

  const unlockBothAudioDecks = () => {
    if (!playbackEngineRef) return;
    playbackEngineRef.tryResumeSharedAudioContext();
    const aDeck = playbackEngineRef.getActiveDeck();
    const sDeck = playbackEngineRef.getStandbyDeck();
    if (aDeck) aDeck.unlockChannels();
    if (sDeck) sDeck.unlockChannels();
  };

  // Layer 3A: Audio Fetcher & URL Browser Cache
  const audioFetcher = createAudioFetcher({ store, fetchFn: envOverrides.fetchFn });
  const urlCacheManager = createUrlCacheManager({
    store,
    idb,
    trackRepo,
    notify,
    onEvictMemoryBuffer: (trackId, urls) => {
      if (playbackEngineRef) playbackEngineRef.evictWebAudioCacheForTrackOrUrls(trackId, urls);
    }
  });
  audioFetcher.setUrlCacheManager(urlCacheManager);

  const floorHistory = createFloorHistoryService({
    store,
    settingsRepo,
    getChatContext: getSTContext,
    getEffectivePoolAsync: () => libraryServiceRef.getEffectiveBgmPool(),
    isPlaybackAllowed: () =>
      Boolean(playbackEngineRef && playbackEngineRef.isWantPlaying() && !playbackEngineRef.isUserManuallyPaused()),
    onPlayRestoredTrack: (track) => playbackEngineRef.playTrack(track, '回档恢复', { skipFloorRecord: true }),
    onInspectLatestMessageFallback: () => plotDirectorRef.inspectLatestMessageAndSwitch()
  });

  plotDirectorRef = createPlotDirectorService({
    store,
    getChatContext: getSTContext,
    getEffectivePoolAsync: () => libraryServiceRef.getEffectiveBgmPool(),
    getCharacterTracksAsync: () => libraryServiceRef.getCharacterPrimaryOrFallbackTracks(),
    isWantPlaying: () =>
      Boolean(playbackEngineRef && playbackEngineRef.isWantPlaying() && !playbackEngineRef.isUserManuallyPaused()),
    playTrack: async (track, reason) => {
      await playbackEngineRef.playTrack(track, reason);
    },
    onFloorRollbackNeeded: () => floorHistory.handleFloorDeletedOrRollback(),
    onDecorateChatTags: () => {
      if (chatChipDecoratorRef) chatChipDecoratorRef.decorateChatMessageTags();
    }
  });

  libraryServiceRef = createLibraryService({
    store,
    trackRepo,
    folderRepo,
    settingsRepo,
    diskStore,
    urlCacheManager,
    audioFetcher,
    notify,
    resolveLiveCharCardDisplayName,
    collectAliveCharKeySet,
    collectExactAliveAvatarCharKeySet,
    getCurrentCharacterInfo,
    onSyncAiDirectorPrompt: (pool) => plotDirectorRef.syncAiDirectorPrompt(pool),
    onPlayTrack: (track, reason, opts) => playbackEngineRef.playTrack(track, reason, opts),
    onHandleActiveTracksDeleted: (deletedIdsSet, opts) =>
      playbackEngineRef.handleActiveTracksDeleted(deletedIdsSet, opts),
    onSyncCardBundleAfterTracksDeleted: (deletedTracks) =>
      cardBundleServiceRef ? cardBundleServiceRef.syncRemoveDeletedTracksFromCard(deletedTracks) : Promise.resolve(false),
    onEvictMemoryBuffer: (trackId, urls) => playbackEngineRef.evictWebAudioCacheForTrackOrUrls(trackId, urls),
    onPrefetchUrlTracks: (tracks) => playbackEngineRef.prefetchImportedUrlTracks(tracks),
    onImportJsonMusicPackFile: (file, mode) => musicPackServiceRef.importMusicPackFile(file, mode),
    fetchFn: envOverrides.fetchFn
  });

  playbackEngineRef = createPlaybackEngine({
    store,
    eventBus,
    trackRepo,
    settingsRepo,
    diskStore,
    audioFetcher,
    urlCacheManager,
    getEffectivePoolSync: () => libraryServiceRef.getEffectiveBgmPoolSync(),
    getEffectivePoolAsync: () => libraryServiceRef.getEffectiveBgmPool(),
    onSaveSettings: () => settingsRepo.savePlayerSettings(store.getState().settings),
    onRecordFloorAudio: (trackId) => floorHistory.recordFloorAudioState(null, trackId),
    onBeginFloorIntent: (explicitFloorId) => floorHistory.beginFloorPlayIntent(explicitFloorId),
    onCommitFloorIntent: (intent, trackId) => floorHistory.commitFloorPlayIntent(intent, trackId),
    onShowMiniPill: (text) => {
      if (store.getState().settings.showFloatingOrb) {
        eventBus.emit('ui:show_switch_pill', { text });
      }
    },
    onOpenEmptyLibrary: () => {
      if (uiShellRef) uiShellRef.openModal('library');
    },
    onCheckSilentCharacterDrift: () => {
      if (stEventsBridgeRef) stEventsBridgeRef.checkSilentCharacterDrift();
    },
    onTryPullRemoteLibrary: () => serverLibrarySync.pullFromServerIfNewer(true),
    onRescueLocalBlobToDisk: (trk, blob) => serverLibrarySync.rescueSingleTrackBlobToDisk(trk, blob, null),
    notify,
    fetchFn: envOverrides.fetchFn
  });

  cardBundleServiceRef = createCardBundleService({
    store,
    trackRepo,
    folderRepo,
    settingsRepo,
    diskStore,
    audioFetcher,
    notify,
    getSTContext,
    getCurrentCharacterInfo,
    reloadViewTracks: () => libraryServiceRef.reloadViewTracks(),
    fetchFn: envOverrides.fetchFn
  });

  musicPackServiceRef = createMusicPackService({
    store,
    trackRepo,
    folderRepo,
    settingsRepo,
    diskStore,
    cardBundleService: cardBundleServiceRef,
    notify,
    reloadViewTracks: () => libraryServiceRef.reloadViewTracks(),
    getEffectiveBgmPool: () => libraryServiceRef.getEffectiveBgmPool(),
    onSyncAiDirectorPrompt: (pool) => plotDirectorRef.syncAiDirectorPrompt(pool),
    onAfterSettingsImported: () => {
      playbackEngineRef.applyVolumeAndMute();
      syncWandMenuQuickButton();
      if (qrHelperBridgeRef) qrHelperBridgeRef.syncQrHelperQuickButton();
      if (chatChipDecoratorRef) {
        chatChipDecoratorRef.injectChatChipStyles();
        chatChipDecoratorRef.decorateChatMessageTags();
      }
      if (uiShellRef) uiShellRef.refreshUI({ forceFullBody: true });
    }
  });

  // Layer 4: SillyTavern Host Integrations
  chatChipDecoratorRef = createChatChipDecorator({
    store,
    getChipColorScheme: () => {
      const settings = store.getState().settings || {};
      const pal = THEME_PALETTES[settings.colorPalette || settings.palette || settings.paletteId] || THEME_PALETTES.purple;
      const isLight =
        settings.theme === 'light' ||
        (settings.theme === 'auto' && Boolean(uiShellRef && typeof uiShellRef.isLightThemeActive === 'function' && uiShellRef.isLightThemeActive()));
      const mode = isLight ? pal.light : pal.dark;
      return {
        accentSoft: mode.accentSoft,
        accentFg: mode.accentFg,
        accent: mode.accent
      };
    },
    onBindIframeUnlockTargets: () => playbackEngineRef.bindIframeUnlockTargets(),
    getEffectivePoolAsync: () => libraryServiceRef.getEffectiveBgmPool(),
    getCharacterTracksAsync: () => libraryServiceRef.getCharacterPrimaryOrFallbackTracks(),
    findTrackByWantedTag: (pool, name) => plotDirectorRef.findTrackByWantedTag(pool, name),
    playTrack: (track, reason, opts) => playbackEngineRef.playTrack(track, reason, opts),
    stopPlayback: (manual) => playbackEngineRef.stopPlayback(manual),
    unlockDecks: unlockBothAudioDecks,
    notify
  });

  async function toggleMuteQuickAction() {
    if (isDestroyed) return;
    const nextMuted = !Boolean(store.getState().settings.muted);
    store.updateSettings({ muted: nextMuted }, 'settings:quick_mute');
    playbackEngineRef.applyVolumeAndMute();
    await settingsRepo.savePlayerSettings(store.getState().settings);
    if (uiShellRef) uiShellRef.refreshUI();
    notify(nextMuted ? '🔇 已静音背景音乐' : '🔊 已取消静音，恢复背景音乐', 'info');
  }

  async function toggleFloatingOrbVisibility() {
    if (isDestroyed) return;
    const nextShow = !Boolean(store.getState().settings.showFloatingOrb);
    store.updateSettings({ showFloatingOrb: nextShow }, 'settings:quick_orb');
    if (!nextShow) store.setState({ miniOpen: false }, 'ui:orb_hidden');
    await settingsRepo.savePlayerSettings(store.getState().settings);
    if (uiShellRef) uiShellRef.refreshUI();
    notify(nextShow ? '🫧 已显示苹果喵音乐盒悬浮窗' : '🫧 已关闭苹果喵音乐盒悬浮窗', 'info');
  }

  async function resetFloatingPosition() {
    if (isDestroyed) return;
    store.updateSettings({
      showFloatingOrb: true,
      orbPos: { right: 16, bottom: 130 },
      miniPos: { right: 12, bottom: 86 }
    }, 'settings:reset_pos');
    await settingsRepo.savePlayerSettings(store.getState().settings);
    if (uiShellRef) uiShellRef.refreshUI();
    notify('已恢复悬浮球默认位置并开启显示', 'success');
  }

  qrHelperBridgeRef = createQrHelperBridge({
    store,
    onSyncWandMenu: syncWandMenuQuickButton,
    actions: {
      unlockAudio: unlockBothAudioDecks,
      openModal: () => uiShellRef && uiShellRef.openModal(),
      togglePlayPause: () => playbackEngineRef.togglePlayPause(),
      playNextTrack: (m) => playbackEngineRef.playNextTrack(m),
      playPreviousTrack: (m) => playbackEngineRef.playPreviousTrack(m),
      toggleFloatingOrbVisibility,
      toggleMute: toggleMuteQuickAction,
      cycleLoopMode: () => {
        playbackEngineRef.cycleLoopMode();
        settingsRepo.savePlayerSettings(store.getState().settings);
      },
      resetFloatingPosition
    }
  });

  const extensionUpdater = createExtensionUpdater({
    store,
    audioFetcher,
    notify,
    scriptMetaUrl: envOverrides.scriptMetaUrl || SCRIPT_META_URL,
    fetchFn: envOverrides.fetchFn
  });

  stEventsBridgeRef = createStEventsBridge({
    store,
    playbackEngine: playbackEngineRef,
    libraryService: libraryServiceRef,
    plotDirector: plotDirectorRef,
    floorHistory,
    cardBundleService: cardBundleServiceRef,
    diskStore,
    settingsRepo,
    notify,
    onSyncQrAndWandButtons: () => {
      qrHelperBridgeRef.syncQrHelperQuickButton();
      syncWandMenuQuickButton();
    },
    onDecorateChatTags: () => chatChipDecoratorRef.decorateChatMessageTags(),
    onAppReadySignal: () => serverLibrarySync.rescueAndPushPendingLocalBlobs(),
    onCheckHostExtensionEnabled: () => {
      const metaUrl = envOverrides.scriptMetaUrl || SCRIPT_META_URL;
      if (!isExtensionEffectivelyEnabled(metaUrl)) {
        if (activeController && activeController.__internal && activeController.__internal.store === store) {
          activeController = null;
          const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
          if (win) {
            win.__ST_APPLE_MIAO_BGM_EXT__ = null;
            win.__ST_APPLE_CANDY_BGM_EXT__ = null;
          }
        }
        syncWandMenuButtonVisibility(false);
        destroy();
        restoreBrowserMediaSession();
        return false;
      }
      return true;
    }
  });

  // Layer 5: Hermetic Shadow DOM UI Shell
  uiShellRef = createShadowUiShell({
    store,
    eventBus,
    settingsRepo,
    trackRepo,
    folderRepo,
    diskStore,
    urlCacheManager,
    playbackEngine: playbackEngineRef,
    libraryService: libraryServiceRef,
    cardBundleService: cardBundleServiceRef,
    musicPackService: musicPackServiceRef,
    plotDirector: plotDirectorRef,
    stEventsBridge: stEventsBridgeRef,
    qrHelperBridge: qrHelperBridgeRef,
    chatChipDecorator: chatChipDecoratorRef,
    extensionUpdater,
    onOpenModalSync: () => serverLibrarySync.pullFromServerIfNewer(false),
    syncWandMenuQuickButton,
    notify
  });

  notifier.setShadowToastHandler((msg, type) => uiShellRef.showShadowToast(msg, type));

  function bindCrossBrowserVisibilitySync() {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    if (!doc || typeof doc.addEventListener !== 'function') return;
    const onVisSync = () => {
      if (!isDestroyed && !doc.hidden) {
        serverLibrarySync.pullFromServerIfNewer(false);
      }
    };
    doc.addEventListener('visibilitychange', onVisSync);
    unhookCrossBrowserVisSync = () => {
      doc.removeEventListener('visibilitychange', onVisSync);
    };
  }

  async function init() {
    if (isDestroyed) return;
    stEventsBridgeRef.bindHostEvents();
    playbackEngineRef.mount();

    const loaded = await settingsRepo.loadPlayerSettings();
    const settings = await migrationManager.runBootFastMigrations(loaded.settings, loaded.rawSaved);
    const hasSnap = await settingsRepo.hasPreResetSnapshot();
    store.setState({
      settings,
      hasPreResetSnapshot: hasSnap
    }, 'boot:settings_loaded');

    if (isDestroyed) {
      playbackEngineRef.stopPlaybackInternal();
      return;
    }

    // 跨浏览器酒馆服务端曲库双向对账：在加载首播池前先将酒馆服务端歌单（本地音频路径 + URL 外链 + 自定义分类）完整恢复到当前浏览器
    await serverLibrarySync.reconcileOnBoot();
    if (isDestroyed) {
      playbackEngineRef.stopPlaybackInternal();
      return;
    }

    suppressBrowserMediaSession();

    uiShellRef.mount();
    chatChipDecoratorRef.mount();
    qrHelperBridgeRef.mount();
    bindCrossBrowserVisibilitySync();

    // 启动/刷新自动播放严格独立于悬浮窗开关，但若标签页在后台恢复或浏览器/酒馆 #preloader 尚未加载渲染出界面，绝不提前抢先唤醒音频
    const bootDoc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const bootLoadingUiNow =
      stEventsBridgeRef && typeof stEventsBridgeRef.isHostBootStillLoadingUi === 'function'
        ? stEventsBridgeRef.isHostBootStillLoadingUi()
        : false;
    if (store.getState().settings.autoPlayOnStartup !== false && !(bootDoc && bootDoc.hidden) && !bootLoadingUiNow) {
      playbackEngineRef.tryResumeSharedAudioContext();
    }

    await stEventsBridgeRef.completeBootSequence();
    uiShellRef.refreshUI({ skipIfFormActive: true });

    bgMaintenanceTimers.push(
      setTimeout(() => {
        if (!isDestroyed) {
          diskStore
            .probeAllLocalTracksAvailability(store.getState().allTracksCache)
            .then((changed) => {
              if (changed && !isDestroyed) uiShellRef.refreshUI({ skipIfFormActive: true });
            })
            .catch(() => {});
        }
      }, 700),
      setTimeout(async () => {
        if (isDestroyed) return;
        try {
          if (libraryServiceRef && typeof libraryServiceRef.resumePendingDeletedCharacterPurges === 'function') {
            await libraryServiceRef.resumePendingDeletedCharacterPurges();
          }
          const migStats = await migrationManager.runBackgroundStorageMigrations();
          if (migStats && (migStats.migratedLocalBlobs > 0 || migStats.migratedPackBlobs > 0 || migStats.mergedFolders > 0)) {
            await serverLibrarySync.flushPushNow();
          }
          await urlCacheManager.autoPurgeExpiredUrlBrowserCaches(false, () => libraryServiceRef.reloadViewTracks());
          if (!isDestroyed) uiShellRef.refreshUI({ skipIfFormActive: true });
        } catch (_) {}
      }, 1800)
    );

    if (store.getState().settings.autoCheckExtUpdate) {
      bgMaintenanceTimers.push(
        setTimeout(() => {
          if (!isDestroyed && store.getState().settings.autoCheckExtUpdate) {
            extensionUpdater.checkExtensionUpdate(false);
          }
        }, 2200)
      );
    }
  }

  function destroy() {
    if (isDestroyed) return;
    isDestroyed = true;
    if (activeController && activeController.__internal && activeController.__internal.store === store) {
      activeController = null;
    }

    while (bgMaintenanceTimers.length > 0) {
      clearTimeout(bgMaintenanceTimers.pop());
    }
    if (unhookCrossBrowserVisSync) {
      unhookCrossBrowserVisSync();
      unhookCrossBrowserVisSync = null;
    }

    notifier.setShadowToastHandler(null);
    serverLibrarySync.destroy();
    stEventsBridgeRef.destroy();
    extensionUpdater.destroy();
    qrHelperBridgeRef.destroy();
    chatChipDecoratorRef.destroy();
    playbackEngineRef.destroy();
    audioFetcher.abortAllActiveFetches();
    plotDirectorRef.clearAiDirectorPrompt();
    uiShellRef.destroy();
    diskStore.clearSessionFiles();
    eventBus.clear();
    store.destroy();
    idb.close();
  }

  return {
    version: VERSION,
    openModal: (tab) => uiShellRef.openModal(tab),
    openPrimarySurface: () => uiShellRef.openPrimarySurface(),
    togglePlayPause: () => playbackEngineRef.togglePlayPause(),
    playPreviousTrack: (manual = true) => playbackEngineRef.playPreviousTrack(manual),
    playNextTrack: (manual = true) => playbackEngineRef.playNextTrack(manual),
    cycleLoopMode: () => {
      playbackEngineRef.cycleLoopMode();
      settingsRepo.savePlayerSettings(store.getState().settings);
    },
    toggleFloatingOrbVisibility,
    syncQrHelperQuickButton: () => qrHelperBridgeRef.syncQrHelperQuickButton(),
    syncWandMenuQuickButton,
    isWandQuickBtnEnabled: () => Boolean(store.getState().settings && store.getState().settings.showWandQuickBtn === true),
    resetFloatingPosition,
    toggleMute: toggleMuteQuickAction,
    init,
    destroy,
    __internal: {
      store,
      eventBus,
      idb,
      trackRepo,
      folderRepo,
      settingsRepo,
      serverLibrarySync,
      diskStore,
      audioFetcher,
      urlCacheManager,
      extensionUpdater,
      playbackEngine: playbackEngineRef,
      libraryService: libraryServiceRef,
      cardBundleService: cardBundleServiceRef,
      musicPackService: musicPackServiceRef,
      plotDirector: plotDirectorRef,
      floorHistory,
      uiShell: uiShellRef
    }
  };
}

// ==================== SillyTavern 原生宿主自启动引导器 ====================
let activeController = null;
let extBooted = false;
let bootScheduled = false;
let appReadyBound = false;
const topNotifier = createNotifier();

export async function setExtensionEnabled(nextEnabled) {
  const cfg = getExtensionConfig();
  cfg.enabled = Boolean(nextEnabled);
  saveExtensionConfig();

  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  const cb = doc && typeof doc.getElementById === 'function' ? doc.getElementById('st_apple_candy_enabled_cb') : null;
  if (cb) cb.checked = Boolean(cfg.enabled);

  const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
  const effectivelyEnabled = Boolean(cfg.enabled && !isDisabledByHostExtensionsManager(SCRIPT_META_URL));
  if (!effectivelyEnabled) {
    syncWandMenuButtonVisibility(false);
  }

  if (effectivelyEnabled) {
    if (!activeController) {
      activeController = createHostController();
      if (win) {
        win.__ST_APPLE_MIAO_BGM_EXT__ = activeController;
        win.__ST_APPLE_CANDY_BGM_EXT__ = activeController;
      }
      await activeController.init();
    }
  } else {
    if (activeController) {
      activeController.destroy();
      activeController = null;
    }
    purgeTavernHelperQrBridgeScriptStatic();
    if (win) {
      if (win.__ST_APPLE_MIAO_BGM_EXT__ && typeof win.__ST_APPLE_MIAO_BGM_EXT__.destroy === 'function') {
        try { win.__ST_APPLE_MIAO_BGM_EXT__.destroy(); } catch (_) {}
      }
      win.__ST_APPLE_MIAO_BGM_EXT__ = null;
      win.__ST_APPLE_CANDY_BGM_EXT__ = null;
    }
    restoreBrowserMediaSession();
  }
}

function mountHostExtensionDrawer() {
  mountExtensionPanelAndWandMenu({
    getActiveController: () => activeController,
    onSetExtensionEnabled: setExtensionEnabled,
    notify: (m, t) => topNotifier.notify(m, t)
  });
}

export async function bootExtension() {
  if (extBooted) return activeController;
  const ctx = getSTContext();
  if (!ctx) return null;
  extBooted = true;

  const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
  if (win) {
    if (win.__ST_APPLE_MIAO_BGM_EXT__ && typeof win.__ST_APPLE_MIAO_BGM_EXT__.destroy === 'function') {
      try { win.__ST_APPLE_MIAO_BGM_EXT__.destroy(); } catch (_) {}
      win.__ST_APPLE_MIAO_BGM_EXT__ = null;
    }
    if (win.__ST_APPLE_CANDY_BGM_EXT__ && typeof win.__ST_APPLE_CANDY_BGM_EXT__.destroy === 'function') {
      try { win.__ST_APPLE_CANDY_BGM_EXT__.destroy(); } catch (_) {}
      win.__ST_APPLE_CANDY_BGM_EXT__ = null;
    }
  }

  mountHostExtensionDrawer();
  setTimeout(mountHostExtensionDrawer, 800);

  purgeTavernHelperQrBridgeScriptStatic();
  if (isExtensionEffectivelyEnabled(SCRIPT_META_URL)) {
    primeTavernHelperButtonShimEarly();
    activeController = createHostController();
    if (win) {
      win.__ST_APPLE_MIAO_BGM_EXT__ = activeController;
      win.__ST_APPLE_CANDY_BGM_EXT__ = activeController;
    }
    await activeController.init();
  }
  return activeController;
}

export function scheduleBoot() {
  if (bootScheduled) return;
  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
  if (!doc || !win) return;
  bootScheduled = true;

  let bootRetryAttempts = 0;
  const tryBootWithRetry = () => {
    if (extBooted) return;
    const ctx = getSTContext();
    if (!appReadyBound && ctx && ctx.eventSource && typeof ctx.eventSource.on === 'function') {
      appReadyBound = true;
      const tEv = Object.assign({}, ctx.eventTypes || {}, ctx.event_types || {});
      const appReadyEvt = tEv.APP_READY || 'app_ready';
      ctx.eventSource.on(appReadyEvt, () => {
        bootExtension();
      });
    }
    bootExtension();
    if (!extBooted && bootRetryAttempts < 120) {
      bootRetryAttempts++;
      setTimeout(tryBootWithRetry, 350);
    }
  };

  if (doc.readyState === 'complete' || doc.readyState === 'interactive') {
    tryBootWithRetry();
  } else {
    tryBootWithRetry();
    doc.addEventListener('DOMContentLoaded', tryBootWithRetry, { once: true });
  }
  setTimeout(tryBootWithRetry, 500);

  win.addEventListener('beforeunload', () => {
    if (activeController) {
      activeController.destroy();
      activeController = null;
    }
  });
}

if (
  typeof globalThis.window !== 'undefined' &&
  typeof globalThis.document !== 'undefined' &&
  !globalThis.__AM_SKIP_AUTO_BOOT__
) {
  scheduleBoot();
}
