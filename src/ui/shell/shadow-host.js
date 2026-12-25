/**
 * @module src/ui/shell/shadow-host
 * @layer UI Presentation (Layer 5)
 * @responsibility Hermetic Shadow DOM 宿主控制器：挂载 `#st-bgm-studio-shadow-host` 到 `<html>`（零 `<audio>` DOM 节点）、
 *   细粒度按区域增量刷新（绝不打断聚焦输入或销毁打开的作者编辑框）、Android `visualViewport` 软键盘避让、委托事件分发与防连点锁
 * @dependencies ../../core/constants.js, ../../core/utils.js, ../../security/url-normalizer.js,
 *   ../../storage/tavern-disk-store.js, ../../storage/folder-repository.js, ../../storage/settings-repository.js,
 *   ../../domain/library-service.js, ../../integrations/st-context.js,
 *   ../theme/palettes.js, ../theme/theme-sync.js, ../theme/design-tokens.css.js,
 *   ../primitives/dom.js, ../primitives/controls.js, ../primitives/modal-manager.js,
 *   ./floating-orb.js, ./mini-bar.js, ./modal-chrome.js,
 *   ../views/library-view.js, ../views/settings-view.js, ../views/cache-view.js, ../views/pack-view.js
 * @publicExports createShadowUiShell
 */

import {
  VERSION,
  ROOT_HOST_ID,
  SETTING_KEYS,
  BUILTIN_FOLDERS,
  CHAR_SORT_MODES,
  GLOBAL_SORT_MODES,
  MAX_QR_CUSTOM_ACTIONS,
  DEFAULT_QR_CUSTOM_ACTIONS,
  QR_CUSTOM_ACTION_CATALOG,
  MAX_LOCAL_DIRECT_UPLOAD_BYTES,
  buildFactoryDefaultSettings
} from '../../core/constants.js?v=1.2.16';
import {
  cssEscapeAttr,
  clampSettingNumber,
  sanitizeQrCustomActions,
  cleanTrackTitle,
  formatBytes,
  getTrackGainRatio
} from '../../core/utils.js?v=1.2.16';
import { normalizeAudioUrl } from '../../security/url-normalizer.js?v=1.2.16';
import {
  isUrlOriginTrack,
  isPackImportedTrack,
  isTrueLocalOriginalLinkTrack,
  isBrowserCachedUrlTrack,
  getPackTavernDiskPath,
  getLocalRefKeyForTrack
} from '../../storage/tavern-disk-store.js?v=1.2.16';
import { getFoldersVisibleForScope } from '../../storage/folder-repository.js?v=1.2.16';
import { sanitizePlayerSettings } from '../../storage/settings-repository.js?v=1.2.16';
import { resolveActiveTargetScope } from '../../domain/library-service.js?v=1.2.16';
import {
  getCurrentCharacterInfo,
  resolveLiveCharCardDisplayName
} from '../../integrations/st-context.js?v=1.2.16';
import { THEME_PALETTES, APP_ICON_PRESETS } from '../theme/palettes.js?v=1.2.16';
import {
  syncThemeVariablesOnUiRoot,
  createSillyTavernThemeWatcher
} from '../theme/theme-sync.js?v=1.2.16';
import { getShadowDesignSystemStyles } from '../theme/design-tokens.css.js?v=1.2.16';
import { el, replaceChildrenSafe } from '../primitives/dom.js?v=1.2.16';
import {
  createColorDot,
  bindCustomSlidersIn,
  triggerFilePicker,
  triggerLocalAudioOrPackPicker,
  withAsyncActionLock
} from '../primitives/controls.js?v=1.2.16';
import { syncSubModalDom, refreshOnboardingDashedLines } from '../primitives/modal-manager.js?v=1.2.16';
import {
  getViewportSize,
  bindFloatingDrag,
  createFloatingOrbElements,
  syncFloatingOrbDom,
  showOrbSwitchPill
} from './floating-orb.js?v=1.2.16';
import {
  createMiniBarElements,
  syncMiniBarDom,
  bindMiniBarOutsideTapCollapse
} from './mini-bar.js?v=1.2.16';
import {
  computeModalDimensionsStyle,
  syncBackdropToViewport,
  bindCornerResizeGrip,
  renderModalChromeNode,
  updateModalProgressDom,
  syncNowTitleMarquee
} from './modal-chrome.js?v=1.2.16';
import {
  renderLibraryTabDom,
  patchLibraryTrackListInPlace,
  syncUrlLoadingPillsInDom
} from '../views/library-view.js?v=1.2.16';
import { renderSettingsTabDom } from '../views/settings-view.js?v=1.2.16';
import {
  buildCacheManagerData,
  getMatchedRoleCacheEntries,
  buildGlobalCacheCategoryGroups,
  renderRoleCacheGroupsDom,
  renderGlobalCacheListDom,
  renderCacheManagerTabDom
} from '../views/cache-view.js?v=1.2.16';
import { renderPackTabDom } from '../views/pack-view.js?v=1.2.16';

const PROGRESS_ONLY_TAGS = new Set(['audio:progress']);
const CHROME_AND_LIST_STATUS_TAGS = new Set([
  'audio:playing',
  'audio:paused',
  'audio:stopped',
  'audio:track_changed',
  'audio:tts_duck',
  'audio:loop_mode',
  'tts_start',
  'tts_end',
  'library:cache_sync',
  'library:download_start',
  'library:download_done',
  'library:download_err',
  'library:cache_cleared_current',
  'library:replaced_local',
  'library:current_track_edited',
  'library:rebind_cur',
  'library:move_cat_cur',
  'events:stop_old_char_exclusive',
  'events:empty_scope_stop',
  'urlcache:progress'
]);

