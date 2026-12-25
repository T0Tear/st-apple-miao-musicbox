/**
 * @module src/integrations/st-events-bridge
 * @layer Host Integrations (Layer 4)
 * @responsibility 酒馆生命周期事件绑定/解绑（含 Bug 4 beforeinstallprompt 生命周期托管修复）、启动与切卡自动播放协调状态机
 * @dependencies ../security/url-normalizer.js, ../security/url-policy-guard.js, ../storage/tavern-disk-store.js, ./st-context.js
 * @publicExports createStEventsBridge
 */

import { normalizeAudioUrl } from '../security/url-normalizer.js?v=1.2.15';
import {
  isSafeSameOriginAudioPath,
  classifyCardShareAudioUrl,
  isTrustedPublicCardAudioUrl
} from '../security/url-policy-guard.js?v=1.2.15';
import { isUrlOriginTrack } from '../storage/tavern-disk-store.js?v=1.2.15';
import { getSTContext, getCurrentCharacterInfo } from './st-context.js?v=1.2.15';

export function createStEventsBridge({
  store,
  playbackEngine,
  libraryService,
  plotDirector,
  floorHistory,
  cardBundleService,
  diskStore,
  settingsRepo,
  notify,
  onSyncQrAndWandButtons,
  onDecorateChatTags,
  onAppReadySignal,
  onCheckHostExtensionEnabled
}) {
  const unbinders = [];
  const settleTimers = new Set();
  const notifiedPendingCardPacks = new Set();

  let isDestroyed = false;
  let initCompleted = false;
  let pendingBootEventReplay = false;
  let stAppReadyObserved = false;
  let fullCharListReady = false;
  let stAppReadyAt = 0;

  function scheduleSettledTimeout(fn, delayMs) {
    const tid = setTimeout(() => {
      settleTimers.delete(tid);
      fn();
    }, delayMs);
    settleTimers.add(tid);
    return tid;
  }
  let startupAutoplayTriggered = false;
  let startupCharAutoplaySettled = false;
  let deferredHiddenBootAutoplay = false;
  let lastAudioSettledCharKey = '';
  let charChangeSeq = 0;
  const controllerBootedAt = Date.now();

  function isAlive() {
    return !isDestroyed;
  }

  function isHostDocHidden() {
    try {
      const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
      return Boolean(doc && (doc.hidden || doc.visibilityState === 'hidden'));
    } catch (_) {
      return false;
    }
  }

  /**
   * 拦截浏览器/酒馆页面尚未加载渲染完毕（readyState === 'loading' / prerender / #preloader 全屏加载遮罩仍未收起）时的抢播：
   * 等酒馆页面真正渲染出界面（APP_READY 或 #preloader 隐藏）后再自动起播，杜绝“浏览器界面还没加出来就已经在唱了”。
   */
  function isHostBootStillLoadingUi() {
    try {
      const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
      if (!doc) return false;
      if (doc.visibilityState === 'prerender') return true;
      if (Date.now() - controllerBootedAt > 20000) return false;
      if (doc.readyState === 'loading') return true;
      if (!stAppReadyObserved && typeof doc.getElementById === 'function') {
        const preloader = doc.getElementById('preloader');
        if (preloader) {
          const inl = preloader.style || {};
          if (inl.display === 'none' || inl.visibility === 'hidden' || inl.opacity === '0') {
            return false;
          }
          if (
            preloader.classList &&
            (preloader.classList.contains('hidden') || preloader.classList.contains('displayNone'))
          ) {
            return false;
          }
          const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
          if (win && typeof win.getComputedStyle === 'function') {
            const cs = win.getComputedStyle(preloader);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) {
              return false;
            }
          }
          return true;
        }
      }
    } catch (_) {}
    return false;
  }

  function hasActivePendingCardConsent() {
    const p = store.getState().pendingCardPackConsent;
    return Boolean(p && p.status === 'pending');
  }

  function isWithinInitialBootCharSettlementWindow(nextChar) {
    if (startupCharAutoplaySettled) return false;
    return Boolean(nextChar && nextChar.isCharacter);
  }

  /**
   * 【启动防抢播全局歌】进入浏览器/酒馆前几秒，SillyTavern 常先触发 SETTINGS_LOADED_AFTER / CHARACTER_FIRST_LOAD，
   * 随后才异步拉完角色列表并自动打开上次停留的角色聊天。
   * 只要当前尚未进入角色卡（!nextChar.isCharacter）且酒馆仍在初始化窗口内，就耐心等待角色卡就绪，
   * 彻底杜绝“刚进浏览器前两秒先响全局音乐、随后才切回角色音乐”的问题；而一旦识别到角色卡则 0ms 立即播放角色音乐。
   */
  function shouldDeferLobbyGlobalOnStartup(nextChar) {
    if (!nextChar || nextChar.isCharacter) return false;
    if (startupCharAutoplaySettled || playbackEngine.hasUserManuallyStoppedSinceBoot()) return false;
    const ctx = getSTContext();
    const hasStEventBus = Boolean(ctx && ctx.eventSource && typeof ctx.eventSource.on === 'function');
    if (!hasStEventBus) return false;

    const charsNotLoaded = !Array.isArray(ctx.characters) || ctx.characters.length === 0;
    const allCached = store.getState().allTracksCache || [];
    const hasAnyCharTracks = allCached.some((t) => t && t.charKey && t.charKey !== '__GLOBAL__');
    const elapsed = Date.now() - controllerBootedAt;

    if (!stAppReadyObserved) {
      const maxPreReadyWait = charsNotLoaded || hasAnyCharTracks ? 3800 : 1600;
      if (elapsed < maxPreReadyWait) return true;
    } else if ((charsNotLoaded || hasAnyCharTracks) && stAppReadyAt > 0 && Date.now() - stAppReadyAt < 750) {
      return true;
    }
    return false;
  }

  function clearNotifiedCardPacksForCharKeys(charKeysIter) {
    const ks = Array.from(charKeysIter || []);
    if (ks.length === 0) return;
    Array.from(notifiedPendingCardPacks).forEach((entry) => {
      if (ks.some((ck) => entry.startsWith(`${ck}@@`))) {
        notifiedPendingCardPacks.delete(entry);
      }
    });
  }

  async function recheckActiveCardOnModalOpen() {
    if (!isAlive() || !initCompleted) return;
    if (libraryService && typeof libraryService.waitForPendingCharPurges === 'function') {
      await libraryService.waitForPendingCharPurges();
    }
    if (libraryService && typeof libraryService.reconcileDeletedSeenCharacters === 'function') {
      await libraryService.reconcileDeletedSeenCharacters({ allowDisappearedPurge: fullCharListReady });
    }
    if (!isAlive()) return;
    const liveChar = getCurrentCharacterInfo();
    if (!liveChar || !liveChar.isCharacter) return;
    const stNow = store.getState();
    if (stNow.inspectCharOverride) return;

    const unpackRes = await cardBundleService.checkAndUnpackEmbedded(liveChar, {
      requireManualUrlConfirm: Boolean(store.getState().settings.requireFirstCardUrlConfirm)
    });
    if (!isAlive()) return;
    const nextConsent = (unpackRes && unpackRes.consentState) || null;
    if (unpackRes && unpackRes.unpacked) {
      await libraryService.reloadViewTracks();
      const pool = await libraryService.getEffectiveBgmPool();
      plotDirector.syncAiDirectorPrompt(pool);
      store.setState(
        {
          pendingCardPackConsent: nextConsent,
          bundledInfoCache: cardBundleService.findEmbeddedPackFromCardSources(liveChar)
        },
        'events:unpack_checked'
      );
    } else if (
      nextConsent &&
      (!stNow.pendingCardPackConsent ||
        stNow.pendingCardPackConsent.charKey !== nextConsent.charKey ||
        stNow.pendingCardPackConsent.status !== nextConsent.status)
    ) {
      store.setState(
        {
          pendingCardPackConsent: nextConsent,
          bundledInfoCache: cardBundleService.findEmbeddedPackFromCardSources(liveChar)
        },
        'events:unpack_checked'
      );
    }
  }

  async function onCharacterOrChatChanged(changeOpts = {}) {
    if (!isAlive()) return;
    const mySeq = ++charChangeSeq;
    const isCurrentSeq = () => isAlive() && mySeq === charChangeSeq;

    const prevSettledKey = lastAudioSettledCharKey;
    const prevStoreCharKey = (store.getState().currentChar && store.getState().currentChar.key) || '';
    const prevKnownCharKey = prevSettledKey || prevStoreCharKey;
    const nextChar = getCurrentCharacterInfo();
    const isInitialBootArrivalOnChar =
      isWithinInitialBootCharSettlementWindow(nextChar) &&
      (prevSettledKey === '__GLOBAL__' || !prevSettledKey || Boolean(changeOpts.isStartup));
    const isStartupBoot = Boolean(changeOpts.isStartup || isInitialBootArrivalOnChar);

    const isSameCharReload = Boolean(!isStartupBoot && prevKnownCharKey && nextChar.key === prevKnownCharKey);
    const isRealCharSwitch = Boolean(!isStartupBoot && !isSameCharReload);
    const didActualCharKeyChange = Boolean(!prevStoreCharKey || nextChar.key !== prevStoreCharKey);
    const ctx = getSTContext();
    const msgCount = ctx && Array.isArray(ctx.chat) ? ctx.chat.length : 0;

    // 仅当酒馆真实切换到另一张角色卡（或从大厅进入新卡）时才重置 viewScopeKey 与打开的导入面板；
    // 同一角色下的启动复核、2.5s 看门狗或手机文件选择器返回焦点绝不抢跳用户正在浏览的「全局音乐」页签！
    if (didActualCharKeyChange) {
      const curSubBeforeSwitch = store.getState().activeSubModal;
      const preservedGlobalSubModal =
        curSubBeforeSwitch &&
        (curSubBeforeSwitch.type === 'onboarding' ||
          curSubBeforeSwitch.type === 'ext_update_confirm' ||
          curSubBeforeSwitch.type === 'reset_confirm')
          ? curSubBeforeSwitch
          : null;
      store.setState({
        currentChar: nextChar,
        lastKnownMsgCount: msgCount,
        pendingCardPackConsent: null,
        bundledInfoCache: null,
        viewScopeKey: null,
        activePlayScopeKey: null,
        inspectCharOverride: null,
        selectedFolderFilter: '__ALL__',
        folderDrawerOpen: false,
        openDropdownKey: '',
        urlDrawerOpen: false,
        urlGuideOpen: false,
        urlNewFolderOpen: false,
        urlImportFailures: [],
        confirmingKey: '',
        activeSubModal: preservedGlobalSubModal,
        packModalUrlHelpOpen: false
      }, 'events:char_switched');
    } else {
      store.setState({ currentChar: nextChar, lastKnownMsgCount: msgCount }, 'events:char_reloaded');
    }

    if (libraryService && typeof libraryService.waitForPendingCharPurges === 'function') {
      await libraryService.waitForPendingCharPurges();
      if (!isCurrentSeq()) return;
    }
    if (!isStartupBoot) {
      fullCharListReady = true;
    }
    if (libraryService && typeof libraryService.reconcileDeletedSeenCharacters === 'function') {
      await libraryService.reconcileDeletedSeenCharacters({
        allowDisappearedPurge: fullCharListReady && !isStartupBoot
      });
      if (!isCurrentSeq()) return;
    }

    const unpackRes = await cardBundleService.checkAndUnpackEmbedded(nextChar, {
      requireManualUrlConfirm: Boolean(store.getState().settings.requireFirstCardUrlConfirm)
    });
    if (!isCurrentSeq()) return;

    const consentState = (unpackRes && unpackRes.consentState) || null;
    await libraryService.reloadViewTracks();
    if (!isCurrentSeq()) return;

    let autoAnomalyModalPatch = null;
    if (consentState) {
      const noticeId = `${consentState.charKey}@@${consentState.packId}@@${consentState.status}`;
      const isFirstNotice = !notifiedPendingCardPacks.has(noticeId);
      if (isFirstNotice) {
        notifiedPendingCardPacks.add(noticeId);
        if (consentState.status === 'risky_confirm' || consentState.status === 'blocked_notice') {
          autoAnomalyModalPatch = Object.assign({ type: 'card_anomaly_prompt' }, consentState);
        }
        if (notify) {
          if (consentState.status === 'pending') {
            notify(`💡 发现随卡配乐「${nextChar.name}」，打开苹果喵音乐盒即可载入`, 'info');
          } else if (consentState.status === 'risky_confirm') {
            const rCnt = Array.isArray(consentState.riskyUrlItems) ? consentState.riskyUrlItems.length : 0;
            notify(`💡 「${nextChar.name}」随卡配乐中有 ${rCnt} 首非白名单外链，请确认是否继续导入`, 'info');
          } else if (consentState.status === 'blocked_notice' || consentState.status === 'all_blocked') {
            const hCnt = Array.isArray(consentState.hardBlockedItems)
              ? consentState.hardBlockedItems.length
              : Number(consentState.blockedUrlCount || 0);
            notify(`💡 「${nextChar.name}」随卡配乐中有 ${hCnt} 首异常链接未能导入，已列出具体原因`, 'info');
          }
        }
      }
    }

    const curBeforePatch = store.getState();
    store.setState(
      Object.assign(
        {
          pendingCardPackConsent: consentState,
          bundledInfoCache: cardBundleService.findEmbeddedPackFromCardSources(nextChar)
        },
        autoAnomalyModalPatch && !curBeforePatch.activeSubModal
          ? {
              modalOpen: true,
              activeSubModal: autoAnomalyModalPatch
            }
          : {}
      ),
      'events:unpack_checked'
    );
    if (!isCurrentSeq()) return;

    // 兼容 SillyTavern 1.12+ 角色卡浅加载（shallow -> 异步水合 ch.data.extensions）：若刚切入新卡时尚未读到内嵌配乐，360ms 与 1100ms 后自动复核一次
    if (
      nextChar.isCharacter &&
      !(unpackRes && unpackRes.unpacked) &&
      !consentState &&
      (store.getState().tracks || []).length === 0 &&
      !changeOpts._isHydrationRetry
    ) {
      [360, 1100].forEach((retryMs) => {
        scheduleSettledTimeout(() => {
          if (!isCurrentSeq()) return;
          const curSt = store.getState();
          if (
            curSt.currentChar &&
            curSt.currentChar.key === nextChar.key &&
            !curSt.pendingCardPackConsent &&
            (curSt.tracks || []).length === 0 &&
            cardBundleService.findEmbeddedPackFromCardSources(nextChar)
          ) {
            onCharacterOrChatChanged({ isStartup: Boolean(changeOpts.isStartup), _isHydrationRetry: true });
          }
        }, retryMs);
      });
    }

    const pool = await libraryService.getEffectiveBgmPool();
    if (!isCurrentSeq()) return;
    plotDirector.syncAiDirectorPrompt(pool);
    if (onDecorateChatTags) onDecorateChatTags();

    // 启动初期暂处大厅且酒馆仍在异步恢复角色卡时，不抢先播放全局音乐，彻底消除前两秒误播全局歌
    if (isStartupBoot && shouldDeferLobbyGlobalOnStartup(nextChar)) {
      return;
    }

    const st = store.getState();
    const manuallyPausedNow =
      typeof playbackEngine.isUserManuallyPaused === 'function' && playbackEngine.isUserManuallyPaused();
    // 同角色聊天重载（isSameCharReload）并非切换角色卡：若用户已暂停或当前并未在播放，绝不借 autoPlayOnCharSwitch 擅自自动起播
    const sameCharWhileIdle =
      isSameCharReload &&
      (manuallyPausedNow ||
        (!st.isPlaying && !playbackEngine.isWantPlaying() && !playbackEngine.isSilentAutoplayPending()));
    // 两大用户设置例外：
    // 1) 刷新/进入酒馆网页（isStartupBoot）：只要本次刷新后尚未按过暂停，严格以 autoPlayOnStartup 用户设置为准；
    // 2) 真正切换角色卡（isRealCharSwitch）：即使此前在上一张卡按过暂停，也严格以 autoPlayOnCharSwitch 用户设置为准！
    let shouldAutoPlayNow = false;
    if (isStartupBoot) {
      shouldAutoPlayNow =
        !playbackEngine.hasUserManuallyStoppedSinceBoot() && st.settings.autoPlayOnStartup !== false;
    } else if (isRealCharSwitch) {
      shouldAutoPlayNow = Boolean(st.settings.autoPlayOnCharSwitch);
    } else if (!sameCharWhileIdle && !manuallyPausedNow) {
      shouldAutoPlayNow = Boolean(st.settings.autoPlayOnCharSwitch);
    }

    if (!shouldAutoPlayNow) {
      deferredHiddenBootAutoplay = false;
      if (isStartupBoot) {
        startupAutoplayTriggered = true;
        if (nextChar.isCharacter && !hasActivePendingCardConsent()) {
          startupCharAutoplaySettled = true;
          playbackEngine.setStartupCharAutoplaySettled(true);
        }
      }
      if (
        !isSameCharReload &&
        st.currentTrack &&
        st.currentTrack.charKey &&
        st.currentTrack.charKey !== '__GLOBAL__' &&
        st.currentTrack.charKey !== nextChar.key
      ) {
        playbackEngine.stopPlaybackInternal(true, false);
        store.setState({ currentTrack: null }, 'events:stop_old_char_exclusive');
      }
      lastAudioSettledCharKey = nextChar.key;
      return;
    }

    // 【Bug 1 & 加载期防抢播修复】后台恢复标签页（document.hidden）或浏览器/酒馆 #preloader 尚未加载渲染出页面时：
    // 严禁提前偷跑放歌！仅记录待唤醒标记，等酒馆界面真正加载可见后再立即自动播放。
    if (isStartupBoot && (isHostDocHidden() || isHostBootStillLoadingUi())) {
      deferredHiddenBootAutoplay = true;
      lastAudioSettledCharKey = nextChar.key;
      return;
    }
    deferredHiddenBootAutoplay = false;

    let startCandidates = await libraryService.getCharacterPrimaryOrFallbackTracks();
    if (!isCurrentSeq()) return;

    startCandidates = startCandidates.filter((t) => {
      if (!t) return false;
      if (t.fromEmbeddedCard && isUrlOriginTrack(t)) {
        const u = normalizeAudioUrl(t.url || t.originalUrl || '');
        if (u && !isSafeSameOriginAudioPath(u) && !isTrustedPublicCardAudioUrl(u)) {
          return false;
        }
      }
      return true;
    });

    const curStateNow = store.getState();
    if (
      isSameCharReload &&
      playbackEngine.isWantPlaying() &&
      curStateNow.currentTrack &&
      !playbackEngine.getActiveDeck().isPaused() &&
      startCandidates.some((t) => t.id === curStateNow.currentTrack.id)
    ) {
      lastAudioSettledCharKey = nextChar.key;
      return;
    }

    if (
      startCandidates.length === 0 &&
      isStartupBoot &&
      !nextChar.isCharacter &&
      !shouldDeferLobbyGlobalOnStartup(nextChar)
    ) {
      const allSaved = curStateNow.allTracksCache || [];
      const playableSaved = allSaved.filter((t) => {
        if (!t || diskStore.isLocalTrackMarkedMissing(t)) return false;
        if (t.fromEmbeddedCard && isUrlOriginTrack(t)) {
          const u = normalizeAudioUrl(t.url || t.originalUrl || '');
          if (u && !isSafeSameOriginAudioPath(u) && !classifyCardShareAudioUrl(u).allowedNow) return false;
        }
        return true;
      });
      if (playableSaved.length > 0) {
        const lastId = await settingsRepo.getLastPlayedTrackId();
        const lastHit = lastId ? playableSaved.find((t) => t.id === lastId) : null;
        startCandidates = lastHit
          ? [lastHit].concat(playableSaved.filter((t) => t.id !== lastId))
          : playableSaved;
      }
    }

    if (startCandidates.length === 0) {
      // 当前角色与全局均无任何可播歌曲时，立即标记本次启动自播已结算，根治 2.5s 看门狗无限循环重刷导致全局页签每隔 2.5 秒自动跳回角色页签！
      startupAutoplayTriggered = true;
      if (nextChar.isCharacter && !hasActivePendingCardConsent()) {
        startupCharAutoplaySettled = true;
        playbackEngine.setStartupCharAutoplaySettled(true);
      }
      if (
        !isSameCharReload &&
        (curStateNow.isPlaying || playbackEngine.isWantPlaying() || playbackEngine.isSilentAutoplayPending())
      ) {
        playbackEngine.stopPlaybackInternal(true, false);
        store.setState({ currentTrack: null }, 'events:empty_scope_stop');
      }
      lastAudioSettledCharKey = nextChar.key;
      return;
    }

    const alreadyPlayingValidCandidate = Boolean(
      (isSameCharReload || (isStartupBoot && prevSettledKey === nextChar.key)) &&
        curStateNow.currentTrack &&
        (curStateNow.isPlaying || playbackEngine.isSilentAutoplayPending()) &&
        startCandidates.some((t) => t.id === curStateNow.currentTrack.id)
    );
    if (alreadyPlayingValidCandidate) {
      lastAudioSettledCharKey = nextChar.key;
      if (nextChar.isCharacter) {
        startupCharAutoplaySettled = true;
        playbackEngine.setStartupCharAutoplaySettled(true);
      }
      return;
    }

    startupAutoplayTriggered = true;
    const playableStart = startCandidates.filter((t) => t && !diskStore.isLocalTrackMarkedMissing(t));
    const pickList = playableStart.length > 0 ? playableStart : startCandidates;
    const defTrack = pickList.find((t) => t.isDefault) || pickList[0];

    const cutAccidentalBootLobby = Boolean(
      isInitialBootArrivalOnChar && prevSettledKey === '__GLOBAL__'
    );
    // 提前登记当前已结算角色键：防止用户在切卡曲目异步下载途中再次按暂停后被 2.5s 看门狗误判为新切卡
    lastAudioSettledCharKey = nextChar.key;
    const playOpts = Object.assign(
      {},
      cutAccidentalBootLobby ? { noCrossfade: true, inPlace: true } : {},
      isRealCharSwitch && st.settings.autoPlayOnCharSwitch ? { explicitUserUnpause: true } : {}
    );
    await playbackEngine.playTrack(
      defTrack,
      isStartupBoot ? (nextChar.isCharacter ? nextChar.name : '启动自动播放') : nextChar.name,
      playOpts
    );
    if (!isCurrentSeq()) return;
    if (nextChar.isCharacter && (store.getState().isPlaying || playbackEngine.isSilentAutoplayPending())) {
      startupCharAutoplaySettled = true;
      playbackEngine.setStartupCharAutoplaySettled(true);
    }
    await plotDirector.inspectLatestMessageAndSwitch();
  }

  function checkSilentCharacterDrift() {
    if (!isAlive() || !initCompleted) return false;
    if (onCheckHostExtensionEnabled && onCheckHostExtensionEnabled() === false) return false;
    if (isHostDocHidden() || isHostBootStillLoadingUi()) return false;
    const st = store.getState();
    const liveWatchChar = getCurrentCharacterInfo();
    const silentCharChange = Boolean(
      (st.currentChar && liveWatchChar.key !== st.currentChar.key) ||
        (lastAudioSettledCharKey && liveWatchChar.key !== lastAudioSettledCharKey)
    );
    const unplayedBootChar = Boolean(
      (deferredHiddenBootAutoplay ||
        (liveWatchChar.isCharacter && !startupCharAutoplaySettled) ||
        (!liveWatchChar.isCharacter &&
          !startupAutoplayTriggered &&
          !shouldDeferLobbyGlobalOnStartup(liveWatchChar))) &&
        !playbackEngine.hasUserManuallyStoppedSinceBoot() &&
        st.settings.autoPlayOnStartup !== false &&
        !st.isPlaying &&
        !playbackEngine.isSilentAutoplayPending() &&
        !playbackEngine.isPlayLoadInFlight() &&
        !playbackEngine.isWantPlaying() &&
        !hasActivePendingCardConsent()
    );
    if (silentCharChange || (unplayedBootChar && !playbackEngine.isPlayLoadInFlight())) {
      const stillInInitialBootArrival = Boolean(
        !startupAutoplayTriggered || (liveWatchChar.isCharacter && !startupCharAutoplaySettled)
      );
      onCharacterOrChatChanged({
        isStartup: stillInInitialBootArrival
      });
      return true;
    }
    return false;
  }

  function bindHostEvents() {
    // 【Bug 4 修复】将 beforeinstallprompt 监听纳入组件生命周期，在 destroy() 时完整卸载，绝不在顶层 IIFE 永久泄漏
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (win && typeof win.addEventListener === 'function') {
      const suppressPwaInstallPrompt = (ev) => {
        try {
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          if (ev && typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
        } catch (_) {}
      };
      win.addEventListener('beforeinstallprompt', suppressPwaInstallPrompt, true);
      unbinders.push(() => {
        win.removeEventListener('beforeinstallprompt', suppressPwaInstallPrompt, true);
      });
    }

    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const maybeWakeDeferredStartupAutoplay = () => {
      if (!deferredHiddenBootAutoplay) return;
      if (!isAlive() || !initCompleted || isHostDocHidden() || isHostBootStillLoadingUi()) return;
      if (onCheckHostExtensionEnabled && onCheckHostExtensionEnabled() === false) return;
      const st = store.getState();
      if (
        st.settings.autoPlayOnStartup === false ||
        playbackEngine.hasUserManuallyStoppedSinceBoot() ||
        st.isPlaying ||
        playbackEngine.isPlayLoadInFlight() ||
        hasActivePendingCardConsent()
      ) {
        deferredHiddenBootAutoplay = false;
        return;
      }
      deferredHiddenBootAutoplay = false;
      playbackEngine.tryResumeSharedAudioContext();
      onCharacterOrChatChanged({ isStartup: true });
    };
    if (doc && typeof doc.addEventListener === 'function') {
      const onHostVisWake = () => {
        if (!isHostDocHidden() && !isHostBootStillLoadingUi()) maybeWakeDeferredStartupAutoplay();
      };
      const onHostCheckboxChange = (ev) => {
        if (!isAlive() || !onCheckHostExtensionEnabled) return;
        const tgt = ev && ev.target;
        if (tgt && tgt.tagName === 'INPUT' && tgt.type === 'checkbox') {
          onCheckHostExtensionEnabled();
          scheduleSettledTimeout(() => {
            if (isAlive() && onCheckHostExtensionEnabled) onCheckHostExtensionEnabled();
          }, 60);
        }
      };
      doc.addEventListener('visibilitychange', onHostVisWake);
      doc.addEventListener('readystatechange', onHostVisWake);
      doc.addEventListener('change', onHostCheckboxChange, true);
      unbinders.push(() => {
        doc.removeEventListener('visibilitychange', onHostVisWake);
        doc.removeEventListener('readystatechange', onHostVisWake);
        doc.removeEventListener('change', onHostCheckboxChange, true);
      });
    }
    if (win && typeof win.addEventListener === 'function') {
      const onWinWake = () => {
        if (!isHostDocHidden() && !isHostBootStillLoadingUi()) maybeWakeDeferredStartupAutoplay();
      };
      win.addEventListener('pageshow', onWinWake);
      win.addEventListener('focus', onWinWake);
      win.addEventListener('load', onWinWake);
      unbinders.push(() => {
        win.removeEventListener('pageshow', onWinWake);
        win.removeEventListener('focus', onWinWake);
        win.removeEventListener('load', onWinWake);
      });
    }

    const ctx = getSTContext();
    if (!ctx || !ctx.eventSource || typeof ctx.eventSource.on !== 'function') {
      fullCharListReady = true;
      return;
    }
    const tEv = Object.assign({}, ctx.eventTypes || {}, ctx.event_types || {});
    const boundSet = new Set();

    const subscribe = (evtName, fn) => {
      if (!evtName || boundSet.has(`${evtName}::${fn.__tag || ''}`)) return;
      boundSet.add(`${evtName}::${fn.__tag || ''}`);
      ctx.eventSource.on(evtName, fn);
      unbinders.push(() => {
        if (typeof ctx.eventSource.removeListener === 'function') {
          ctx.eventSource.removeListener(evtName, fn);
        } else if (typeof ctx.eventSource.off === 'function') {
          ctx.eventSource.off(evtName, fn);
        }
      });
    };

    const runBootProgressCheck = (markFullAppReady) => {
      if (markFullAppReady) {
        stAppReadyObserved = true;
        fullCharListReady = true;
        if (!stAppReadyAt) stAppReadyAt = Date.now();
      }
      scheduleSettledTimeout(() => {
        if (!isAlive()) return;
        if (onCheckHostExtensionEnabled && onCheckHostExtensionEnabled() === false) return;
        const st = store.getState();
        const bootBlockedNow = isHostDocHidden() || isHostBootStillLoadingUi();
        if (!bootBlockedNow && st.settings.autoPlayOnStartup !== false && !playbackEngine.hasUserManuallyStoppedSinceBoot()) {
          playbackEngine.tryResumeSharedAudioContext();
        }
        if (!initCompleted) {
          pendingBootEventReplay = true;
          return;
        }
        if (onSyncQrAndWandButtons) onSyncQrAndWandButtons();
        if (markFullAppReady && libraryService && typeof libraryService.reconcileDeletedSeenCharacters === 'function') {
          Promise.resolve(libraryService.reconcileDeletedSeenCharacters({ allowDisappearedPurge: true })).catch(() => {});
        }
        if (markFullAppReady && typeof onAppReadySignal === 'function') {
          Promise.resolve(onAppReadySignal()).catch(() => {});
        }
        const liveCh = getCurrentCharacterInfo();
        const charDiffers = Boolean(!st.currentChar || liveCh.key !== st.currentChar.key);
        const canBootPlayScopeNow = liveCh.isCharacter
          ? !startupCharAutoplaySettled
          : !startupAutoplayTriggered && !shouldDeferLobbyGlobalOnStartup(liveCh);
        if (bootBlockedNow && canBootPlayScopeNow && st.settings.autoPlayOnStartup !== false && !playbackEngine.hasUserManuallyStoppedSinceBoot()) {
          deferredHiddenBootAutoplay = true;
        }
        const needBootPlay = Boolean(
          !bootBlockedNow &&
            st.settings.autoPlayOnStartup !== false &&
            !playbackEngine.hasUserManuallyStoppedSinceBoot() &&
            canBootPlayScopeNow &&
            !st.isPlaying &&
            !playbackEngine.isSilentAutoplayPending() &&
            !playbackEngine.isPlayLoadInFlight()
        );
        if (charDiffers || needBootPlay) {
          onCharacterOrChatChanged({
            isStartup:
              needBootPlay || !startupAutoplayTriggered || (liveCh.isCharacter && !startupCharAutoplaySettled)
          });
        }
      }, 80);
    };

    const onFinalAppReadySignal = () => runBootProgressCheck(true);
    onFinalAppReadySignal.__tag = 'app_ready';
    [tEv.APP_READY, 'app_ready'].forEach((evName) => subscribe(evName, onFinalAppReadySignal));

    // SETTINGS_LOADED_AFTER 与 CHARACTER_FIRST_LOAD 触发时尚未打开上次停留的角色聊天，绝不提前标记 stAppReadyObserved = true
    const onEarlyBootProgressSignal = () => runBootProgressCheck(false);
    onEarlyBootProgressSignal.__tag = 'early_boot';
    [
      tEv.CHARACTER_FIRST_LOAD, 'character_first_load',
      tEv.SETTINGS_LOADED_AFTER, 'settings_loaded_after'
    ].forEach((evName) => subscribe(evName, onEarlyBootProgressSignal));

    const onChatOrGroupSwitch = () => {
      scheduleSettledTimeout(() => {
        if (!isAlive()) return;
        if (!initCompleted) {
          pendingBootEventReplay = true;
          return;
        }
        if (onSyncQrAndWandButtons) onSyncQrAndWandButtons();
        const liveCh = getCurrentCharacterInfo();
        const treatAsInitialBoot = Boolean(
          !startupAutoplayTriggered || (liveCh.isCharacter && !startupCharAutoplaySettled)
        );
        if (!treatAsInitialBoot) {
          fullCharListReady = true;
        }
        onCharacterOrChatChanged({ isStartup: treatAsInitialBoot });
      }, 90);
    };
    onChatOrGroupSwitch.__tag = 'chat';

    [
      tEv.CHAT_CHANGED,
      'chat_id_changed',
      tEv.GROUP_UPDATED,
      'group_updated',
      tEv.CHARACTER_SELECTED,
      'character_selected',
      tEv.CHARACTER_EDITED,
      'character_edited'
    ].forEach((evName) => subscribe(evName, onChatOrGroupSwitch));

    const onCharListReloaded = () => {
      fullCharListReady = true;
      scheduleSettledTimeout(() => {
        if (!isAlive() || !initCompleted) return;
        if (libraryService && typeof libraryService.reconcileDeletedSeenCharacters === 'function') {
          libraryService.reconcileDeletedSeenCharacters({ allowDisappearedPurge: true });
        }
      }, 150);
    };
    onCharListReloaded.__tag = 'char_page_loaded';
    [tEv.CHARACTER_PAGE_LOADED, 'character_page_loaded'].forEach((evName) =>
      subscribe(evName, onCharListReloaded)
    );

    subscribe(tEv.CHARACTER_MESSAGE_RENDERED || tEv.MESSAGE_RECEIVED || 'character_message_rendered', () => {
      scheduleSettledTimeout(() => {
        if (isAlive()) plotDirector.inspectLatestMessageAndSwitch();
      }, 90);
    });

    subscribe(tEv.USER_MESSAGE_RENDERED || 'user_message_rendered', () => {
      scheduleSettledTimeout(() => {
        if (isAlive() && onDecorateChatTags) onDecorateChatTags();
      }, 90);
    });

    subscribe(tEv.MESSAGE_SWIPED || 'message_swiped', () => {
      scheduleSettledTimeout(() => {
        if (isAlive()) plotDirector.inspectLatestMessageAndSwitch();
      }, 100);
    });

    subscribe(tEv.MESSAGE_EDITED || 'message_edited', () => {
      scheduleSettledTimeout(() => {
        if (isAlive()) plotDirector.inspectLatestMessageAndSwitch();
      }, 100);
    });

    subscribe(tEv.MESSAGE_DELETED || 'message_deleted', () => {
      scheduleSettledTimeout(() => {
        if (isAlive()) floorHistory.handleFloorDeletedOrRollback();
      }, 120);
    });

    const onCharDeletedEvent = (payload, secondArg) => {
      if (!isAlive()) return;
      const liveCtxNow = getSTContext();
      const preSpliceSnapshot =
        liveCtxNow && Array.isArray(liveCtxNow.characters) ? liveCtxNow.characters.slice() : null;
      const combinedPayload = secondArg !== undefined ? [payload, secondArg] : payload;

      // 立即同步入队（force = true：不因酒馆 /api/characters/all 尚未返回而误取消本次明确删卡清理）
      if (typeof payload === 'string' && payload.trim()) {
        clearNotifiedCardPacksForCharKeys([payload.startsWith('char::') ? payload : `char::${payload.trim()}`]);
      } else if (payload && typeof payload === 'object') {
        const av = (payload.character && payload.character.avatar) || payload.avatar || payload.avatar_url;
        if (typeof av === 'string' && av.trim()) {
          clearNotifiedCardPacksForCharKeys([`char::${av.trim()}`]);
        }
      }
      Promise.resolve(libraryService.purgeDeletedCharacterCardsData(combinedPayload, true, preSpliceSnapshot)).catch(
        () => {}
      );

      fullCharListReady = true;
      // 200ms 与 900ms 后再各做一次存活角色列表快照对比兜底（覆盖批量多选删卡或仅传 id 的场景）
      [200, 900].forEach((delayMs) => {
        scheduleSettledTimeout(() => {
          if (!isAlive()) return;
          if (libraryService && typeof libraryService.reconcileDeletedSeenCharacters === 'function') {
            libraryService.reconcileDeletedSeenCharacters({ allowDisappearedPurge: true });
          }
        }, delayMs);
      });
    };
    onCharDeletedEvent.__tag = 'char_deleted';
    [tEv.CHARACTER_DELETED, 'character_deleted', 'characterDeleted'].forEach((evName) =>
      subscribe(evName, onCharDeletedEvent)
    );

    const onHostSettingsUpdated = () => {
      if (isAlive() && onCheckHostExtensionEnabled) {
        onCheckHostExtensionEnabled();
      }
    };
    onHostSettingsUpdated.__tag = 'st_settings_updated';
    [tEv.SETTINGS_UPDATED, 'settings_updated'].forEach((evName) =>
      subscribe(evName, onHostSettingsUpdated)
    );
  }

  async function completeBootSequence() {
    initCompleted = true;
    await onCharacterOrChatChanged({ isStartup: true });
    if (stAppReadyObserved && isAlive() && libraryService && typeof libraryService.reconcileDeletedSeenCharacters === 'function') {
      await libraryService.reconcileDeletedSeenCharacters({ allowDisappearedPurge: true });
    }
    if ((pendingBootEventReplay || stAppReadyObserved) && isAlive() && typeof onAppReadySignal === 'function') {
      Promise.resolve(onAppReadySignal()).catch(() => {});
    }
    if (pendingBootEventReplay && isAlive()) {
      pendingBootEventReplay = false;
      const st = store.getState();
      const postInitChar = getCurrentCharacterInfo();
      if (
        postInitChar.key !== st.currentChar.key ||
        (!st.isPlaying &&
          !playbackEngine.isSilentAutoplayPending() &&
          !playbackEngine.isPlayLoadInFlight() &&
          st.settings.autoPlayOnStartup !== false)
      ) {
        await onCharacterOrChatChanged({ isStartup: true });
      }
    }

    // 多阶启动守护探针：严格尊重 isPlayLoadInFlight()、后台隐藏态与角色卡水合保护窗，绝不在后台标签页抢播或打断首播解码
    [220, 600, 1000, 1800, 2600, 3950, 5500, 9000].forEach((delayMs) => {
      scheduleSettledTimeout(() => {
        if (!isAlive() || playbackEngine.hasUserManuallyStoppedSinceBoot()) return;
        if (onCheckHostExtensionEnabled && onCheckHostExtensionEnabled() === false) return;
        if (isHostDocHidden() || isHostBootStillLoadingUi()) {
          if (store.getState().settings.autoPlayOnStartup !== false) {
            deferredHiddenBootAutoplay = true;
          }
          return;
        }
        playbackEngine.bindIframeUnlockTargets();
        const st = store.getState();
        const liveCh = getCurrentCharacterInfo();
        const charChangedSilently =
          liveCh.key !== st.currentChar.key ||
          (!playbackEngine.isPlayLoadInFlight() && Boolean(lastAudioSettledCharKey) && liveCh.key !== lastAudioSettledCharKey);
        const needCharBootAutoplay = Boolean(
          (deferredHiddenBootAutoplay ||
            (liveCh.isCharacter && !startupCharAutoplaySettled) ||
            (!liveCh.isCharacter && !startupAutoplayTriggered && !shouldDeferLobbyGlobalOnStartup(liveCh))) &&
            st.settings.autoPlayOnStartup !== false &&
            !st.isPlaying &&
            !playbackEngine.isSilentAutoplayPending() &&
            !playbackEngine.isPlayLoadInFlight() &&
            !hasActivePendingCardConsent()
        );
        if (charChangedSilently || needCharBootAutoplay) {
          onCharacterOrChatChanged({
            isStartup: !startupAutoplayTriggered || (liveCh.isCharacter && !startupCharAutoplaySettled)
          });
        }
      }, delayMs);
    });
  }

  function destroy() {
    isDestroyed = true;
    charChangeSeq++;
    settleTimers.forEach((tid) => clearTimeout(tid));
    settleTimers.clear();
    while (unbinders.length > 0) {
      const fn = unbinders.pop();
      try { fn(); } catch (_) {}
    }
  }

  return {
    bindHostEvents,
    completeBootSequence,
    onCharacterOrChatChanged,
    recheckActiveCardOnModalOpen,
    checkSilentCharacterDrift,
    isHostBootStillLoadingUi,
    destroy
  };
}