export function createShadowUiShell({
  store,
  eventBus,
  settingsRepo,
  trackRepo,
  folderRepo,
  diskStore,
  urlCacheManager,
  playbackEngine,
  libraryService,
  cardBundleService,
  musicPackService,
  plotDirector,
  stEventsBridge,
  qrHelperBridge,
  chatChipDecorator,
  extensionUpdater,
  onOpenModalSync,
  syncWandMenuQuickButton,
  notify
}) {
  let hostEl = null;
  let shadow = null;
  let uiRoot = null;
  let toastEl = null;
  let orbNodes = null;
  let miniNodes = null;
  let backdropEl = null;
  let modalEl = null;
  let chromeEl = null;
  let bodyEl = null;
  let gripEl = null;

  let themeWatcher = null;
  let unsubStore = null;
  const unsubEvents = [];
  let unhookMiniOutsideTap = null;
  let unhookHostEventShield = null;
  let vpResizeHandler = null;
  let escKeyHandler = null;
  let focusCompactHandler = null;
  let toastHideTimer = null;
  let marqueeMeasureTimer = null;
  const pillTimerRef = { timer: null };
  const asyncLocks = new Set();

  let lastFloatingTapSummonAt = 0;
  let lastMiniOpenedAt = 0;
  let lastInAppPickerAt = 0;
  let lastLoadingTapHintAt = 0;
  let lastRenderedTabKey = '';
  let lastRenderedScrollKey = '';
  let isRestoringBodyScroll = false;
  let isDestroyed = false;

  function buildViewCtx() {
    return {
      state: store.getState(),
      libraryService,
      cardBundleService,
      musicPackService,
      plotDirector,
      diskStore
    };
  }

  function scheduleNowTitleMarqueeSync() {
    if (!uiRoot || isDestroyed || !store.getState().modalOpen) return;
    syncNowTitleMarquee(uiRoot);
    if (marqueeMeasureTimer) clearTimeout(marqueeMeasureTimer);
    marqueeMeasureTimer = setTimeout(() => {
      marqueeMeasureTimer = null;
      if (uiRoot && !isDestroyed && store.getState().modalOpen) {
        syncNowTitleMarquee(uiRoot);
      }
    }, 24);
  }

  async function persistSettingsNow() {
    try {
      await settingsRepo.savePlayerSettings(store.getState().settings);
    } catch (err) {
      console.warn('[苹果喵音乐盒] 持久化保存设置失败:', err);
      if (notify) {
        notify('⚠️ 浏览器本地存储空间不足或写入失败，当前设置未能持久化保存', 'error');
      }
    }
  }

  function showShadowToast(msg, type = 'info') {
    const st = store.getState();
    if (!uiRoot || !toastEl || (!st.modalOpen && !st.miniOpen)) return false;
    toastEl.className = `candy-toast ${type || 'info'}`;
    toastEl.textContent = `🍬 ${msg}`;
    toastEl.style.display = 'block';
    if (toastHideTimer) clearTimeout(toastHideTimer);
    toastHideTimer = setTimeout(() => {
      toastHideTimer = null;
      if (toastEl) toastEl.style.display = 'none';
    }, 2600);
    return true;
  }

  function getActiveScrollMemoryKey() {
    const st = store.getState();
    const tab = st.activeTab || 'library';
    if (tab === 'library') {
      const target = resolveActiveTargetScope(st);
      return `library::${target.key}`;
    }
    if (tab === 'cache') {
      return `cache::${st.cacheSubTab === 'global' ? 'global' : 'role'}`;
    }
    return `tab::${tab}`;
  }

  function saveCurrentBodyScrollPosition() {
    if (!uiRoot || !backdropEl || !bodyEl || isRestoringBodyScroll) return;
    if (backdropEl.style.display === 'none') return;
    const key = lastRenderedScrollKey || getActiveScrollMemoryKey();
    const curScrolls = Object.assign({}, store.getState().scrollPositions, {
      [key]: bodyEl.scrollTop
    });
    store.setState({ scrollPositions: curScrolls }, 'ui:scroll_memo');
  }

  function buildSliderHandlers() {
    return {
      volume: (pct, commit) => {
        const nextVol = Math.max(0, Math.min(1, pct / 100));
        const patch = { volume: nextVol };
        if (pct > 0 && store.getState().settings.muted) patch.muted = false;
        store.updateSettings(patch, 'ui:slider_vol');
        playbackEngine.applyVolumeAndMute();
        if (uiRoot) {
          const lbl = uiRoot.querySelector('[data-role="vol-pct-lbl"]');
          if (lbl) lbl.textContent = `${pct}%`;
        }
        if (commit) persistSettingsNow();
      },
      seek: (pct) => {
        playbackEngine.seekToRatio(pct / 100);
        updateModalProgressDom(uiRoot, playbackEngine.getCurrentTime(), playbackEngine.getDuration());
      },
      ducking: (pct, commit) => {
        const clamped = Math.max(5, Math.min(90, pct));
        store.updateSettings({ duckingPct: clamped }, 'ui:slider_duck');
        playbackEngine.recomputeTtsDucking();
        if (uiRoot) {
          const lbl = uiRoot.querySelector('[data-role="duck-val-lbl"]');
          if (lbl) lbl.textContent = `${clamped}%`;
        }
        if (commit) persistSettingsNow();
      },
      crossfade: (pct, commit) => {
        const sec = Math.round((pct / 100) * 50) / 10;
        store.updateSettings({ crossfadeSec: sec }, 'ui:slider_fade');
        if (uiRoot) {
          const lbl = uiRoot.querySelector('[data-role="fade-val-lbl"]');
          if (lbl) lbl.textContent = `${sec.toFixed(1)} 秒`;
        }
        if (commit) persistSettingsNow();
      }
    };
  }

  function syncFloatingWidgetsOnly() {
    if (!uiRoot || isDestroyed) return;
    const st = store.getState();
    syncThemeVariablesOnUiRoot(uiRoot, st.settings);
    if (orbNodes) {
      syncFloatingOrbDom({
        orbWrapEl: orbNodes.orbWrapEl,
        orbEl: orbNodes.orbEl,
        orbIcEl: orbNodes.orbIcEl,
        hostEl,
        state: st
      });
    }
    if (miniNodes) {
      syncMiniBarDom({
        miniBarEl: miniNodes.miniBarEl,
        dragIconEl: miniNodes.dragIconEl,
        titleEl: miniNodes.titleEl,
        playBtn: miniNodes.playBtn,
        loopBtn: miniNodes.loopBtn,
        hostEl,
        state: st
      });
    }
  }

  function refreshChromeOnly() {
    if (!uiRoot || !chromeEl || !store.getState().modalOpen) return;
    const st = store.getState();
    replaceChildrenSafe(
      chromeEl,
      renderModalChromeNode(st, playbackEngine.getCurrentTime(), playbackEngine.getDuration())
    );
    bindCustomSlidersIn(chromeEl, buildSliderHandlers());
    scheduleNowTitleMarqueeSync();
  }

  function syncSearchClearButton(barRole, inpRole, clearAct, currentVal) {
    if (!uiRoot) return;
    const searchBar = uiRoot.querySelector(`[data-role="${barRole}"]`);
    const searchInp = uiRoot.querySelector(`[data-role="${inpRole}"]`);
    const existingClr = searchBar ? searchBar.querySelector(`[data-act="${clearAct}"]`) : null;
    if (searchBar && searchInp) {
      if (currentVal && !existingClr) {
        const btn = el(
          'button',
          {
            type: 'button',
            className: 'btn',
            style: { height: '22px', minWidth: '22px', padding: '0 5px' },
            dataset: { act: clearAct }
          },
          '✕'
        );
        if (typeof searchInp.insertAdjacentElement === 'function') {
          searchInp.insertAdjacentElement('afterend', btn);
        } else {
          searchBar.appendChild(btn);
        }
      } else if (!currentVal && existingClr) {
        existingClr.remove();
      }
    }
  }

  function refreshLibraryListPartial() {
    if (!uiRoot || !store.getState().modalOpen || store.getState().activeTab !== 'library') return;
    const wrap = uiRoot.querySelector('[data-role="track-list-wrap"]');
    if (!wrap) return;
    const st = store.getState();
    const targetScope = resolveActiveTargetScope(st);
    const visibleFolders = getFoldersVisibleForScope(
      st.allFolders || [],
      targetScope.key,
      st.charBoundFoldersMap || {},
      st.tracks || []
    );
    patchLibraryTrackListInPlace(wrap, Object.assign(buildViewCtx(), { visibleFolders, targetScope }));
    syncSearchClearButton('library-search-bar', 'search-input', 'clear-search', st.searchQuery);
  }

  function refreshCacheRolePartial() {
    if (!uiRoot || !store.getState().modalOpen || store.getState().activeTab !== 'cache') return;
    const wrap = uiRoot.querySelector('[data-role="cache-role-wrap"]');
    if (!wrap) return;
    const ctx = buildViewCtx();
    const d = buildCacheManagerData(ctx.state, diskStore);
    const matched = getMatchedRoleCacheEntries(
      ctx.state,
      d.roleGroups,
      plotDirector ? plotDirector.getFolderMetaByIdForScope : null
    );
    if (String(ctx.state.cacheCharSearch || '').trim()) {
      const nextExp = Object.assign({}, ctx.state.expandedCacheGroups);
      matched.forEach((e) => {
        nextExp[e.group.key] = true;
      });
      store.setState({ expandedCacheGroups: nextExp }, 'ui:cache_search_expand');
      ctx.state = store.getState();
    }
    replaceChildrenSafe(wrap, renderRoleCacheGroupsDom(d.roleGroups, ctx));
    const foldBtn = uiRoot.querySelector('[data-role="btn-toggle-all-role-cache"]');
    if (foldBtn) {
      foldBtn.textContent = '展开/折叠';
    }
    syncSearchClearButton('cache-role-search-bar', 'cache-role-search', 'clear-cache-role-search', ctx.state.cacheCharSearch);
  }

  function refreshCacheGlobalPartial() {
    if (!uiRoot || !store.getState().modalOpen || store.getState().activeTab !== 'cache') return;
    const wrap = uiRoot.querySelector('[data-role="cache-global-wrap"]');
    if (!wrap) return;
    const ctx = buildViewCtx();
    const d = buildCacheManagerData(ctx.state, diskStore);
    const catGroups = buildGlobalCacheCategoryGroups(ctx.state, d.globalGroup, libraryService, plotDirector);
    if (String(ctx.state.cacheGlobalSearch || '').trim()) {
      const nextExp = Object.assign({}, ctx.state.expandedCacheGroups);
      catGroups.forEach((cg) => {
        nextExp[cg.expKey] = true;
      });
      store.setState({ expandedCacheGroups: nextExp }, 'ui:cache_search_expand');
      ctx.state = store.getState();
    }
    replaceChildrenSafe(wrap, renderGlobalCacheListDom(d.globalGroup, ctx));
    const foldBtn = uiRoot.querySelector('[data-role="btn-toggle-all-global-cache"]');
    if (foldBtn) {
      foldBtn.textContent = '展开/折叠';
    }
    syncSearchClearButton('cache-global-search-bar', 'cache-global-search', 'clear-cache-global-search', ctx.state.cacheGlobalSearch);
  }

  function closeOpenDropdownDomOnly() {
    if (store.getState().openDropdownKey) {
      store.setState({ openDropdownKey: '' }, 'ui:close_dropdown_dom');
    }
    if (!uiRoot) return;
    const menus = uiRoot.querySelectorAll('.cdrop-menu');
    for (let i = 0; i < menus.length; i++) menus[i].remove();
    const trigs = uiRoot.querySelectorAll('.cdrop-trig.open');
    for (let j = 0; j < trigs.length; j++) trigs[j].classList.remove('open');
  }

  function captureOpenDraftInputs() {
    if (!uiRoot) return;
    const patch = {};
    let hasPatch = false;

    const cRoleSearch = uiRoot.querySelector('[data-role="cache-role-search"]');
    if (cRoleSearch && cRoleSearch.value !== store.getState().cacheCharSearch) {
      patch.cacheCharSearch = cRoleSearch.value;
      hasPatch = true;
    }
    const cGlbSearch = uiRoot.querySelector('[data-role="cache-global-search"]');
    if (cGlbSearch && cGlbSearch.value !== store.getState().cacheGlobalSearch) {
      patch.cacheGlobalSearch = cGlbSearch.value;
      hasPatch = true;
    }
    const curDraftSt = store.getState();
    if (curDraftSt.modalOpen) {
      if (curDraftSt.folderDrawerOpen || (curDraftSt.urlDrawerOpen && curDraftSt.urlNewFolderOpen)) {
        const fLbl = uiRoot.querySelector('[data-role="f-label"]');
        if (fLbl && fLbl.value !== curDraftSt.folderDraftLabel) {
          patch.folderDraftLabel = fLbl.value;
          hasPatch = true;
        }
        const fKw = uiRoot.querySelector('[data-role="f-keywords"]');
        if (fKw && fKw.value !== curDraftSt.folderDraftKeywords) {
          patch.folderDraftKeywords = fKw.value;
          hasPatch = true;
        }
      }
      if (curDraftSt.urlDrawerOpen) {
        const uTitle = uiRoot.querySelector('[data-role="url-draft-title"]');
        if (uTitle && uTitle.value !== curDraftSt.urlDraftTitle) {
          patch.urlDraftTitle = uTitle.value;
          hasPatch = true;
        }
        const uText = uiRoot.querySelector('[data-role="url-draft-text"]');
        if (uText && uText.value !== curDraftSt.urlDraftText) {
          patch.urlDraftText = uText.value;
          hasPatch = true;
        }
      }
    }
    if (hasPatch) {
      store.setState(patch, 'ui:draft_sync');
    }
  }

  function isFormControlActiveInBody() {
    try {
      if (Date.now() - lastInAppPickerAt < 1200) return true;
      const ae = shadow && shadow.activeElement;
      if (!ae) return false;
      const tag = ae.tagName;
      return tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA';
    } catch (_) {
      return false;
    }
  }

  function refreshUI(opts = {}) {
    if (!uiRoot || !backdropEl || !modalEl || !chromeEl || !bodyEl || isDestroyed) return;
    syncFloatingWidgetsOnly();

    const st = store.getState();
    if (!st.modalOpen) {
      backdropEl.style.display = 'none';
      return;
    }

    if (opts.skipIfFormActive && isFormControlActiveInBody()) {
      refreshChromeOnly();
      if (st.activeTab === 'library') {
        refreshLibraryListPartial();
      }
      return;
    }

    if (!opts.skipDraftCapture) {
      captureOpenDraftInputs();
    }

    const latestSt = store.getState();
    const wasHidden = backdropEl.style.display === 'none';
    const curScrollKey = getActiveScrollMemoryKey();
    let targetScroll = opts.resetScroll ? 0 : Number(latestSt.scrollPositions[curScrollKey]) || 0;
    if (!wasHidden && lastRenderedScrollKey === curScrollKey && !opts.resetScroll) {
      targetScroll = bodyEl.scrollTop;
    }

    isRestoringBodyScroll = true;
    backdropEl.style.display = 'flex';
    backdropEl.classList.toggle('fs', Boolean(latestSt.settings.isFullscreen));
    syncBackdropToViewport(backdropEl, hostEl);

    modalEl.classList.toggle('fs', Boolean(latestSt.settings.isFullscreen));
    modalEl.setAttribute('style', computeModalDimensionsStyle(latestSt));
    if (gripEl) {
      gripEl.style.display = latestSt.settings.isFullscreen ? 'none' : 'flex';
    }

    const sliderHandlers = buildSliderHandlers();
    replaceChildrenSafe(
      chromeEl,
      renderModalChromeNode(latestSt, playbackEngine.getCurrentTime(), playbackEngine.getDuration())
    );
    bindCustomSlidersIn(chromeEl, sliderHandlers);
    scheduleNowTitleMarqueeSync();

    const ctx = buildViewCtx();
    const curTabKey = `${latestSt.activeTab}`;

    // 【作者模式完整交互 + 编辑草稿无损保留】同步重绘分类栏/排序菜单/搜索筛选栏，并将已打开的编辑框原样挂载回新曲目列表！
    const preservedEditBox =
      lastRenderedTabKey === 'library' &&
      latestSt.activeTab === 'library' &&
      latestSt.authorMode &&
      latestSt.editingTrackId
        ? bodyEl.querySelector(`[data-edit-box="${cssEscapeAttr(latestSt.editingTrackId)}"]`) ||
          bodyEl.querySelector('[data-edit-box]')
        : null;
    ctx.preservedEditBox = preservedEditBox;

    let bodyNodes;
    if (latestSt.activeTab === 'plot') bodyNodes = renderSettingsTabDom(ctx);
    else if (latestSt.activeTab === 'cache') bodyNodes = renderCacheManagerTabDom(ctx);
    else if (latestSt.activeTab === 'pack') bodyNodes = renderPackTabDom(ctx);
    else bodyNodes = renderLibraryTabDom(ctx);

    replaceChildrenSafe(bodyEl, bodyNodes);
    bindCustomSlidersIn(bodyEl, sliderHandlers);

    syncSubModalDom(modalEl, latestSt);

    bodyEl.scrollTop = targetScroll;
    lastRenderedTabKey = curTabKey;
    lastRenderedScrollKey = curScrollKey;
    isRestoringBodyScroll = false;
  }

  function markOnboardingDoneIfNeeded() {
    const curSettings = store.getState().settings;
    if (curSettings && !curSettings.onboardingDone) {
      store.updateSettings({ onboardingDone: true }, 'settings:onboarding_done');
      persistSettingsNow();
    }
  }

  async function resetToFactoryDefaults() {
    const prevSettings = store.getState().settings;
    await settingsRepo.savePreResetSnapshot(prevSettings, folderRepo);
    const freshDefaults = sanitizePlayerSettings(
      Object.assign(buildFactoryDefaultSettings(), {
        onboardingDone: Boolean(prevSettings && prevSettings.onboardingDone)
      }),
      false
    );
    await folderRepo.mutateFolderStateAtomic(
      (draft) => {
        draft.scopedOverridesAll = {};
        draft.deletedBuiltinsAll = {};
      },
      {
        touchCustoms: false,
        touchOverrides: true,
        touchDeletedBuiltins: true,
        touchCharBound: false,
        extraSettingsToPut: [{ key: SETTING_KEYS.PLAYER_SETTINGS, value: freshDefaults }]
      }
    );
    if (typeof settingsRepo.mirrorPlayerSettingsToHost === 'function') {
      settingsRepo.mirrorPlayerSettingsToHost(freshDefaults);
    }
    store.setState({
      settings: freshDefaults,
      hasPreResetSnapshot: true,
      activeSubModal: null
    }, 'settings:factory_reset');
    playbackEngine.applyVolumeAndMute();
    if (qrHelperBridge) qrHelperBridge.syncQrHelperQuickButton();
    if (syncWandMenuQuickButton) syncWandMenuQuickButton();
    if (chatChipDecorator) {
      chatChipDecorator.injectChatChipStyles();
      chatChipDecorator.decorateChatMessageTags();
    }
    await libraryService.reloadViewTracks();
    refreshUI();
    notify('🔄 已恢复出厂默认设置（已保留全部歌单；如需反悔可点「退回刚刚的设置」）', 'success');
  }

  async function undoFactoryReset() {
    const snap = await settingsRepo.popPreResetSnapshot();
    if (!snap || !snap.settings) {
      notify('当前没有可退回的恢复前设置记录', 'info');
      return;
    }
    const cleanRestoredSettings = sanitizePlayerSettings(snap.settings, false);
    await folderRepo.mutateFolderStateAtomic(
      (draft) => {
        if (snap.builtinOverridesScoped) draft.scopedOverridesAll = snap.builtinOverridesScoped;
        if (snap.deletedBuiltins) draft.deletedBuiltinsAll = snap.deletedBuiltins;
        if (snap.charBoundFolders) draft.charBoundFoldersAll = snap.charBoundFolders;
        if (snap.customFolders) draft.customFolders = snap.customFolders;
      },
      {
        touchCustoms: Boolean(snap.customFolders),
        touchOverrides: Boolean(snap.builtinOverridesScoped),
        touchDeletedBuiltins: Boolean(snap.deletedBuiltins),
        touchCharBound: Boolean(snap.charBoundFolders),
        extraSettingsToPut: [{ key: SETTING_KEYS.PLAYER_SETTINGS, value: cleanRestoredSettings }]
      }
    );
    if (typeof settingsRepo.mirrorPlayerSettingsToHost === 'function') {
      settingsRepo.mirrorPlayerSettingsToHost(cleanRestoredSettings);
    }
    const reloaded = await settingsRepo.loadPlayerSettings();
    store.setState({
      settings: reloaded.settings,
      hasPreResetSnapshot: false
    }, 'settings:undo_factory_reset');
    playbackEngine.applyVolumeAndMute();
    if (qrHelperBridge) qrHelperBridge.syncQrHelperQuickButton();
    if (syncWandMenuQuickButton) syncWandMenuQuickButton();
    if (chatChipDecorator) {
      chatChipDecorator.injectChatChipStyles();
      chatChipDecorator.decorateChatMessageTags();
    }
    await libraryService.reloadViewTracks();
    refreshUI();
    notify('↩️ 已成功退回恢复出厂设置之前的配置！', 'success');
  }

  function openModal(tab = '') {
    const st = store.getState();
    const wasClosed = !st.modalOpen;
    const nextPatch = {
      modalOpen: true,
      miniOpen: false,
      openDropdownKey: '',
      confirmingKey: ''
    };
    if (tab) {
      nextPatch.activeTab = tab;
      if (tab === 'pack') nextPatch.inspectCharOverride = null;
    } else if (!st.settings.onboardingDone && !st.activeSubModal) {
      nextPatch.activeSubModal = { type: 'onboarding', step: 0 };
    }
    if (wasClosed) {
      nextPatch.folderDrawerOpen = false;
      nextPatch.editingFolderId = null;
      nextPatch.urlDrawerOpen = false;
      nextPatch.urlGuideOpen = false;
      nextPatch.urlNewFolderOpen = false;
      nextPatch.expandedCacheGroups = {};
      nextPatch.cacheRoleStorageFilter = '__ALL__';
      nextPatch.cacheGlobalStorageFilter = '__ALL__';
    } else if (tab && tab !== 'cache') {
      nextPatch.cacheRoleStorageFilter = '__ALL__';
      nextPatch.cacheGlobalStorageFilter = '__ALL__';
    } else if (tab === 'cache' && st.activeTab !== 'cache') {
      nextPatch.expandedCacheGroups = {};
    }

    const liveOpenChar = getCurrentCharacterInfo();
    const drifted = stEventsBridge ? stEventsBridge.checkSilentCharacterDrift() : false;
    if (!drifted) {
      nextPatch.currentChar = liveOpenChar;
    }
    store.setState(nextPatch, 'ui:open_modal');
    if (wasClosed && themeWatcher && typeof themeWatcher.flushIfPending === 'function') {
      themeWatcher.flushIfPending();
    }
    refreshUI();

    Promise.resolve(typeof onOpenModalSync === 'function' ? onOpenModalSync() : null)
      .catch(() => {})
      .then(() =>
        !drifted && stEventsBridge && typeof stEventsBridge.recheckActiveCardOnModalOpen === 'function'
          ? stEventsBridge.recheckActiveCardOnModalOpen()
          : null
      )
      .then(() => libraryService.reloadViewTracks())
      .then(() => diskStore.probeAllLocalTracksAvailability(store.getState().allTracksCache))
      .then(() =>
        store.getState().activeTab === 'pack' &&
        cardBundleService &&
        typeof cardBundleService.probeActiveCharacterDiskBytes === 'function'
          ? cardBundleService.probeActiveCharacterDiskBytes()
          : null
      )
      .then(() => refreshUI({ skipIfFormActive: true }))
      .catch(() => {});

    const latest = store.getState();
    if (
      latest.activeTab === 'plot' &&
      latest.settings.autoCheckExtUpdate &&
      !latest.extUpdateStatus.checking &&
      (!latest.extUpdateStatus.checkedAt || Date.now() - latest.extUpdateStatus.checkedAt > 600000)
    ) {
      setTimeout(() => {
        if (!isDestroyed && extensionUpdater) extensionUpdater.checkExtensionUpdate(false);
      }, 80);
    }
  }

  function openPrimarySurface() {
    const st = store.getState();
    if (!st.settings.onboardingDone) {
      openModal();
      return;
    }
    if (st.settings.preferMiniMode) {
      const liveMiniChar = getCurrentCharacterInfo();
      const drifted = stEventsBridge ? stEventsBridge.checkSilentCharacterDrift() : false;
      lastMiniOpenedAt = Date.now();
      store.setState({
        modalOpen: false,
        miniOpen: true,
        currentChar: drifted ? st.currentChar : liveMiniChar
      }, 'ui:open_minibar');
      if (drifted && stEventsBridge) {
        stEventsBridge.onCharacterOrChatChanged({
          isStartup: !playbackEngine.hasUserManuallyStoppedSinceBoot() && !store.getState().isPlaying
        });
      }
      refreshUI();
    } else {
      openModal();
    }
  }

  function bindSoftKeyboardAvoidance() {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (!win || !uiRoot) return;

    const evaluateKeyboardState = () => {
      if (!uiRoot || isDestroyed) return;
      const vv = win.visualViewport;
      const fullH = win.innerHeight || (vv && vv.height) || 640;
      const vvH = (vv && vv.height) || fullH;
      const shrunkByKeyboard = vvH < fullH * 0.78 && fullH - vvH > 110;
      const inputFocused = isFormControlActiveInBody();
      const shouldCompact = Boolean(store.getState().modalOpen && shrunkByKeyboard && inputFocused);
      uiRoot.classList.toggle('kb-compact', shouldCompact);
    };

    focusCompactHandler = () => {
      setTimeout(evaluateKeyboardState, 60);
    };
    uiRoot.addEventListener('focusin', focusCompactHandler);
    uiRoot.addEventListener('focusout', focusCompactHandler);
  }

  function bindDelegatedUIEvents() {
    if (!uiRoot) return;

    if (bodyEl) {
      bodyEl.addEventListener(
        'scroll',
        () => {
          if (isRestoringBodyScroll || !store.getState().modalOpen) return;
          if (!backdropEl || backdropEl.style.display === 'none') return;
          const k = lastRenderedScrollKey || getActiveScrollMemoryKey();
          store.getState().scrollPositions[k] = bodyEl.scrollTop;
        },
        { passive: true }
      );
    }

    if (backdropEl) {
      backdropEl.addEventListener('click', (ev) => {
        if (ev.target && ev.target.getAttribute && ev.target.getAttribute('data-role') === 'submodal-mask') {
          const curSub = store.getState().activeSubModal;
          if (curSub && curSub.type === 'onboarding') {
            return;
          }
          store.setState({ activeSubModal: null, packModalUrlHelpOpen: false }, 'ui:close_submodal');
          refreshUI();
          return;
        }
        if (ev.target === backdropEl && !store.getState().settings.isFullscreen) {
          saveCurrentBodyScrollPosition();
          const curSt = store.getState();
          if (curSt.activeSubModal && curSt.activeSubModal.type === 'onboarding') {
            markOnboardingDoneIfNeeded();
          }
          const preferMini = Boolean(curSt.settings.preferMiniMode);
          if (preferMini) lastMiniOpenedAt = Date.now();
          store.setState({
            modalOpen: false,
            miniOpen: preferMini,
            cacheRoleStorageFilter: '__ALL__',
            cacheGlobalStorageFilter: '__ALL__',
            confirmingKey: '',
            openDropdownKey: '',
            activeSubModal:
              curSt.activeSubModal && (curSt.activeSubModal.type === 'delete_local' || curSt.activeSubModal.type === 'onboarding')
                ? null
                : curSt.activeSubModal
          }, 'ui:backdrop_close');
          refreshUI();
        }
      });
    }

    uiRoot.addEventListener('pointerdown', (ev) => {
      const tg = ev.target && ev.target.tagName;
      if (tg === 'SELECT') lastInAppPickerAt = Date.now();
    });

    uiRoot.addEventListener('input', (ev) => {
      const t = ev.target;
      if (!t || !t.getAttribute) return;
      const role = t.getAttribute('data-role');
      if (role === 'search-input') {
        store.setState({ searchQuery: t.value }, 'ui:input_silent');
        refreshLibraryListPartial();
        return;
      }
      if (role === 'cache-role-search') {
        store.setState({ cacheCharSearch: t.value }, 'ui:input_silent');
        refreshCacheRolePartial();
        return;
      }
      if (role === 'cache-global-search') {
        store.setState({ cacheGlobalSearch: t.value }, 'ui:input_silent');
        refreshCacheGlobalPartial();
        return;
      }
      if (role === 'f-label') store.setState({ folderDraftLabel: t.value }, 'ui:input_silent');
      else if (role === 'f-keywords') store.setState({ folderDraftKeywords: t.value }, 'ui:input_silent');
      else if (role === 'url-draft-title') store.setState({ urlDraftTitle: t.value }, 'ui:input_silent');
      else if (role === 'url-draft-text') store.setState({ urlDraftText: t.value }, 'ui:input_silent');
    });

    uiRoot.addEventListener('change', async (ev) => {
      const t = ev.target;
      if (!t || !t.getAttribute) return;
      const role = t.getAttribute('data-role');
      if (role === 'search-mode') {
        store.setState({ searchMode: t.value || 'all' }, 'ui:search_mode');
        refreshLibraryListPartial();
        return;
      }

      const numKey = t.getAttribute('data-setting-num');
      if (numKey && Object.prototype.hasOwnProperty.call(store.getState().settings, numKey)) {
        if (numKey === 'autoPurgeUrlCacheDays') {
          const val = clampSettingNumber(t.value, 1, 3650, 15, true);
          t.value = String(val);
          store.updateSettings({ autoPurgeUrlCacheDays: val }, 'settings:num');
          await persistSettingsNow();
          await urlCacheManager.autoPurgeExpiredUrlBrowserCaches(true, () => libraryService.reloadViewTracks());
        } else if (numKey === 'maxUrlBrowserCacheMb') {
          const val = clampSettingNumber(t.value, 20, 4096, 200, true);
          t.value = String(val);
          store.updateSettings({ maxUrlBrowserCacheMb: val }, 'settings:num');
          await persistSettingsNow();
          await urlCacheManager.enforceUrlBrowserCacheCapacityLimit(true, () => libraryService.reloadViewTracks());
        } else {
          const val = Math.max(1, Math.min(10, Number(t.value) || 1));
          store.updateSettings({ [numKey]: val }, 'settings:num');
          await persistSettingsNow();
        }
      }
    });

    uiRoot.addEventListener('click', async (ev) => {
      if (lastFloatingTapSummonAt > 0 && Date.now() - lastFloatingTapSummonAt < 280) {
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }

      const sw = ev.target && ev.target.closest ? ev.target.closest('[data-cswitch]') : null;
      if (sw) {
        ev.stopPropagation();
        const key = sw.getAttribute('data-cswitch');
        const curSettings = store.getState().settings;
        if (key && Object.prototype.hasOwnProperty.call(curSettings, key)) {
          const nextVal = !curSettings[key];
          store.updateSettings({ [key]: nextVal }, 'settings:toggle');
          await persistSettingsNow();
          refreshUI();

          if (key === 'autoCheckExtUpdate' && nextVal && extensionUpdater) {
            extensionUpdater.checkExtensionUpdate(false);
          }
          if (key === 'showQrQuickBtn' || key === 'showWandQuickBtn') {
            if (qrHelperBridge) qrHelperBridge.syncQrHelperQuickButton();
            if (syncWandMenuQuickButton) syncWandMenuQuickButton();
          }
          if (key === 'enableAutoPurgeUrlCache' && nextVal) {
            await urlCacheManager.autoPurgeExpiredUrlBrowserCaches(true, () => libraryService.reloadViewTracks());
          }
          if (key === 'enableUrlCacheCap' && nextVal) {
            await urlCacheManager.enforceUrlBrowserCacheCapacityLimit(true, () => libraryService.reloadViewTracks());
          }
          if (
            key === 'requireFirstCardUrlConfirm' &&
            !nextVal &&
            store.getState().pendingCardPackConsent &&
            store.getState().pendingCardPackConsent.status === 'pending' &&
            stEventsBridge
          ) {
            await stEventsBridge.onCharacterOrChatChanged();
          }
          if (key === 'autoPlayOnStartup' && nextVal && !store.getState().isPlaying && stEventsBridge) {
            await stEventsBridge.onCharacterOrChatChanged({ isStartup: true });
          }
        }
        return;
      }

      const inCdrop = ev.target && ev.target.closest ? ev.target.closest('.cdrop-wrap') : null;
      if (!inCdrop && store.getState().openDropdownKey) {
        closeOpenDropdownDomOnly();
      }

      const actEl = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!actEl) return;
      ev.stopPropagation();

      const act = actEl.getAttribute('data-act');
      const id = actEl.getAttribute('data-id') || '';
      const st = store.getState();

      if (act === 'close-modal') {
        saveCurrentBodyScrollPosition();
        if (st.activeSubModal && st.activeSubModal.type === 'onboarding') {
          markOnboardingDoneIfNeeded();
        }
        const preferMini = Boolean(st.settings.preferMiniMode);
        if (preferMini) lastMiniOpenedAt = Date.now();
        store.setState({
          modalOpen: false,
          miniOpen: preferMini,
          cacheRoleStorageFilter: '__ALL__',
          cacheGlobalStorageFilter: '__ALL__',
          confirmingKey: '',
          openDropdownKey: '',
          activeSubModal:
            st.activeSubModal && (st.activeSubModal.type === 'delete_local' || st.activeSubModal.type === 'onboarding')
              ? null
              : st.activeSubModal
        }, 'ui:close_modal');
        refreshUI();
      } else if (act === 'close-mini') {
        store.setState({ miniOpen: false }, 'ui:close_mini');
        refreshUI();
      } else if (act === 'load-more-tracks') {
        const wrap = uiRoot.querySelector('[data-role="track-list-wrap"]');
        if (wrap) {
          wrap.__amRenderLimit = (Number(wrap.__amRenderLimit) || 80) + 80;
          refreshLibraryListPartial();
        }
      } else if (act === 'toggle-theme') {
        const curT = st.settings.theme || 'auto';
        const nextT = curT === 'auto' ? 'light' : curT === 'light' ? 'dark' : 'auto';
        const patch = { theme: nextT };
        if (nextT === 'auto') patch.overrideAutoAccent = false;
        store.updateSettings(patch, 'settings:theme');
        await persistSettingsNow();
        refreshUI();
        if (chatChipDecorator) chatChipDecorator.injectChatChipStyles();
        const tNames = { auto: '🎨 自动跟随酒馆美化配色', light: '☀️ 日间浅色模式', dark: '🌙 夜间深色模式' };
        notify(`已切换外观模式：${tNames[nextT]}`, 'info');
      } else if (act === 'pick-palette') {
        const pid = actEl.getAttribute('data-pal') || 'purple';
        if (THEME_PALETTES[pid]) {
          const patch = { colorPalette: pid };
          if (st.settings.theme === 'auto') patch.overrideAutoAccent = true;
          store.updateSettings(patch, 'settings:palette');
          await persistSettingsNow();
          refreshUI();
          if (chatChipDecorator) chatChipDecorator.injectChatChipStyles();
          notify(`已切换主题配色：${THEME_PALETTES[pid].label}`, 'info');
        }
      } else if (act === 'pick-app-icon') {
        const icId = actEl.getAttribute('data-icon') || 'apple';
        const foundIc = APP_ICON_PRESETS.find((p) => p.id === icId);
        if (foundIc) {
          store.updateSettings({ iconId: foundIc.id }, 'settings:icon');
          await persistSettingsNow();
          refreshUI();
          notify(`已切换音乐盒图标：${foundIc.label}`, 'info');
        }
      } else if (act === 'toggle-setting-sec') {
        const skey = actEl.getAttribute('data-skey') || '';
        if (skey) {
          const nextSecs = Object.assign({}, st.expandedSettingSecs, {
            [skey]: !st.expandedSettingSecs[skey]
          });
          store.setState({ expandedSettingSecs: nextSecs }, 'ui:toggle_setting_sec');
          refreshUI();
        }
      } else if (act === 'set-str-opt') {
        const skey = actEl.getAttribute('data-skey') || '';
        const sval = actEl.getAttribute('data-sval') || '';
        if (skey && sval && Object.prototype.hasOwnProperty.call(st.settings, skey)) {
          const patch = { [skey]: sval };
          if (skey === 'theme' && sval === 'auto') patch.overrideAutoAccent = false;
          store.updateSettings(patch, 'settings:str_opt');
          await persistSettingsNow();
          refreshUI();
          if (skey === 'tagDisplayMode' && chatChipDecorator) {
            chatChipDecorator.injectChatChipStyles();
            chatChipDecorator.decorateChatMessageTags();
          }
          if (skey === 'theme') {
            if (chatChipDecorator) chatChipDecorator.injectChatChipStyles();
            const tNames = { auto: '🎨 自动跟随酒馆美化', light: '☀️ 日间浅色模式', dark: '🌙 夜间深色模式' };
            notify(`已切换外观模式：${tNames[sval] || sval}`, 'info');
          } else if (skey === 'playFailBehavior') {
            notify(sval === 'prev' ? '已设置：播放失败时自动回播上一首' : '已设置：播放失败时自动跳过并播放下一首', 'info');
          } else if (skey === 'uiAnimationMode') {
            const animLabels = {
              auto: '✨ 智能跟随设备（手机默认防闪屏省电，电脑开启轻动效）',
              on: '✨ 开启播放动态动效',
              off: '🛡️ 已切换为全静态防闪屏省电模式（零持续动画）'
            };
            notify(`已切换动效模式：${animLabels[sval] || sval}`, 'info');
          }
        }
      } else if (act === 'toggle-pack-modal-url-help') {
        store.setState({ packModalUrlHelpOpen: !st.packModalUrlHelpOpen }, 'ui:pack_url_help');
        syncSubModalDom(modalEl, store.getState());
      } else if (act === 'continue-pack-include-custom-urls') {
        await withAsyncActionLock(asyncLocks, 'pack-include-custom', async () => {
          const modalSnap = store.getState().activeSubModal;
          store.setState({ activeSubModal: null, packModalUrlHelpOpen: false }, 'ui:pack_include_custom_continue');
          refreshUI();
          if (modalSnap && modalSnap.type === 'pack_check') {
            if (modalSnap.kind === 'card_bundle_and_export') {
              await cardBundleService.bundleAndExportCharacterCard(
                modalSnap.formatChoice || 'png',
                Boolean(modalSnap.skipBundleIfEmpty),
                {
                  allowCustomPublicUrls: true,
                  skipFailedTracks: true,
                  embedLocalFiles: modalSnap.embedLocalFiles
                }
              );
            } else {
              await cardBundleService.bundleIntoCharacterCard({
                allowCustomPublicUrls: true,
                skipFailedTracks: true,
                embedLocalFiles: modalSnap.embedLocalFiles
              });
            }
            refreshUI({ forceFullBody: true });
          }
        });
      } else if (act === 'continue-pack-skip-failed') {
        await withAsyncActionLock(asyncLocks, 'pack-skip-failed', async () => {
          const modalSnap = store.getState().activeSubModal;
          store.setState({ activeSubModal: null, packModalUrlHelpOpen: false }, 'ui:pack_skip_continue');
          refreshUI();
          if (modalSnap && modalSnap.type === 'pack_check') {
            if (modalSnap.kind === 'card_bundle_and_export') {
              await cardBundleService.bundleAndExportCharacterCard(
                modalSnap.formatChoice || 'png',
                Boolean(modalSnap.skipBundleIfEmpty),
                { skipFailedTracks: true, embedLocalFiles: modalSnap.embedLocalFiles }
              );
            } else {
              await cardBundleService.bundleIntoCharacterCard({
                skipFailedTracks: true,
                embedLocalFiles: modalSnap.embedLocalFiles
              });
            }
            refreshUI();
          }
        });
      } else if (act === 'ask-reset-defaults') {
        store.setState({ activeSubModal: { type: 'reset_confirm' } }, 'ui:ask_reset');
        syncSubModalDom(modalEl, store.getState());
      } else if (act === 'confirm-reset-defaults') {
        await withAsyncActionLock(asyncLocks, 'factory-reset', () => resetToFactoryDefaults());
      } else if (act === 'undo-factory-reset') {
        await withAsyncActionLock(asyncLocks, 'undo-reset', () => undoFactoryReset());
      } else if (act === 'check-ext-update') {
        captureOpenDraftInputs();
        await persistSettingsNow();
        if (extensionUpdater) await extensionUpdater.checkExtensionUpdate(true);
        refreshUI();
      } else if (act === 'ask-ext-update-confirm') {
        const updSnap = st.extUpdateStatus || {};
        const targetLbl = updSnap.remoteVersion
          ? `v${updSnap.remoteVersion}`
          : '最新版本';
        store.setState({
          activeSubModal: {
            type: 'ext_update_confirm',
            currentVersion: VERSION,
            targetVersionLabel: targetLbl,
            canApiUpdate: Boolean(updSnap.canApiUpdate)
          }
        }, 'ui:ask_ext_update_confirm');
        syncSubModalDom(modalEl, store.getState());
      } else if (act === 'open-ext-github-repo') {
        const updSnap = st.extUpdateStatus || {};
        const targetRepo = updSnap.remoteUrl && /^https?:\/\//i.test(updSnap.remoteUrl)
          ? updSnap.remoteUrl
          : 'https://github.com/T0Tear/st-apple-miao-musicbox';
        const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
        if (win && typeof win.open === 'function') {
          win.open(targetRepo, '_blank', 'noopener,noreferrer');
        }
        notify('已为你打开官方 GitHub 仓库页面，下载覆盖或重装均不会丢失歌单与设置', 'info');
      } else if (act === 'confirm-apply-ext-update') {
        store.setState({ activeSubModal: null }, 'ui:confirm_ext_update');
        refreshUI();
        if (extensionUpdater) await extensionUpdater.performExtensionManualUpdate();
        refreshUI();
      } else if (act === 'reload-after-ext-update') {
        if (extensionUpdater && typeof extensionUpdater.reloadPageForUpdatedExtension === 'function') {
          await extensionUpdater.reloadPageForUpdatedExtension();
        } else if (typeof globalThis.window !== 'undefined' && globalThis.window.location) {
          globalThis.window.location.reload();
        }
      } else if (act === 'toggle-mini-mode') {
        if (!st.settings.preferMiniMode) {
          saveCurrentBodyScrollPosition();
          lastMiniOpenedAt = Date.now();
          store.updateSettings({ preferMiniMode: true }, 'settings:mini_on');
          store.setState({
            modalOpen: false,
            miniOpen: true,
            cacheRoleStorageFilter: '__ALL__',
            cacheGlobalStorageFilter: '__ALL__'
          }, 'ui:enter_mini');
          await persistSettingsNow();
          refreshUI();
          notify('已开启迷你条默认模式：轻触屏幕空白处即可收起回小图标（在主页再点「迷你条」按钮可取消）', 'info');
        } else {
          store.updateSettings({ preferMiniMode: false }, 'settings:mini_off');
          store.setState({ miniOpen: false }, 'ui:exit_mini');
          await persistSettingsNow();
          refreshUI();
          notify('已取消迷你条默认模式：恢复点击悬浮图标进出主页', 'info');
        }
      } else if (act === 'toggle-fs') {
        store.updateSettings({ isFullscreen: !st.settings.isFullscreen }, 'settings:fs');
        await persistSettingsNow();
        refreshUI();
      } else if (act === 'toggle-toolbar') {
        store.updateSettings({ toolbarCollapsed: !st.settings.toolbarCollapsed }, 'settings:toolbar');
        await persistSettingsNow();
        refreshUI();
      } else if (act === 'toggle-player-strip') {
        store.updateSettings({ playerCollapsed: !st.settings.playerCollapsed }, 'settings:player_strip');
        await persistSettingsNow();
        refreshUI();
      } else if (act === 'zoom-out') {
        store.updateSettings({ uiScalePct: Math.max(70, (Number(st.settings.uiScalePct) || 100) - 10) }, 'settings:zoom');
        await persistSettingsNow();
        refreshUI();
      } else if (act === 'zoom-reset') {
        store.updateSettings({ uiScalePct: 100 }, 'settings:zoom');
        await persistSettingsNow();
        refreshUI();
      } else if (act === 'zoom-in') {
        store.updateSettings({ uiScalePct: Math.min(140, (Number(st.settings.uiScalePct) || 100) + 10) }, 'settings:zoom');
        await persistSettingsNow();
        refreshUI();
      } else if (act === 'size-preset') {
        store.updateSettings({
          sizePreset: actEl.getAttribute('data-preset') || 'normal',
          isFullscreen: false
        }, 'settings:size_preset');
        await persistSettingsNow();
        refreshUI();
      } else if (act === 'switch-tab') {
        saveCurrentBodyScrollPosition();
        const prevTab = st.activeTab;
        const nextTab = actEl.getAttribute('data-tab') || 'library';
        const patch = { activeTab: nextTab, confirmingKey: '', openDropdownKey: '' };
        // 离开缓存页切往其他任意主界面（曲库、设置、打包导出）时，自动退出红色「删除本地导入」筛选模式，防止误触不知如何关闭
        if (nextTab !== 'cache') {
          patch.cacheRoleStorageFilter = '__ALL__';
          patch.cacheGlobalStorageFilter = '__ALL__';
          if (st.activeSubModal && st.activeSubModal.type === 'delete_local') {
            patch.activeSubModal = null;
          }
        }
        // 【铁律】每次从其他页签进入缓存页时，强制将全部角色与全局分类分组默认收拢！
        if (nextTab === 'cache' && prevTab !== 'cache') {
          patch.expandedCacheGroups = {};
        }
        // 进入随卡打包页时强制清除跨角色缓存检视覆盖，防止误展示/误操作非当前聊天角色卡
        if (nextTab === 'pack') {
          patch.inspectCharOverride = null;
        }
        store.setState(patch, 'ui:switch_tab');
        refreshUI({ forceFullBody: true });

        if (nextTab === 'cache') {
          await urlCacheManager.autoPurgeExpiredUrlBrowserCaches(true, () => libraryService.reloadViewTracks());
          await libraryService.reloadViewTracks();
          await diskStore.probeAllLocalTracksAvailability(store.getState().allTracksCache);
          refreshUI({ skipIfFormActive: true });
        } else if (nextTab === 'library') {
          await libraryService.reloadViewTracks();
          await diskStore.probeAllLocalTracksAvailability(store.getState().allTracksCache);
          refreshUI({ skipIfFormActive: true });
        } else if (nextTab === 'pack') {
          const latestChar = getCurrentCharacterInfo();
          if (latestChar && latestChar.isCharacter) {
            store.setState({ currentChar: latestChar }, 'ui:sync_pack_char');
          }
          await libraryService.reloadViewTracks();
          if (cardBundleService && typeof cardBundleService.probeActiveCharacterDiskBytes === 'function') {
            await cardBundleService.probeActiveCharacterDiskBytes();
          }
          refreshUI({ skipIfFormActive: true });
        } else if (nextTab === 'plot' && st.settings.autoCheckExtUpdate && !st.extUpdateStatus.checking) {
          if (!st.extUpdateStatus.checkedAt || Date.now() - st.extUpdateStatus.checkedAt > 600000) {
            if (extensionUpdater) extensionUpdater.checkExtensionUpdate(false);
          }
        }
      } else if (act === 'switch-cache-subtab') {
        saveCurrentBodyScrollPosition();
        captureOpenDraftInputs();
        store.setState({
          cacheSubTab: actEl.getAttribute('data-sub') === 'global' ? 'global' : 'role',
          confirmingKey: ''
        }, 'ui:cache_subtab');
        refreshUI({ forceFullBody: true });
      } else if (act === 'toggle-play') {
        await playbackEngine.togglePlayPause();
      } else if (act === 'prev-track') {
        await playbackEngine.playPreviousTrack(true);
      } else if (act === 'next-track') {
        await playbackEngine.playNextTrack(true);
      } else if (act === 'cycle-loop') {
        playbackEngine.cycleLoopMode();
        await persistSettingsNow();
      } else if (act === 'toggle-mute') {
        store.updateSettings({ muted: !st.settings.muted }, 'settings:mute');
        playbackEngine.applyVolumeAndMute();
        await persistSettingsNow();
        refreshUI();
      } else if (act === 'ask-confirm') {
        store.setState({
          confirmingKey: actEl.getAttribute('data-cfm-key') || '',
          confirmingAt: Date.now()
        }, 'ui:ask_confirm');
        refreshUI();
      } else if (act === 'cancel-confirm') {
        store.setState({ confirmingKey: '' }, 'ui:cancel_confirm');
        refreshUI();
      } else if (act === 'toggle-author-mode') {
        const nextAuthor = !st.authorMode;
        store.setState({
          authorMode: nextAuthor,
          confirmingKey: '',
          openDropdownKey: '',
          editingTrackId: nextAuthor ? st.editingTrackId : null,
          editUrlTipOpenId: nextAuthor ? st.editUrlTipOpenId : null
        }, 'ui:toggle_author');
        refreshUI({ forceFullBody: true });
        notify(
          nextAuthor
            ? '🛠️ 已开启作者模式（可一键转移分类、下载外链音频、编辑曲目与管理分类）'
            : '🎧 已退出作者模式（恢复纯净听歌防误删视图）',
          'info'
        );
      } else if (act === 'view-char' || act === 'view-global') {
        saveCurrentBodyScrollPosition();
        const wantGlobal = act === 'view-global';
        store.setState({
          inspectCharOverride: null,
          viewScopeKey: wantGlobal ? '__GLOBAL__' : null,
          selectedFolderFilter: '__ALL__',
          folderDrawerOpen: false,
          openDropdownKey: '',
          confirmingKey: ''
        }, 'ui:switch_scope');
        await libraryService.reloadViewTracks();
        refreshUI({ forceFullBody: true });
      } else if (act === 'toggle-folder-manager') {
        if (st.folderDrawerOpen) {
          store.setState({ folderDrawerOpen: false, editingFolderId: null }, 'ui:close_folder_mgr');
          refreshUI({ forceFullBody: true });
        } else {
          const targetScope = resolveActiveTargetScope(st);
          const visF = getFoldersVisibleForScope(st.allFolders, targetScope.key, st.charBoundFoldersMap, st.tracks);
          const preF =
            (st.selectedFolderFilter && st.selectedFolderFilter !== '__ALL__'
              ? visF.find((f) => f.id === st.selectedFolderFilter)
              : null) || visF[0] || null;
          store.setState({
            folderDrawerOpen: true,
            openDropdownKey: '',
            urlDrawerOpen: false,
            urlGuideOpen: false,
            urlNewFolderOpen: false,
            editingFolderId: preF ? preF.id : null,
            folderDraftLabel: preF ? preF.label || '' : '',
            folderDraftColor: preF ? preF.color || '#a78bfa' : '#a78bfa',
            folderDraftKeywords: preF ? preF.keywords || '' : ''
          }, 'ui:open_folder_mgr');
          refreshUI({ forceFullBody: true });
        }
      } else if (act === 'folder-mgr-mode') {
        const targetMode = actEl.getAttribute('data-mode') || 'create';
        if (targetMode === 'create') {
          store.setState({
            editingFolderId: null,
            folderDraftLabel: '',
            folderDraftColor: '#a78bfa',
            folderDraftKeywords: '',
            confirmingKey: ''
          }, 'ui:folder_mgr_create');
        } else {
          const targetScope = resolveActiveTargetScope(st);
          const visF = getFoldersVisibleForScope(st.allFolders, targetScope.key, st.charBoundFoldersMap, st.tracks);
          const targetF =
            (st.selectedFolderFilter && st.selectedFolderFilter !== '__ALL__'
              ? visF.find((f) => f.id === st.selectedFolderFilter)
              : null) || visF[0];
          if (targetF) {
            store.setState({
              editingFolderId: targetF.id,
              folderDraftLabel: targetF.label || '',
              folderDraftColor: targetF.color || '#a78bfa',
              folderDraftKeywords: targetF.keywords || '',
              confirmingKey: ''
            }, 'ui:folder_mgr_edit');
          }
        }
        refreshUI({ skipDraftCapture: true, forceFullBody: true });
      } else if (act === 'pick-edit-folder') {
        const fid = actEl.getAttribute('data-fid') || '';
        const fObj = (st.allFolders || []).find((f) => f.id === fid);
        if (fObj) {
          store.setState({
            editingFolderId: fObj.id,
            folderDraftLabel: fObj.label || '',
            folderDraftColor: fObj.color || '#a78bfa',
            folderDraftKeywords: fObj.keywords || '',
            confirmingKey: ''
          }, 'ui:pick_edit_folder');
          refreshUI({ skipDraftCapture: true, forceFullBody: true });
        }
      } else if (act === 'close-folder-drawer') {
        store.setState({ folderDrawerOpen: false, editingFolderId: null }, 'ui:close_folder_drawer');
        refreshUI({ forceFullBody: true });
      } else if (act === 'add-preset-builtin') {
        captureOpenDraftInputs();
        const bFid = actEl.getAttribute('data-fid') || '';
        const fromUrl = actEl.getAttribute('data-from-url') === '1';
        if (bFid) {
          await libraryService.addPresetBuiltinFolderToScope(bFid, fromUrl);
          refreshUI({ forceFullBody: true });
        }
      } else if (act === 'toggle-url-new-folder') {
        captureOpenDraftInputs();
        const nextOpen = !st.urlNewFolderOpen;
        store.setState(
          Object.assign(
            { urlNewFolderOpen: nextOpen },
            nextOpen
              ? { editingFolderId: null, folderDraftLabel: '', folderDraftColor: '#a78bfa', folderDraftKeywords: '' }
              : {}
          ),
          'ui:url_new_folder'
        );
        refreshUI({ forceFullBody: true });
      } else if (act === 'save-url-new-folder') {
        captureOpenDraftInputs();
        await libraryService.saveCustomOrEditedFolder(true);
        refreshUI({ skipDraftCapture: true, forceFullBody: true });
      } else if (act === 'pick-swatch') {
        captureOpenDraftInputs();
        store.setState({ folderDraftColor: actEl.getAttribute('data-color') || '#a78bfa' }, 'ui:pick_swatch');
        refreshUI({ skipDraftCapture: true, forceFullBody: true });
      } else if (act === 'save-folder') {
        captureOpenDraftInputs();
        await libraryService.saveCustomOrEditedFolder(false);
        refreshUI({ skipDraftCapture: true, forceFullBody: true });
      } else if (act === 'del-folder') {
        if (Date.now() - st.confirmingAt < 180) return;
        store.setState({ confirmingKey: '' }, 'ui:del_folder');
        await libraryService.deleteCustomFolder(id);
        refreshUI({ forceFullBody: true });
      } else if (act === 'toggle-cdrop') {
        const ddKey = actEl.getAttribute('data-dd') || '';
        if (ddKey.startsWith('edit-mood:')) {
          const box = actEl.closest ? actEl.closest('[data-edit-box]') : null;
          if (st.openDropdownKey === ddKey) {
            closeOpenDropdownDomOnly();
            return;
          }
          closeOpenDropdownDomOnly();
          if (box) {
            store.setState({ openDropdownKey: ddKey }, 'ui:open_edit_mood_dd');
            const targetScope = resolveActiveTargetScope(st);
            const visF = getFoldersVisibleForScope(st.allFolders, targetScope.key, st.charBoundFoldersMap, st.tracks);
            const editFolders = visF.length > 0 ? visF : [BUILTIN_FOLDERS[0]];
            const moodInp = box.querySelector('[data-field="mood"]');
            const curVal = (moodInp && moodInp.value) || 'default';
            const wrap = box.querySelector('[data-role="edit-mood-wrap"]');
            const trkId = ddKey.slice('edit-mood:'.length);
            if (wrap) {
              actEl.classList.add('open');
              const menuEl = el(
                'div',
                { className: 'cdrop-menu' },
                editFolders.map((f) => {
                  const isSel = f.id === curVal;
                  return el(
                    'button',
                    {
                      type: 'button',
                      className: `cdrop-item${isSel ? ' active' : ''}`,
                      dataset: { act: 'pick-edit-track-mood', id: trkId, fid: f.id }
                    },
                    [
                      el('span', { className: 'cdrop-lbl' }, [createColorDot(f.color), el('span', { className: 'cdrop-txt' }, f.label)]),
                      isSel ? el('span', null, '✓') : null
                    ]
                  );
                })
              );
              wrap.appendChild(menuEl);
              return;
            }
          }
        }
        captureOpenDraftInputs();
        store.setState({ openDropdownKey: st.openDropdownKey === ddKey ? '' : ddKey }, 'ui:toggle_cdrop');
        refreshUI({ skipDraftCapture: true });
      } else if (act === 'pick-folder-filter') {
        store.setState({
          selectedFolderFilter: actEl.getAttribute('data-fid') || '__ALL__',
          openDropdownKey: '',
          folderDrawerOpen: false,
          confirmingKey: ''
        }, 'ui:pick_folder_filter');
        refreshUI({ forceFullBody: true });
      } else if (act === 'pick-cache-role-loc') {
        captureOpenDraftInputs();
        store.setState({
          cacheRoleStorageFilter: actEl.getAttribute('data-sfilter') || '__ALL__',
          openDropdownKey: ''
        }, 'ui:cache_role_filter');
        refreshUI({ skipDraftCapture: true, forceFullBody: true });
      } else if (act === 'pick-cache-global-loc') {
        captureOpenDraftInputs();
        store.setState({
          cacheGlobalStorageFilter: actEl.getAttribute('data-sfilter') || '__ALL__',
          openDropdownKey: ''
        }, 'ui:cache_global_filter');
        refreshUI({ skipDraftCapture: true, forceFullBody: true });
      } else if (act === 'quick-move-track-cat') {
        const targetFid = actEl.getAttribute('data-fid') || '';
        store.setState({ openDropdownKey: '' }, 'ui:quick_move_cat');
        const trk = (st.tracks || []).find((t) => t && t.id === id) || (st.allTracksCache || []).find((t) => t && t.id === id);
        if (trk && targetFid) {
          const trkScope = !trk.charKey || trk.charKey === '__GLOBAL__' ? '__GLOBAL__' : trk.charKey;
          const scopeTrks = (st.allTracksCache || []).filter((x) => (x.charKey || '__GLOBAL__') === trkScope);
          const allowedFolders = getFoldersVisibleForScope(
            libraryService.buildFoldersForScopeSync(trkScope),
            trkScope,
            st.charBoundFoldersMap,
            scopeTrks.length > 0 ? scopeTrks : [trk]
          );
          const targetFolder = allowedFolders.find((f) => f.id === targetFid);
          if (!targetFolder) {
            notify('只能在当前所属曲库内转移分类，不能跨角色音乐与全局音乐直接转移', 'warning');
            refreshUI();
            return;
          }
          if ((trk.mood || 'default') === targetFolder.id) {
            refreshUI();
            notify(`「${trk.title}」已在分类「${targetFolder.label}」中`, 'info');
            return;
          }
          const curKw = String(trk.keywords || '').trim();
          const isDefaultFolderKw =
            !curKw ||
            allowedFolders.some((f) => String(f.keywords || '').trim() === curKw) ||
            BUILTIN_FOLDERS.some((bf) => String(bf.keywords || '').trim() === curKw);
          const nextKw = isDefaultFolderKw && targetFolder.keywords ? targetFolder.keywords : trk.keywords;

          const savedTrk = await trackRepo.updateTrackMeta(trk.id, (rec) => {
            rec.mood = targetFolder.id;
            rec.keywords = nextKw;
          });
          if (st.currentTrack && st.currentTrack.id === trk.id) {
            store.setState({ currentTrack: savedTrk || trk }, 'library:move_cat_cur');
          }
          await libraryService.reloadViewTracks();
          const pool = await libraryService.getEffectiveBgmPool();
          plotDirector.syncAiDirectorPrompt(pool);
          refreshUI();
          notify(`📁 已将「${trk.title}」转移至分类「${targetFolder.label}」！`, 'success');
        } else {
          refreshUI();
        }
      } else if (act === 'open-folder-mgr-from-move') {
        store.setState({
          openDropdownKey: '',
          folderDrawerOpen: true,
          editingFolderId: null,
          folderDraftLabel: '',
          folderDraftColor: '#a78bfa',
          folderDraftKeywords: ''
        }, 'ui:open_folder_from_move');
        refreshUI({ forceFullBody: true });
      } else if (act === 'pick-url-mood') {
        captureOpenDraftInputs();
        store.setState({
          urlDraftMood: actEl.getAttribute('data-fid') || 'auto',
          openDropdownKey: ''
        }, 'ui:pick_url_mood');
        refreshUI({ skipDraftCapture: true, forceFullBody: true });
      } else if (act === 'pick-edit-track-mood') {
        const pickedFid = actEl.getAttribute('data-fid') || 'default';
        const box = uiRoot.querySelector(`[data-edit-box="${cssEscapeAttr(id)}"]`);
        closeOpenDropdownDomOnly();
        if (box) {
          const editingTrk = (st.tracks || []).find((t) => t.id === id);
          const targetScope = resolveActiveTargetScope(st);
          const editScope = (editingTrk && editingTrk.charKey) || targetScope.key;
          const scopeFolders = libraryService.buildFoldersForScopeSync(editScope);
          const moodInp = box.querySelector('[data-field="mood"]');
          if (moodInp) moodInp.value = pickedFid;
          const nextFolder =
            scopeFolders.find((f) => f.id === pickedFid) ||
            plotDirector.getFolderMetaByIdForScope(pickedFid, editScope);
          const lblSpan = box.querySelector('[data-role="edit-mood-lbl"]');
          if (lblSpan && nextFolder) {
            replaceChildrenSafe(lblSpan, [
              createColorDot(nextFolder.color),
              el('span', { className: 'cdrop-txt' }, nextFolder.label)
            ]);
          }
          const kwArea = box.querySelector('[data-field="keywords"]');
          if (kwArea && nextFolder && nextFolder.keywords) {
            const curKw = kwArea.value.trim();
            const isSomeFolderDefault =
              !curKw ||
              scopeFolders.some((f) => (f.keywords || '').trim() === curKw) ||
              BUILTIN_FOLDERS.some((bf) => (bf.keywords || '').trim() === curKw);
            if (isSomeFolderDefault) {
              kwArea.value = nextFolder.keywords;
            }
          }
        }
      } else if (act === 'set-global-sort') {
        const nextSort = actEl.getAttribute('data-sort') || 'default';
        const foundSort = GLOBAL_SORT_MODES.find((m) => m.id === nextSort);
        store.setState({ openDropdownKey: '' }, 'ui:close_sort_dd');
        if (foundSort) {
          store.updateSettings({ globalSortMode: foundSort.id }, 'settings:global_sort');
          await persistSettingsNow();
          refreshUI({ forceFullBody: true });
          notify(`已切换全局音乐排序：${foundSort.label}`, 'info');
        }
      } else if (act === 'set-char-sort') {
        const nextSort = actEl.getAttribute('data-sort') || 'default';
        const foundSort = CHAR_SORT_MODES.find((m) => m.id === nextSort);
        store.setState({ openDropdownKey: '' }, 'ui:close_sort_dd');
        if (foundSort) {
          store.updateSettings({ charSortMode: foundSort.id }, 'settings:char_sort');
          await persistSettingsNow();
          refreshUI({ forceFullBody: true });
          notify(`已切换角色音乐排序：${foundSort.label}`, 'info');
        }
      } else if (act === 'open-url-drawer') {
        const nextOpen = !st.urlDrawerOpen;
        store.setState(
          Object.assign(
            {
              urlDrawerOpen: nextOpen,
              urlGuideOpen: false,
              urlNewFolderOpen: false,
              urlImportFailures: [],
              openDropdownKey: ''
            },
            nextOpen
              ? {
                  folderDrawerOpen: false,
                  urlDraftMood:
                    st.selectedFolderFilter && st.selectedFolderFilter !== '__ALL__'
                      ? st.selectedFolderFilter
                      : 'auto'
                }
              : {}
          ),
          'ui:toggle_url_drawer'
        );
        refreshUI({ forceFullBody: true });
      } else if (act === 'toggle-url-guide') {
        captureOpenDraftInputs();
        store.setState({ urlGuideOpen: !st.urlGuideOpen }, 'ui:toggle_url_guide');
        refreshUI({ skipDraftCapture: true, forceFullBody: true });
      } else if (act === 'close-url-drawer') {
        store.setState({
          urlDrawerOpen: false,
          urlGuideOpen: false,
          urlNewFolderOpen: false,
          urlImportFailures: []
        }, 'ui:close_url_drawer');
        refreshUI({ forceFullBody: true });
      } else if (act === 'confirm-add-url') {
        await withAsyncActionLock(asyncLocks, 'add-url', async () => {
          captureOpenDraftInputs();
          const cur = store.getState();
          await libraryService.addExternalUrlTracks(cur.urlDraftText, cur.urlDraftTitle, cur.urlDraftMood, { fromUiImport: true });
          const afterSt = store.getState();
          const uTitle = uiRoot.querySelector('[data-role="url-draft-title"]');
          if (uTitle) uTitle.value = afterSt.urlDraftTitle || '';
          const uText = uiRoot.querySelector('[data-role="url-draft-text"]');
          if (uText) uText.value = afterSt.urlDraftText || '';
          refreshUI({ skipDraftCapture: true, forceFullBody: true });
        });
      } else if (act === 'import-audio') {
        const lockedImportCtx = {
          targetScope: resolveActiveTargetScope(st),
          viewScopeKey: st.viewScopeKey,
          selectedFolderFilter: st.selectedFolderFilter
        };
        lastInAppPickerAt = Date.now();
        playbackEngine.markInAppFilePickerOpened();
        playbackEngine.tryResumeSharedAudioContext();
        const activeDeck = playbackEngine.getActiveDeck();
        const standbyDeck = playbackEngine.getStandbyDeck();
        if (activeDeck) activeDeck.unlockChannels();
        if (standbyDeck) standbyDeck.unlockChannels();
        triggerLocalAudioOrPackPicker(async (entries) => {
          await libraryService.importLocalAudioFiles(entries, lockedImportCtx);
          refreshUI({ forceFullBody: true });
        });
      } else if (act === 'clear-search') {
        store.setState({ searchQuery: '' }, 'ui:clear_search');
        const inp = uiRoot.querySelector('[data-role="search-input"]');
        if (inp) inp.value = '';
        refreshLibraryListPartial();
      } else if (act === 'clear-cache-role-search') {
        const hadLoc = Boolean(st.cacheRoleStorageFilter && st.cacheRoleStorageFilter !== '__ALL__');
        store.setState({ cacheCharSearch: '', cacheRoleStorageFilter: '__ALL__' }, 'ui:clear_cache_role');
        const inp = uiRoot.querySelector('[data-role="cache-role-search"]');
        if (inp) inp.value = '';
        if (hadLoc) refreshUI({ forceFullBody: true });
        else refreshCacheRolePartial();
      } else if (act === 'clear-cache-global-search') {
        const hadLoc = Boolean(st.cacheGlobalStorageFilter && st.cacheGlobalStorageFilter !== '__ALL__');
        store.setState({ cacheGlobalSearch: '', cacheGlobalStorageFilter: '__ALL__' }, 'ui:clear_cache_glb');
        const inp = uiRoot.querySelector('[data-role="cache-global-search"]');
        if (inp) inp.value = '';
        if (hadLoc) refreshUI({ forceFullBody: true });
        else refreshCacheGlobalPartial();
      } else if (act === 'reset-filter') {
        store.setState({ searchQuery: '', selectedFolderFilter: '__ALL__' }, 'ui:reset_filter');
        refreshUI({ forceFullBody: true });
      } else if (act === 'download-url-track') {
        if (id) {
          await withAsyncActionLock(asyncLocks, `dl:${id}`, async () => {
            await libraryService.downloadUrlTrackToUserDevice(id);
            refreshUI();
          });
        }
      } else if (act === 'toggle-edit-url-tip') {
        const nextOpen = st.editUrlTipOpenId !== id;
        store.setState({ editUrlTipOpenId: nextOpen ? id : null }, 'ui:edit_url_tip_dom');
        const box = actEl.closest ? actEl.closest('[data-edit-box]') : null;
        const tipWrap = box ? box.querySelector('[data-role="edit-url-tip-wrap"]') : null;
        if (tipWrap) {
          tipWrap.style.display = nextOpen ? 'block' : 'none';
          actEl.classList.toggle('active', nextOpen);
        }
      } else if (act === 'jump-pack-track-author-edit') {
        const targetTrk =
          (st.allTracksCache || []).find((t) => t && t.id === id) ||
          (st.tracks || []).find((t) => t && t.id === id);
        if (!targetTrk) return;
        saveCurrentBodyScrollPosition();
        const trkKey = targetTrk.charKey || '__GLOBAL__';
        let nextInspectOverride = null;
        let nextViewScope = null;
        if (trkKey === '__GLOBAL__') {
          nextViewScope = '__GLOBAL__';
        } else if (!st.currentChar || !st.currentChar.isCharacter || st.currentChar.key !== trkKey) {
          nextInspectOverride = {
            key: trkKey,
            name: resolveLiveCharCardDisplayName(trkKey, targetTrk.charName),
            isCharacter: true
          };
        }
        store.setState({
          activeSubModal: null,
          packModalUrlHelpOpen: false,
          inspectCharOverride: nextInspectOverride,
          viewScopeKey: nextViewScope,
          activeTab: 'library',
          selectedFolderFilter: '__ALL__',
          searchQuery: '',
          authorMode: true,
          editingTrackId: targetTrk.id,
          editUrlTipOpenId: null,
          folderDrawerOpen: false,
          urlDrawerOpen: false,
          urlGuideOpen: false,
          openDropdownKey: '',
          confirmingKey: ''
        }, 'ui:jump_author_edit');
        await libraryService.reloadViewTracks();
        refreshUI({ forceFullBody: true });
        setTimeout(() => {
          if (!uiRoot) return;
          const cardEl = uiRoot.querySelector(`[data-track-card="${cssEscapeAttr(targetTrk.id)}"]`);
          if (cardEl && typeof cardEl.scrollIntoView === 'function') {
            try { cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
          }
        }, 50);
        notify(`🛠️ 已跳转至「${targetTrk.title || '该歌曲'}」的作者模式编辑栏，可在此修改参数或点击删除`, 'info');
      } else if (act === 'jump-edit-blocked-track') {
        const jumpId = id;
        const jumpTitle = actEl.getAttribute('data-title') || '';
        store.setState({
          activeSubModal: null,
          packModalUrlHelpOpen: false,
          activeTab: 'library',
          inspectCharOverride: null,
          viewScopeKey: null,
          selectedFolderFilter: '__ALL__',
          searchQuery: '',
          authorMode: true,
          editingTrackId: jumpId || null,
          folderDrawerOpen: false,
          urlDrawerOpen: false,
          urlGuideOpen: false,
          openDropdownKey: ''
        }, 'ui:jump_blocked_track');
        await libraryService.reloadViewTracks();
        refreshUI({ forceFullBody: true });
        if (jumpId) {
          setTimeout(() => {
            if (!uiRoot) return;
            const cardEl = uiRoot.querySelector(`[data-track-card="${cssEscapeAttr(jumpId)}"]`);
            if (cardEl && typeof cardEl.scrollIntoView === 'function') {
              try { cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
            }
            const urlField = cardEl && cardEl.querySelector ? cardEl.querySelector('[data-field="url"]') : null;
            if (urlField && typeof urlField.focus === 'function') {
              try {
                urlField.focus();
                if (typeof urlField.select === 'function') urlField.select();
              } catch (_) {}
            }
          }, 50);
          notify(`✏️ 已跳转至「${jumpTitle || '该歌曲'}」编辑页，请更换为白名单公共 HTTPS 外链`, 'info');
        }
      } else if (act === 'replace-edit-local-file') {
        if (!id) return;
        if (st.activeSubModal && st.activeSubModal.type === 'play_fail_diag') {
          store.setState({ activeSubModal: null }, 'ui:close_diag_before_relink');
          syncSubModalDom(modalEl, store.getState());
        }
        lastInAppPickerAt = Date.now();
        playbackEngine.markInAppFilePickerOpened();
        triggerLocalAudioOrPackPicker(async (entries) => {
          if (!entries || entries.length === 0) return;
          const picked = entries[0] && (entries[0].file || entries[0]);
          if (!picked || !picked.name || /\.json$/i.test(picked.name)) {
            notify('请选择有效的音频文件（如 .mp3 / .ogg / .wav / .flac / .m4a）', 'warning');
            return;
          }
          const ok = await libraryService.replaceSingleLocalTrackFile(id, picked);
          if (ok) {
            refreshUI({ forceFullBody: true });
            notify(`✅ 已将本地音频「${picked.name}」存入酒馆目录 user/files/，全浏览器永久可听`, 'success');
            const latestSt = store.getState();
            const repairedTrk =
              (latestSt.tracks || []).find((x) => x && x.id === id) ||
              (latestSt.allTracksCache || []).find((x) => x && x.id === id);
            if (repairedTrk && !latestSt.isPlaying) {
              await playbackEngine.playTrack(repairedTrk, '恢复本地播放', {
                forceReplay: true,
                _forceFreshLoad: true
              });
            }
          }
        }, true);
      } else if (act === 'play-track') {
        playbackEngine.tryResumeSharedAudioContext();
        const activeDeck = playbackEngine.getActiveDeck();
        const standbyDeck = playbackEngine.getStandbyDeck();
        if (activeDeck) activeDeck.unlockChannels();
        if (standbyDeck) standbyDeck.unlockChannels();
        const trk =
          (st.tracks || []).find((t) => t.id === id) ||
          (st.allTracksCache || []).find((t) => t.id === id);
        if (!trk) return;
        if (
          typeof playbackEngine.isTrackActivelyLoadingForPlay === 'function' &&
          playbackEngine.isTrackActivelyLoadingForPlay(trk.id)
        ) {
          const nowTs = Date.now();
          if (nowTs - lastLoadingTapHintAt > 1200) {
            lastLoadingTapHintAt = nowTs;
            const curPct =
              typeof playbackEngine.getTrackUrlLoadProgress === 'function'
                ? playbackEngine.getTrackUrlLoadProgress(trk.id)
                : 0;
            notify(
              `⏳「${trk.title || '该歌曲'}」正在加载中${curPct > 0 ? `（${curPct}%）` : ''}，加载完成后将立即播放`,
              'info'
            );
          }
          return;
        }
        if (
          st.currentTrack &&
          st.currentTrack.id === trk.id &&
          activeDeck &&
          activeDeck.hasLoadedSource() &&
          !activeDeck.hasError() &&
          activeDeck.trackId === trk.id
        ) {
          await playbackEngine.togglePlayPause();
        } else {
          await playbackEngine.playTrack(trk, '手动点播', {
            forceReplay: true,
            interactiveUiTap: true,
            _forceFreshLoad: Boolean(isTrueLocalOriginalLinkTrack(trk) && !getPackTavernDiskPath(trk))
          });
          if (store.getState().modalOpen) {
            syncSubModalDom(modalEl, store.getState());
          }
        }
      } else if (act === 'set-default') {
        if (id) {
          await libraryService.toggleTrackDefault(id);
          refreshUI();
        }
      } else if (act === 'toggle-edit') {
        const nextEditId = st.editingTrackId === id ? null : id;
        store.setState({ editingTrackId: nextEditId, editUrlTipOpenId: null }, 'ui:toggle_edit');
        refreshUI({ forceFullBody: true });
      } else if (act === 'cancel-edit') {
        store.setState({ editingTrackId: null, editUrlTipOpenId: null }, 'ui:cancel_edit');
        refreshUI({ forceFullBody: true });
      } else if (act === 'grab-cur-sec') {
        const box = uiRoot.querySelector(`[data-edit-box="${cssEscapeAttr(id)}"]`);
        if (box) {
          const inp = box.querySelector('[data-field="startSec"]');
          if (inp) inp.value = String(Math.round((playbackEngine.getCurrentTime() || 0) * 10) / 10);
        }
      } else if (act === 'save-edit') {
        const box = uiRoot.querySelector(`[data-edit-box="${cssEscapeAttr(id)}"]`);
        const trk = (st.tracks || []).find((t) => t.id === id);
        if (box && trk) {
          const titleInp = box.querySelector('[data-field="title"]');
          const urlInp = box.querySelector('[data-field="url"]');
          const moodInp = box.querySelector('[data-field="mood"]');
          const gainInp = box.querySelector('[data-field="gainPct"]');
          const startInp = box.querySelector('[data-field="startSec"]');
          const sceneInp = box.querySelector('[data-field="sceneRule"]');
          const kwInp = box.querySelector('[data-field="keywords"]');

          const prevUrl = trk.url || trk.originalUrl || '';
          const ok = await libraryService.saveTrackEdit(id, {
            title: titleInp ? titleInp.value : trk.title,
            url: urlInp && isUrlOriginTrack(trk) ? urlInp.value : undefined,
            mood: moodInp ? moodInp.value : trk.mood,
            gainPct: gainInp ? Math.max(15, Math.min(180, Number(gainInp.value) || 100)) : trk.gainPct,
            startSec: startInp ? Math.max(0, Math.min(3600, Number(startInp.value) || 0)) : trk.startSec,
            sceneRule: sceneInp ? sceneInp.value : trk.sceneRule,
            keywords: kwInp ? kwInp.value : trk.keywords
          });
          if (ok) {
            const latest = store.getState();
            if (latest.currentTrack && latest.currentTrack.id === id) {
              const activeDeck = playbackEngine.getActiveDeck();
              if (activeDeck) {
                activeDeck.trackGain = getTrackGainRatio(latest.currentTrack);
                activeDeck.applyEffectiveVolume();
              }
              const newUrl = latest.currentTrack.url || latest.currentTrack.originalUrl || '';
              if (
                urlInp &&
                isUrlOriginTrack(trk) &&
                normalizeAudioUrl(prevUrl) !== normalizeAudioUrl(newUrl) &&
                latest.isPlaying
              ) {
                await playbackEngine.playTrack(latest.currentTrack, '更新直链', {
                  forceReplay: true,
                  inPlace: true,
                  _forceFreshLoad: true
                });
              }
            }
            refreshUI({ forceFullBody: true });
          }
        }
      } else if (act === 'del-track') {
        if (Date.now() - st.confirmingAt < 180) return;
        store.setState({ confirmingKey: '' }, 'ui:del_track');
        const targetTrk =
          (st.allTracksCache || []).find((t) => t && t.id === id) ||
          (st.tracks || []).find((t) => t && t.id === id);
        const wasLocalOriginal = isTrueLocalOriginalLinkTrack(targetTrk);
        const wasPackImport = isPackImportedTrack(targetTrk);
        if ((wasLocalOriginal || wasPackImport) && !st.authorMode) {
          notify('该歌曲统一仅可在曲库开启「作者模式」后删除', 'warning');
          return;
        }
        const trkTitle = (targetTrk && targetTrk.title) || '该歌曲';
        await libraryService.deleteSingleTrackAndCache(id, false);
        refreshUI({ forceFullBody: true });
        if (wasLocalOriginal) {
          notify(`已从曲库删除本地导入歌曲「${trkTitle}」并同步清理酒馆目录对应文件`, 'info');
        } else if (wasPackImport) {
          notify(`已从曲库删除音乐包导入歌曲「${trkTitle}」`, 'info');
        } else {
          notify(`已删除「${trkTitle}」并清理对应浏览器缓存`, 'info');
        }
      } else if (act === 'toggle-cache-overview-detail') {
        store.setState({ cacheOverviewDetailOpen: !st.cacheOverviewDetailOpen }, 'ui:cache_ov_detail');
        refreshUI({ forceFullBody: true });
      } else if (act === 'toggle-cache-group') {
        const ckey = actEl.getAttribute('data-ckey') || '__GLOBAL__';
        const nextExp = Object.assign({}, st.expandedCacheGroups, {
          [ckey]: st.expandedCacheGroups[ckey] !== true
        });
        store.setState({ expandedCacheGroups: nextExp }, 'ui:toggle_cache_grp');
        refreshUI({ forceFullBody: true });
      } else if (act === 'toggle-all-role-cache') {
        const d = buildCacheManagerData(st, diskStore);
        const matched = getMatchedRoleCacheEntries(st, d.roleGroups, plotDirector.getFolderMetaByIdForScope);
        const targets = matched.length > 0 ? matched.map((e) => e.group) : d.roleGroups;
        const anyExpanded = targets.some((g) => st.expandedCacheGroups[g.key] === true);
        const nextExp = Object.assign({}, st.expandedCacheGroups);
        d.roleGroups.forEach((g) => {
          nextExp[g.key] = !anyExpanded;
        });
        store.setState({ expandedCacheGroups: nextExp }, 'ui:toggle_all_role_cache');
        refreshUI({ forceFullBody: true });
      } else if (act === 'toggle-all-global-cache') {
        const d = buildCacheManagerData(st, diskStore);
        const catGroups = buildGlobalCacheCategoryGroups(st, d.globalGroup, libraryService, plotDirector);
        const anyExpanded = catGroups.some((cg) => st.expandedCacheGroups[cg.expKey] === true);
        const nextExp = Object.assign({}, st.expandedCacheGroups);
        catGroups.forEach((cg) => {
          nextExp[cg.expKey] = !anyExpanded;
        });
        store.setState({ expandedCacheGroups: nextExp }, 'ui:toggle_all_glb_cache');
        refreshUI({ forceFullBody: true });
      } else if (act === 'cache-rebind-orphan-char') {
        if (Date.now() - st.confirmingAt < 180) return;
        const ckey = actEl.getAttribute('data-ckey') || '';
        store.setState({ confirmingKey: '' }, 'ui:rebind_orphan');
        if (ckey) {
          await libraryService.rebindOrphanedCharacterMusicToCurrent(ckey);
          refreshUI({ forceFullBody: true });
        }
      } else if (act === 'cache-del-orphan-char') {
        if (Date.now() - st.confirmingAt < 180) return;
        const ckey = actEl.getAttribute('data-ckey') || '';
        store.setState({ confirmingKey: '' }, 'ui:del_orphan');
        if (ckey) {
          await libraryService.purgeDeletedCharacterCardsData(ckey, true);
          refreshUI({ forceFullBody: true });
        }
      } else if (act === 'exec-clear-cache-group') {
        const clearKind = actEl.getAttribute('data-clear-kind') || 'global_cat';
        const ckey = actEl.getAttribute('data-ckey') || '';
        const fid = actEl.getAttribute('data-fid') || '';
        store.setState({ confirmingKey: '' }, 'ui:exec_clear_cache_group_direct');
        if (clearKind === 'role_char' && ckey) {
          await libraryService.clearCharacterMusicCache(ckey);
        } else if (fid) {
          await libraryService.clearGlobalCategoryMusicCache(fid, (m) =>
            plotDirector.getFolderMetaByIdForScope(m, '__GLOBAL__')
          );
        }
        refreshUI({ forceFullBody: true });
      } else if (act === 'clear-url-caches-only') {
        if (Date.now() - st.confirmingAt < 180) return;
        store.setState({ confirmingKey: '' }, 'ui:clear_all_url_cache');
        await libraryService.clearOnlyUrlOfflineCaches();
        refreshUI({ forceFullBody: true });
      } else if (act === 'clear-cache-url-track') {
        store.setState({ confirmingKey: '' }, 'ui:clear_cache_url_track');
        if (id) {
          const targetTrk =
            (st.allTracksCache || []).find((t) => t && t.id === id) ||
            (st.tracks || []).find((t) => t && t.id === id);
          const trkTitle = (targetTrk && targetTrk.title) || '该歌曲';
          const hadUrlCache = Boolean(targetTrk && isBrowserCachedUrlTrack(targetTrk));
          await libraryService.deleteSingleTrackAndCache(id, true);
          refreshUI({ forceFullBody: true });
          notify(
            hadUrlCache
              ? `🧹 已清除「${trkTitle}」的 URL 缓存（歌曲链接已保留）`
              : `「${trkTitle}」当前暂无已占用的 URL 缓存（如需从曲库删歌请点 🛠️）`,
            hadUrlCache ? 'success' : 'info'
          );
        }
      } else if (act === 'ask-delete-cache-local-track') {
        const targetTrk =
          (st.allTracksCache || []).find((t) => t && t.id === id) ||
          (st.tracks || []).find((t) => t && t.id === id);
        if (!targetTrk) return;
        store.setState({
          confirmingKey: '',
          activeSubModal: {
            type: 'delete_local',
            trackId: targetTrk.id,
            trackTitle: targetTrk.title || '未命名曲目',
            totalBytes: Number(targetTrk.size) || 0
          }
        }, 'ui:ask_delete_local_single');
        syncSubModalDom(modalEl, store.getState());
      } else if (act === 'execute-delete-cache-local-track') {
        await withAsyncActionLock(asyncLocks, 'exec-del-local', async () => {
          const curModal = store.getState().activeSubModal;
          store.setState({ activeSubModal: null }, 'ui:exec_delete_local');
          if (curModal && curModal.type === 'delete_local' && curModal.trackId) {
            await libraryService.deleteSingleTrackAndCache(curModal.trackId, false);
            notify(`🗑️ 已删除「${curModal.trackTitle || '该歌曲'}」并清理酒馆目录对应文件`, 'info');
          }
          refreshUI({ forceFullBody: true });
        });
      } else if (act === 'toggle-card-confirm-never-ask') {
        store.setState({ cardConfirmDontAskAgain: !st.cardConfirmDontAskAgain }, 'ui:toggle_card_never_ask');
        refreshUI({ forceFullBody: true });
      } else if (act === 'approve-card-pack' || act === 'approve-card-risky-urls') {
        const modeAct = act === 'approve-card-risky-urls' ? 'approve_with_risky' : 'approve';
        const wantNeverAskFuture = Boolean(st.cardConfirmDontAskAgain);
        if (wantNeverAskFuture) {
          store.updateSettings({ requireFirstCardUrlConfirm: false }, 'settings:card_confirm_opt_out');
          await persistSettingsNow();
        }
        const activeDeck = playbackEngine.getActiveDeck();
        const standbyDeck = playbackEngine.getStandbyDeck();
        if (activeDeck) activeDeck.unlockChannels();
        if (standbyDeck) standbyDeck.unlockChannels();
        const res = await cardBundleService.checkAndUnpackEmbedded(st.currentChar, { action: modeAct });
        const nextConsent = (res && res.consentState) || null;
        let subModalPatch =
          st.activeSubModal && st.activeSubModal.type === 'card_anomaly_prompt' ? { activeSubModal: null } : {};
        if (nextConsent && (nextConsent.status === 'risky_confirm' || nextConsent.status === 'blocked_notice')) {
          subModalPatch = {
            modalOpen: true,
            activeSubModal: Object.assign({ type: 'card_anomaly_prompt' }, nextConsent)
          };
        }
        store.setState(
          Object.assign(
            {
              pendingCardPackConsent: nextConsent,
              cardConfirmDontAskAgain: false,
              viewScopeKey: null,
              activePlayScopeKey: null
            },
            subModalPatch
          ),
          'ui:card_pack_approved'
        );
        await libraryService.reloadViewTracks();
        const pool = await libraryService.getEffectiveBgmPool();
        plotDirector.syncAiDirectorPrompt(pool);
        refreshUI({ forceFullBody: true });
        if (wantNeverAskFuture) {
          notify('已载入配乐，以后新角色卡将自动载入（可在设置恢复提示）', 'success');
        }
        const primaryCands = await libraryService.getCharacterPrimaryOrFallbackTracks();
        const curNow = store.getState();
        const alreadyOnPrimary = Boolean(
          curNow.isPlaying && curNow.currentTrack && primaryCands.some((t) => t.id === curNow.currentTrack.id)
        );
        if (primaryCands.length > 0 && !alreadyOnPrimary) {
          const def = primaryCands.find((t) => t.isDefault) || primaryCands[0];
          await playbackEngine.playTrack(def, modeAct === 'local_only' ? '载入随卡本地配乐' : '授权载入随卡配乐');
        }
      } else if (act === 'dismiss-card-anomaly') {
        const res = await cardBundleService.checkAndUnpackEmbedded(st.currentChar, { action: 'dismiss_anomaly' });
        const clearAnomalyModal =
          st.activeSubModal && st.activeSubModal.type === 'card_anomaly_prompt' ? { activeSubModal: null } : {};
        store.setState(
          Object.assign({ pendingCardPackConsent: (res && res.consentState) || null, cardConfirmDontAskAgain: false }, clearAnomalyModal),
          'ui:card_anomaly_dismissed'
        );
        refreshUI({ forceFullBody: true });
      } else if (act === 'reject-card-pack') {
        const prevStatus = st.pendingCardPackConsent && st.pendingCardPackConsent.status;
        const res = await cardBundleService.checkAndUnpackEmbedded(st.currentChar, { action: 'reject' });
        const clearAnomalyModal =
          st.activeSubModal && st.activeSubModal.type === 'card_anomaly_prompt' ? { activeSubModal: null } : {};
        store.setState(
          Object.assign({ pendingCardPackConsent: (res && res.consentState) || null, cardConfirmDontAskAgain: false }, clearAnomalyModal),
          'ui:card_pack_rejected'
        );
        refreshUI({ forceFullBody: true });
        if (prevStatus !== 'all_blocked' && prevStatus !== 'blocked_notice') {
          notify('已拒绝载入此角色卡的随卡配乐', 'info');
        }

      } else if (act === 'bundle-export-trigger') {
        if (st.exportingCard) return;
        const prefFmt = st.settings.defaultCardExportFormat || 'ask';
        if (prefFmt === 'png' || prefFmt === 'json') {
          await cardBundleService.bundleAndExportCharacterCard(prefFmt, false);
          refreshUI({ forceFullBody: true });
        } else {
          store.setState({ activeSubModal: { type: 'export_format' } }, 'ui:ask_export_fmt');
          syncSubModalDom(modalEl, store.getState());
        }
      } else if (act === 'confirm-bundle-export') {
        const chosenFmt = actEl.getAttribute('data-fmt') || 'png';
        store.setState({ activeSubModal: null }, 'ui:confirm_export_fmt');
        if (!store.getState().exportingCard) {
          await cardBundleService.bundleAndExportCharacterCard(chosenFmt, false);
          refreshUI({ forceFullBody: true });
        }
      } else if (act === 'confirm-local-embed-choice') {
        await withAsyncActionLock(asyncLocks, 'confirm-local-embed', async () => {
          const modalCtx = store.getState().activeSubModal;
          const wantEmbed = actEl.getAttribute('data-embed') === '1';
          store.setState({ activeSubModal: null }, 'ui:local_embed_confirmed');
          refreshUI();
          if (!modalCtx || modalCtx.type !== 'local_embed') return;
          if (modalCtx.kind === 'card_bundle_only') {
            await cardBundleService.bundleIntoCharacterCard({
              embedLocalFiles: wantEmbed,
              skipFailedTracks: Boolean(modalCtx.skipFailedTracks),
              allowCustomPublicUrls: Boolean(modalCtx.allowCustomPublicUrls)
            });
          } else if (modalCtx.kind === 'card_bundle_and_export') {
            if (!store.getState().exportingCard) {
              await cardBundleService.bundleAndExportCharacterCard(
                modalCtx.formatChoice || 'png',
                Boolean(modalCtx.skipBundleIfEmpty),
                {
                  embedLocalFiles: wantEmbed,
                  skipFailedTracks: Boolean(modalCtx.skipFailedTracks),
                  allowCustomPublicUrls: Boolean(modalCtx.allowCustomPublicUrls)
                }
              );
            }
          } else if (modalCtx.kind === 'music_pack') {
            await musicPackService.exportMusicPack(modalCtx.packMode || 'all', { embedLocalFiles: wantEmbed });
          }
          refreshUI({ forceFullBody: true });
        });
      } else if (act === 'relink-local-for-embed') {
        lastInAppPickerAt = Date.now();
        playbackEngine.markInAppFilePickerOpened();
        triggerLocalAudioOrPackPicker(async (entries) => {
          const modalCtx = store.getState().activeSubModal;
          if (!entries || entries.length === 0 || !modalCtx || modalCtx.type !== 'local_embed') return;
          const allTrks = await trackRepo.getAllTracks();
          let relinked = 0;
          for (let i = 0; i < entries.length; i++) {
            const f = entries[i] && entries[i].file;
            if (!f || !f.name) continue;
            if (Number(f.size) > MAX_LOCAL_DIRECT_UPLOAD_BYTES) {
              notify(`文件「${f.name}」体积（${formatBytes(f.size)}）超过本地单曲 120MB 安全上限，已跳过`, 'warning');
              continue;
            }
            const rawFnLow = String(f.name).trim().toLowerCase();
            const cleanLow = cleanTrackTitle(f.name).trim().toLowerCase();
            for (let j = 0; j < allTrks.length; j++) {
              const trk = allTrks[j];
              if (!trk || !isTrueLocalOriginalLinkTrack(trk)) continue;
              const trkFnLow = String(trk.localFileName || '').trim().toLowerCase();
              const trkTitLow = String(trk.title || '').trim().toLowerCase();
              if ((trkFnLow && trkFnLow === rawFnLow) || (trkTitLow && trkTitLow === cleanLow)) {
                const refK = getLocalRefKeyForTrack(trk, trk.id);
                const mime = f.type || trk.mime || 'audio/mpeg';
                const upLoc = await diskStore.uploadLocalAudio(refK, f, mime, f.name);
                await trackRepo.updateTrackMeta(
                  trk.id,
                  (rec) => {
                    rec.localFileName = f.name;
                    rec.mime = mime;
                    if (Number(f.size) > 0) rec.size = f.size;
                    if (upLoc.ok) {
                      rec.serverFileName = upLoc.serverFileName;
                      rec.serverPath = upLoc.serverPath;
                    }
                  },
                  upLoc.ok
                    ? { deleteBlobKeys: [refK] }
                    : { putBlob: { key: refK, blob: f, mime } }
                );
                diskStore.removeLiveSessionRef(refK);
                diskStore.setLocalTrackMissing(refK, false);
                if (!upLoc.ok) {
                  diskStore.registerLiveSessionFile(refK, f);
                }
                relinked++;
              }
            }
          }
          let nextList = [];
          if (modalCtx.kind === 'music_pack') {
            const r = await musicPackService.resolveMusicPackExportTarget(modalCtx.packMode || 'all');
            nextList = r ? r.list : [];
          } else {
            const curChar = store.getState().currentChar;
            nextList = await trackRepo.getTracksByChar(curChar.key, curChar.name);
          }
          const refreshed = await cardBundleService.inspectLocalTracksForExportPrompt(nextList);
          const curSub = store.getState().activeSubModal;
          if (curSub && curSub.type === 'local_embed') {
            const refreshedEstBytes =
              typeof cardBundleService.estimateExportOutputBytes === 'function'
                ? await cardBundleService.estimateExportOutputBytes({
                    kind: curSub.kind || 'card_bundle_and_export',
                    formatChoice: curSub.formatChoice || 'png',
                    trackList: nextList,
                    localCheck: refreshed
                  })
                : 0;
            store.setState({
              activeSubModal: Object.assign({}, curSub, {
                items: refreshed.items,
                totalBytes: refreshed.totalBytes,
                estimatedExportBytes: refreshedEstBytes || curSub.estimatedExportBytes,
                unreadableCount: refreshed.unreadableCount
              })
            }, 'ui:relinked_embed_refresh');
          }
          await libraryService.reloadViewTracks();
          refreshUI({ forceFullBody: true });
          if (relinked > 0) notify(`✅ 已成功关联 ${relinked} 首本地音乐原文件，现在可点击继续导出/打包！`, 'success');
          else notify('未匹配到同名的待关联本地歌曲，请确认所选文件名与曲目一致', 'warning');
        });
      } else if (act === 'close-submodal') {
        if (st.activeSubModal && st.activeSubModal.type === 'onboarding') {
          markOnboardingDoneIfNeeded();
        }
        store.setState({ activeSubModal: null, packModalUrlHelpOpen: false }, 'ui:close_submodal');
        syncSubModalDom(modalEl, store.getState());
      } else if (act === 'open-onboarding-guide') {
        store.setState({ activeSubModal: { type: 'onboarding', step: 0 } }, 'ui:open_onboarding');
        syncSubModalDom(modalEl, store.getState());
      } else if (act === 'onboarding-step' || act === 'onboarding-prev' || act === 'onboarding-next') {
        const curStep =
          st.activeSubModal && st.activeSubModal.type === 'onboarding'
            ? Math.max(0, Math.min(4, Math.floor(Number(st.activeSubModal.step) || 0)))
            : 0;
        let nextStep = curStep;
        if (act === 'onboarding-step') {
          nextStep = Math.max(0, Math.min(4, Math.floor(Number(actEl.getAttribute('data-step')) || 0)));
        } else if (act === 'onboarding-prev') {
          nextStep = Math.max(0, curStep - 1);
        } else {
          nextStep = Math.min(4, curStep + 1);
        }
        store.setState({ activeSubModal: { type: 'onboarding', step: nextStep } }, 'ui:onboarding_step');
        syncSubModalDom(modalEl, store.getState());
        const obCard = modalEl ? modalEl.querySelector('.submodal-card.ob-card') : null;
        if (obCard) obCard.scrollTop = 0;
      } else if (act === 'onboarding-finish') {
        markOnboardingDoneIfNeeded();
        store.setState({ activeSubModal: null }, 'ui:onboarding_finish');
        syncSubModalDom(modalEl, store.getState());
      } else if (act === 'clear-bundle') {
        if (Date.now() - st.confirmingAt < 180) return;
        store.setState({ confirmingKey: '' }, 'ui:clear_bundle');
        await cardBundleService.clearBundledCardData();
        refreshUI({ forceFullBody: true });
      } else if (act === 'toggle-bundled-cards-panel') {
        const nextOpen = !st.bundledCardsPanelOpen;
        store.setState({ bundledCardsPanelOpen: nextOpen, confirmingKey: '' }, 'ui:toggle_bundled_cards_panel');
        refreshUI({ forceFullBody: true });
        if (nextOpen && cardBundleService && typeof cardBundleService.scanAllBundledCharacterCards === 'function') {
          await cardBundleService.scanAllBundledCharacterCards({ forceRefresh: false });
          refreshUI({ skipIfFormActive: true });
        }
      } else if (act === 'rescan-bundled-cards') {
        store.setState({ confirmingKey: '' }, 'ui:rescan_bundled_cards');
        if (cardBundleService && typeof cardBundleService.scanAllBundledCharacterCards === 'function') {
          await cardBundleService.scanAllBundledCharacterCards({ forceRefresh: true });
          refreshUI({ forceFullBody: true });
        }
      } else if (act === 'clear-target-card-bundle') {
        if (Date.now() - st.confirmingAt < 180) return;
        const targetAvatar = actEl.getAttribute('data-avatar') || '';
        const targetName = actEl.getAttribute('data-cname') || '';
        store.setState({ confirmingKey: '' }, 'ui:clear_target_card_bundle');
        if (targetAvatar && cardBundleService && typeof cardBundleService.clearTargetCharacterBundledData === 'function') {
          await cardBundleService.clearTargetCharacterBundledData(targetAvatar, targetName);
          refreshUI({ forceFullBody: true });
        }
      } else if (act === 'clear-all-bundled-cards') {
        if (Date.now() - st.confirmingAt < 180) return;
        store.setState({ confirmingKey: '' }, 'ui:clear_all_bundled_cards');
        if (cardBundleService && typeof cardBundleService.clearAllScannedBundledCards === 'function') {
          await cardBundleService.clearAllScannedBundledCards();
          refreshUI({ forceFullBody: true });
        }
      } else if (act === 'toggle-qr-custom-btn') {
        const qAct = actEl.getAttribute('data-qact') || '';
        if (!qAct || !QR_CUSTOM_ACTION_CATALOG.some((c) => c.act === qAct)) return;
        const curList = sanitizeQrCustomActions(st.settings.qrCustomActions);
        const idx = curList.indexOf(qAct);
        if (idx >= 0) {
          curList.splice(idx, 1);
        } else {
          if (curList.length >= MAX_QR_CUSTOM_ACTIONS) {
            notify(`QR助手最多只能同时存在 ${MAX_QR_CUSTOM_ACTIONS} 个自定义按钮，请先取消一个已选按钮再添加`, 'warning');
            return;
          }
          curList.push(qAct);
        }
        store.updateSettings({ qrCustomActions: curList }, 'settings:qr_custom');
        await persistSettingsNow();
        if (qrHelperBridge) qrHelperBridge.syncQrHelperQuickButton();
        refreshUI();
      } else if (act === 'move-qr-custom-btn') {
        const qAct = actEl.getAttribute('data-qact') || '';
        const dir = Number(actEl.getAttribute('data-dir')) || 0;
        const curList = sanitizeQrCustomActions(st.settings.qrCustomActions);
        const idx = curList.indexOf(qAct);
        const nextIdx = idx + dir;
        if (idx >= 0 && nextIdx >= 0 && nextIdx < curList.length) {
          const tmp = curList[idx];
          curList[idx] = curList[nextIdx];
          curList[nextIdx] = tmp;
          store.updateSettings({ qrCustomActions: curList }, 'settings:qr_move');
          await persistSettingsNow();
          if (qrHelperBridge) qrHelperBridge.syncQrHelperQuickButton();
          refreshUI();
        }
      } else if (act === 'reset-qr-custom-btns') {
        store.updateSettings({ qrCustomActions: DEFAULT_QR_CUSTOM_ACTIONS.slice() }, 'settings:qr_reset');
        await persistSettingsNow();
        if (qrHelperBridge) qrHelperBridge.syncQrHelperQuickButton();
        refreshUI();
        notify('已恢复 QR助手 默认按键顺序：播放/暂停 → 下一首 → 悬浮球', 'success');
      } else if (act === 'export-char-pack') {
        await musicPackService.exportMusicPack('char');
        refreshUI();
      } else if (act === 'export-global-pack') {
        await musicPackService.exportMusicPack('global');
        refreshUI();
      } else if (act === 'export-all') {
        await musicPackService.exportMusicPack('all');
        refreshUI();
      } else if (act === 'import-pack-char' || act === 'import-pack-global' || act === 'import-pack-keep') {
        const importMode =
          act === 'import-pack-char' ? 'char' : act === 'import-pack-global' ? 'global' : 'keep';
        triggerFilePicker('.json,application/json', false, async (files) => {
          const cnt = await musicPackService.importMusicPackFile(files[0], importMode);
          refreshUI({ forceFullBody: true });
          if (importMode === 'char') {
            if (cnt > 0) notify(`✅ 已导入 ${cnt} 首歌曲到「角色音乐：${store.getState().currentChar.name}」`, 'success');
            else notify('未发现需要新增的曲目（可能已存在相同歌曲）', 'info');
          } else if (importMode === 'global') {
            if (cnt > 0) notify(`✅ 已导入 ${cnt} 首歌曲到「全局音乐：通用」`, 'success');
            else notify('未发现需要新增的曲目（可能已存在相同歌曲）', 'info');
          } else {
            if (cnt > 0) notify(`✅ 已恢复全酒馆完整备份（新增恢复 ${cnt} 首歌曲及分类配置）`, 'success');
            else notify('备份包内的歌曲均已存在，分类与设置已同步更新', 'info');
          }
        });
      }
    });
  }

  function mount() {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (!doc) return;

    const old = doc.getElementById(ROOT_HOST_ID);
    if (old) old.remove();

    hostEl = doc.createElement('div');
    hostEl.id = ROOT_HOST_ID;
    // 优先挂载到 <body>（由 getContainingBlockOffset 动态抵消任何宿主偏移），彻底消除安卓 WebView / Via 浏览器在 <html> 根节点直接挂载动画层引发的整页闪白与图层撕裂
    (doc.body || doc.documentElement).appendChild(hostEl);

    shadow = hostEl.attachShadow({ mode: 'open' });
    const styleEl = doc.createElement('style');
    styleEl.textContent = getShadowDesignSystemStyles();
    shadow.appendChild(styleEl);

    const initIconId = (store.getState().settings && store.getState().settings.iconId) || 'apple';
    toastEl = el('div', { className: 'candy-toast', dataset: { role: 'candy-toast' }, style: { display: 'none' } });
    orbNodes = createFloatingOrbElements(initIconId);
    miniNodes = createMiniBarElements(initIconId);
    chromeEl = el('div', { dataset: { region: 'chrome' } });
    bodyEl = el('div', { className: 'body', dataset: { region: 'body' } });
    gripEl = el('div', { className: 'corner-grip', title: '按住拖动自由调整窗口大小' }, '◢');
    modalEl = el('div', { className: 'modal' }, [chromeEl, bodyEl, gripEl]);
    backdropEl = el('div', { className: 'backdrop', style: { display: 'none' } }, [modalEl]);

    uiRoot = el('div', { className: 'ui-wrap' }, [
      toastEl,
      orbNodes.orbWrapEl,
      miniNodes.miniBarEl,
      backdropEl
    ]);
    shadow.appendChild(uiRoot);

    // 【宿主抽屉防误退隔离护盾】
    // 在 Shadow Root 与 Host 边界的冒泡阶段彻底吞掉所有指针/触摸/鼠标/点击事件（内部 uiRoot 委托先执行完毕，顶层 window/document 捕获阶段首触解锁也不受影响），
    // 彻底杜绝用户拖动悬浮球、点按迷你条或操作音乐盒时事件冒泡到 <html>/<body> 触发酒馆 $('html').on('touchstart mousedown') 把已打开的「用户设置 / 背景工坊 / 扩展」界面误关掉！
    const HOST_SHIELD_BUBBLE_EVENTS = [
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointercancel',
      'touchstart',
      'touchmove',
      'touchend',
      'touchcancel',
      'mousedown',
      'mouseup',
      'click',
      'dblclick',
      'contextmenu'
    ];
    const stopBubbleLeakToHostPage = (ev) => {
      if (ev && typeof ev.stopPropagation === 'function') {
        ev.stopPropagation();
      }
    };
    const shieldTargets = [shadow, hostEl];
    for (let ti = 0; ti < shieldTargets.length; ti++) {
      const tgt = shieldTargets[ti];
      if (!tgt || typeof tgt.addEventListener !== 'function') continue;
      for (let ei = 0; ei < HOST_SHIELD_BUBBLE_EVENTS.length; ei++) {
        const evtName = HOST_SHIELD_BUBBLE_EVENTS[ei];
        const opts =
          evtName === 'touchstart' || evtName === 'touchmove' ? { passive: true } : false;
        tgt.addEventListener(evtName, stopBubbleLeakToHostPage, opts);
      }
    }
    unhookHostEventShield = () => {
      for (let ti = 0; ti < shieldTargets.length; ti++) {
        const tgt = shieldTargets[ti];
        if (!tgt || typeof tgt.removeEventListener !== 'function') continue;
        for (let ei = 0; ei < HOST_SHIELD_BUBBLE_EVENTS.length; ei++) {
          tgt.removeEventListener(HOST_SHIELD_BUBBLE_EVENTS[ei], stopBubbleLeakToHostPage, false);
        }
      }
    };

    bindFloatingDrag({
      handleEl: orbNodes.orbEl,
      positionTargetEl: orbNodes.orbWrapEl,
      hostEl,
      store,
      posKey: 'orbPos',
      strictCircleHit: true,
      onSavePosition: () => persistSettingsNow(),
      onRecordTapTimestamp: (ts) => { lastFloatingTapSummonAt = ts; },
      onTapWithoutMove: () => {
        const aDeck = playbackEngine.getActiveDeck();
        const sDeck = playbackEngine.getStandbyDeck();
        if (aDeck) aDeck.unlockChannels();
        if (sDeck) sDeck.unlockChannels();
        openPrimarySurface();
      }
    });

    bindFloatingDrag({
      handleEl: miniNodes.miniBarEl,
      positionTargetEl: miniNodes.miniBarEl,
      hostEl,
      store,
      posKey: 'miniPos',
      strictCircleHit: false,
      onSavePosition: () => persistSettingsNow(),
      onRecordTapTimestamp: (ts) => { lastFloatingTapSummonAt = ts; },
      onTapWithoutMove: () => {
        const aDeck = playbackEngine.getActiveDeck();
        const sDeck = playbackEngine.getStandbyDeck();
        if (aDeck) aDeck.unlockChannels();
        if (sDeck) sDeck.unlockChannels();
        openModal();
      }
    });

    bindCornerResizeGrip({
      gripEl,
      modalEl,
      store,
      onSaveSettings: () => persistSettingsNow(),
      onResized: () => scheduleNowTitleMarqueeSync()
    });

    unhookMiniOutsideTap = bindMiniBarOutsideTapCollapse({
      miniBarEl: miniNodes.miniBarEl,
      hostEl,
      store,
      getLastMiniOpenedAt: () => lastMiniOpenedAt,
      onCollapse: () => {
        store.setState({ miniOpen: false }, 'ui:mini_outside_collapse');
        refreshUI();
      }
    });

    bindDelegatedUIEvents();
    bindSoftKeyboardAvoidance();

    themeWatcher = createSillyTavernThemeWatcher({
      store,
      getUiRoot: () => uiRoot,
      onThemeResynced: () => {
        if (chatChipDecorator) chatChipDecorator.injectChatChipStyles();
      }
    });
    themeWatcher.mount();

    if (win) {
      let lastVpW = 0;
      let lastVpH = 0;
      vpResizeHandler = () => {
        if (!uiRoot || isDestroyed) return;
        if (Date.now() - lastInAppPickerAt < 1200) return;
        const vp = getViewportSize();
        const sizeChanged = Math.abs(vp.vw - lastVpW) > 2 || Math.abs(vp.vh - lastVpH) > 2;
        lastVpW = vp.vw;
        lastVpH = vp.vh;
        syncFloatingWidgetsOnly();
        if (focusCompactHandler) focusCompactHandler();
        if (store.getState().modalOpen && sizeChanged) {
          if (backdropEl) syncBackdropToViewport(backdropEl, hostEl);
          if (modalEl) {
            modalEl.setAttribute('style', computeModalDimensionsStyle(store.getState()));
            const curSub = store.getState().activeSubModal;
            if (curSub && curSub.type === 'onboarding') {
              refreshOnboardingDashedLines(modalEl);
            }
          }
          scheduleNowTitleMarqueeSync();
        }
      };
      win.addEventListener('resize', vpResizeHandler);
      if (win.visualViewport) {
        win.visualViewport.addEventListener('resize', vpResizeHandler);
      }
      escKeyHandler = (ev) => {
        if (!uiRoot || isDestroyed || !ev || ev.key !== 'Escape') return;
        const stNow = store.getState();
        if (stNow.openDropdownKey) {
          ev.stopPropagation();
          closeOpenDropdownDomOnly();
          return;
        }
        if (stNow.activeSubModal) {
          ev.stopPropagation();
          if (stNow.activeSubModal.type === 'onboarding') {
            markOnboardingDoneIfNeeded();
          }
          store.setState({ activeSubModal: null, packModalUrlHelpOpen: false }, 'ui:esc_submodal');
          syncSubModalDom(modalEl, store.getState());
          return;
        }
        if (stNow.confirmingKey) {
          ev.stopPropagation();
          store.setState({ confirmingKey: '' }, 'ui:esc_confirm');
          refreshUI({ forceFullBody: true });
          return;
        }
        if (stNow.modalOpen) {
          ev.stopPropagation();
          saveCurrentBodyScrollPosition();
          const preferMini = Boolean(stNow.settings && stNow.settings.preferMiniMode);
          if (preferMini) lastMiniOpenedAt = Date.now();
          store.setState({
            modalOpen: false,
            miniOpen: preferMini,
            cacheRoleStorageFilter: '__ALL__',
            cacheGlobalStorageFilter: '__ALL__',
            confirmingKey: '',
            openDropdownKey: ''
          }, 'ui:esc_modal');
          refreshUI();
          return;
        }
        if (stNow.miniOpen) {
          ev.stopPropagation();
          store.setState({ miniOpen: false }, 'ui:esc_mini');
          refreshUI();
        }
      };
      win.addEventListener('keydown', escKeyHandler);
    }

    // 订阅状态与事件总线：按动作标签分层局部刷新，避免全量重绘破坏输入焦点
    unsubStore = store.subscribe((nextState, _prevState, actionTag) => {
      if (!uiRoot || isDestroyed) return;
      if (
        actionTag === 'ui:input_silent' ||
        actionTag === 'ui:draft_sync' ||
        actionTag === 'ui:scroll_memo' ||
        actionTag === 'ui:drag_move' ||
        actionTag === 'ui:resize_grip' ||
        actionTag === 'ui:slider_vol' ||
        actionTag === 'ui:slider_duck' ||
        actionTag === 'ui:slider_fade' ||
        actionTag === 'ui:close_dropdown_dom' ||
        actionTag === 'ui:edit_url_tip_dom' ||
        actionTag === 'tts_duck_factor'
      ) {
        return;
      }
      if (actionTag === 'events:unpack_checked') {
        syncFloatingWidgetsOnly();
        if (nextState.modalOpen) {
          refreshUI({ forceFullBody: true });
        }
        return;
      }
      if (actionTag === 'audio:url_load_progress') {
        if (nextState.modalOpen && nextState.activeTab === 'library') {
          syncUrlLoadingPillsInDom(uiRoot, nextState.urlLoadingProgress);
        }
        return;
      }
      if (PROGRESS_ONLY_TAGS.has(actionTag)) {
        if (nextState.modalOpen) {
          updateModalProgressDom(uiRoot, playbackEngine.getCurrentTime(), playbackEngine.getDuration());
        }
        return;
      }
      if (
        CHROME_AND_LIST_STATUS_TAGS.has(actionTag) ||
        (typeof actionTag === 'string' && actionTag.startsWith('audio:'))
      ) {
        syncFloatingWidgetsOnly();
        if (nextState.modalOpen) {
          refreshChromeOnly();
          if (nextState.activeTab === 'library') {
            refreshLibraryListPartial();
          }
          if (nextState.activeSubModal !== (_prevState && _prevState.activeSubModal)) {
            syncSubModalDom(modalEl, nextState);
          }
        }
        return;
      }
      if (typeof actionTag === 'string' && actionTag.startsWith('pack:scan_bundled_cards_')) {
        if (nextState.modalOpen && nextState.activeTab === 'pack') {
          refreshUI({ skipIfFormActive: true });
        }
        return;
      }
    });

    unsubEvents.push(
      eventBus.on('audio:progress', ({ currentTime, duration }) => {
        if (store.getState().modalOpen) {
          updateModalProgressDom(uiRoot, currentTime, duration);
        }
      }),
      eventBus.on('ui:show_switch_pill', ({ text }) => {
        if (orbNodes && orbNodes.pillEl && text) {
          showOrbSwitchPill(orbNodes.pillEl, store.getState(), text, pillTimerRef);
        }
      }),
      eventBus.on('library:local_availability_changed', () => {
        if (store.getState().modalOpen) {
          refreshUI({ skipIfFormActive: true });
        }
      }),
      eventBus.on('host:character_synced', () => {
        syncFloatingWidgetsOnly();
        if (store.getState().modalOpen) {
          refreshUI({ skipIfFormActive: true });
        }
      })
    );

    syncFloatingWidgetsOnly();
  }

  function destroy() {
    if (isDestroyed) return;
    isDestroyed = true;

    if (unsubStore) {
      unsubStore();
      unsubStore = null;
    }
    while (unsubEvents.length > 0) {
      const fn = unsubEvents.pop();
      try { fn(); } catch (_) {}
    }
    if (themeWatcher) {
      themeWatcher.destroy();
      themeWatcher = null;
    }
    if (pillTimerRef.timer) {
      clearTimeout(pillTimerRef.timer);
      pillTimerRef.timer = null;
    }
    if (toastHideTimer) {
      clearTimeout(toastHideTimer);
      toastHideTimer = null;
    }
    if (marqueeMeasureTimer) {
      clearTimeout(marqueeMeasureTimer);
      marqueeMeasureTimer = null;
    }
    if (unhookMiniOutsideTap) {
      unhookMiniOutsideTap();
      unhookMiniOutsideTap = null;
    }
    if (unhookHostEventShield) {
      unhookHostEventShield();
      unhookHostEventShield = null;
    }

    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (vpResizeHandler && win) {
      try { win.removeEventListener('resize', vpResizeHandler); } catch (_) {}
      try {
        if (win.visualViewport) win.visualViewport.removeEventListener('resize', vpResizeHandler);
      } catch (_) {}
      vpResizeHandler = null;
    }
    if (escKeyHandler && win) {
      try { win.removeEventListener('keydown', escKeyHandler); } catch (_) {}
      escKeyHandler = null;
    }
    if (focusCompactHandler && uiRoot) {
      try {
        uiRoot.removeEventListener('focusin', focusCompactHandler);
        uiRoot.removeEventListener('focusout', focusCompactHandler);
      } catch (_) {}
      focusCompactHandler = null;
    }
    if (hostEl) {
      try { hostEl.remove(); } catch (_) {}
      hostEl = null;
    } else if (typeof globalThis.document !== 'undefined' && globalThis.document) {
      const oldHost = globalThis.document.getElementById(ROOT_HOST_ID);
      if (oldHost) oldHost.remove();
    }
    shadow = null;
    uiRoot = null;
    asyncLocks.clear();
  }

  return {
    mount,
    destroy,
    openModal,
    openPrimarySurface,
    refreshUI,
    syncFloatingWidgetsOnly,
    showShadowToast,
    persistSettingsNow,
    getUiRoot: () => uiRoot,
    getShadowRoot: () => shadow,
    isLightThemeActive: () => Boolean(uiRoot && uiRoot.classList && uiRoot.classList.contains('theme-light'))
  };
}
