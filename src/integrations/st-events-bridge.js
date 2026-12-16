/**
 * @module src/integrations/st-events-bridge
 * @layer Host Integrations (Layer 4)
 * @responsibility 酒馆生命周期事件绑定/解绑（含 Bug 4 beforeinstallprompt 生命周期托管修复）、启动与切卡自动播放协调状态机
 * @dependencies ../security/url-normalizer.js, ../security/url-policy-guard.js, ../storage/tavern-disk-store.js, ./st-context.js
 * @publicExports createStEventsBridge
 */

import { normalizeAudioUrl } from '../security/url-normalizer.js?v=8.0.13';
import {
  isSafeSameOriginAudioPath,
  classifyCardShareAudioUrl,
  isTrustedPublicCardAudioUrl
} from '../security/url-policy-guard.js?v=8.0.13';
import { isUrlOriginTrack } from '../storage/tavern-disk-store.js?v=8.0.13';
import { getSTContext, getCurrentCharacterInfo } from './st-context.js?v=8.0.13';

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
  onAppReadySignal
}) {
  const unbinders = [];
  const settleTimers = [];
  const notifiedPendingCardPacks = new Set();

  let isDestroyed = false;
  let initCompleted = false;
  let pendingBootEventReplay = false;
  let stAppReadyObserved = false;
  let stAppReadyAt = 0;
  let startupAutoplayTriggered = false;
  let startupCharAutoplaySettled = false;
  let lastAudioSettledCharKey = '';
  let charChangeSeq = 0;
  const controllerBootedAt = Date.now();

  function isAlive() {
    return !isDestroyed;
  }

  function hasActivePendingCardConsent() {
    const p = store.getState().pendingCardPackConsent;
    return Boolean(p && p.status === 'pending');
  }

  function isWithinInitialBootCharSettlementWindow(nextChar) {
    if (playbackEngine.hasUserManuallyStoppedSinceBoot()) return false;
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
    const ctx = getSTContext();
    const msgCount = ctx && Array.isArray(ctx.chat) ? ctx.chat.length : 0;

    if (!isSameCharReload) {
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
        confirmingKey: '',
        activeSubModal: null,
        packModalUrlHelpOpen: false
      }, 'events:char_switched');
    } else {
      store.setState({ currentChar: nextChar, lastKnownMsgCount: msgCount }, 'events:char_reloaded');
    }

    const unpackRes = await cardBundleService.checkAndUnpackEmbedded(nextChar, {
      requireManualUrlConfirm: Boolean(store.getState().settings.requireFirstCardUrlConfirm)
    });
    if (!isCurrentSeq()) return;

    const consentState = (unpackRes && unpackRes.consentState) || null;
    store.setState({
      pendingCardPackConsent: consentState,
      bundledInfoCache: cardBundleService.findEmbeddedPackFromCardSources()
    }, 'events:unpack_checked');

    if (consentState) {
      const noticeId = `${consentState.charKey}@@${consentState.packId}@@${consentState.status}`;
      if (!notifiedPendingCardPacks.has(noticeId)) {
        notifiedPendingCardPacks.add(noticeId);
        if (notify) {
          if (consentState.status === 'pending') {
            notify(`🛡️ 检测到「${nextChar.name}」自带随卡外链配乐，点开苹果喵音乐盒确认后即可载入`, 'info');
          } else if (consentState.status === 'all_blocked') {
            notify(`🛡️ 已自动拦截「${nextChar.name}」随卡携带的 ${consentState.blockedUrlCount} 首非白名单或不安全外链`, 'warning');
          }
        }
      }
    }

    await libraryService.reloadViewTracks();
    if (!isCurrentSeq()) return;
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
    if (!isAlive() || !initCompleted) return;
    const st = store.getState();
    const liveWatchChar = getCurrentCharacterInfo();
    const silentCharChange = Boolean(
      (st.currentChar && liveWatchChar.key !== st.currentChar.key) ||
        (lastAudioSettledCharKey && liveWatchChar.key !== lastAudioSettledCharKey)
    );
    const unplayedBootChar = Boolean(
      ((liveWatchChar.isCharacter && !startupCharAutoplaySettled) ||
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
      onCharacterOrChatChanged({
        isStartup:
          (!startupCharAutoplaySettled || !startupAutoplayTriggered) &&
          !playbackEngine.hasUserManuallyStoppedSinceBoot()
      });
    }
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

    const ctx = getSTContext();
    if (!ctx || !ctx.eventSource || typeof ctx.eventSource.on !== 'function') return;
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
        if (!stAppReadyAt) stAppReadyAt = Date.now();
      }
      const tid = setTimeout(() => {
        if (!isAlive()) return;
        const st = store.getState();
        if (st.settings.autoPlayOnStartup !== false && !playbackEngine.hasUserManuallyStoppedSinceBoot()) {
          playbackEngine.tryResumeSharedAudioContext();
        }
        if (!initCompleted) {
          pendingBootEventReplay = true;
          return;
        }
        if (onSyncQrAndWandButtons) onSyncQrAndWandButtons();
        if (markFullAppReady && typeof onAppReadySignal === 'function') {
          Promise.resolve(onAppReadySignal()).catch(() => {});
        }
        const liveCh = getCurrentCharacterInfo();
        const charDiffers = Boolean(!st.currentChar || liveCh.key !== st.currentChar.key);
        const canBootPlayScopeNow = liveCh.isCharacter
          ? !startupCharAutoplaySettled
          : !startupAutoplayTriggered && !shouldDeferLobbyGlobalOnStartup(liveCh);
        const needBootPlay = Boolean(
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
              needBootPlay || (!startupCharAutoplaySettled && !playbackEngine.hasUserManuallyStoppedSinceBoot())
          });
        }
      }, 80);
      settleTimers.push(tid);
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
      const tid = setTimeout(() => {
        if (!isAlive()) return;
        if (!initCompleted) {
          pendingBootEventReplay = true;
          return;
        }
        if (onSyncQrAndWandButtons) onSyncQrAndWandButtons();
        const st = store.getState();
        const liveCh = getCurrentCharacterInfo();
        const treatAsInitialBoot = Boolean(
          st.settings.autoPlayOnStartup !== false &&
            !playbackEngine.hasUserManuallyStoppedSinceBoot() &&
            (!startupAutoplayTriggered || (liveCh.isCharacter && !startupCharAutoplaySettled))
        );
        onCharacterOrChatChanged({ isStartup: treatAsInitialBoot });
      }, 90);
      settleTimers.push(tid);
    };
    onChatOrGroupSwitch.__tag = 'chat';

    [tEv.CHAT_CHANGED, 'chat_id_changed', tEv.GROUP_UPDATED, 'group_updated'].forEach((evName) =>
      subscribe(evName, onChatOrGroupSwitch)
    );

    subscribe(tEv.CHARACTER_MESSAGE_RENDERED || tEv.MESSAGE_RECEIVED || 'character_message_rendered', () => {
      const tid = setTimeout(() => {
        if (isAlive()) plotDirector.inspectLatestMessageAndSwitch();
      }, 90);
      settleTimers.push(tid);
    });

    subscribe(tEv.USER_MESSAGE_RENDERED || 'user_message_rendered', () => {
      const tid = setTimeout(() => {
        if (isAlive() && onDecorateChatTags) onDecorateChatTags();
      }, 90);
      settleTimers.push(tid);
    });

    subscribe(tEv.MESSAGE_SWIPED || 'message_swiped', () => {
      const tid = setTimeout(() => {
        if (isAlive()) plotDirector.inspectLatestMessageAndSwitch();
      }, 100);
      settleTimers.push(tid);
    });

    subscribe(tEv.MESSAGE_EDITED || 'message_edited', () => {
      const tid = setTimeout(() => {
        if (isAlive()) plotDirector.inspectLatestMessageAndSwitch();
      }, 100);
      settleTimers.push(tid);
    });

    subscribe(tEv.MESSAGE_DELETED || 'message_deleted', () => {
      const tid = setTimeout(() => {
        if (isAlive()) floorHistory.handleFloorDeletedOrRollback();
      }, 120);
      settleTimers.push(tid);
    });

    subscribe(tEv.CHARACTER_DELETED || 'character_deleted', (payload) => {
      const tid = setTimeout(() => {
        if (isAlive()) libraryService.purgeDeletedCharacterCardsData(payload, false);
      }, 120);
      settleTimers.push(tid);
    });
  }

  async function completeBootSequence() {
    initCompleted = true;
    await onCharacterOrChatChanged({ isStartup: true });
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

    // 多阶启动守护探针：严格尊重 isPlayLoadInFlight() 与角色卡水合保护窗，绝不抢播全局歌或打断首播解码
    [220, 600, 1000, 1800, 2600, 3950, 5500, 9000].forEach((delayMs) => {
      const tid = setTimeout(() => {
        if (!isAlive() || playbackEngine.hasUserManuallyStoppedSinceBoot()) return;
        playbackEngine.bindIframeUnlockTargets();
        const st = store.getState();
        const liveCh = getCurrentCharacterInfo();
        const charChangedSilently =
          liveCh.key !== st.currentChar.key ||
          (!playbackEngine.isPlayLoadInFlight() && Boolean(lastAudioSettledCharKey) && liveCh.key !== lastAudioSettledCharKey);
        const needCharBootAutoplay = Boolean(
          ((liveCh.isCharacter && !startupCharAutoplaySettled) ||
            (!liveCh.isCharacter && !startupAutoplayTriggered && !shouldDeferLobbyGlobalOnStartup(liveCh))) &&
            st.settings.autoPlayOnStartup !== false &&
            !st.isPlaying &&
            !playbackEngine.isSilentAutoplayPending() &&
            !playbackEngine.isPlayLoadInFlight() &&
            !hasActivePendingCardConsent()
        );
        if (charChangedSilently || needCharBootAutoplay) {
          onCharacterOrChatChanged({
            isStartup:
              (!startupCharAutoplaySettled || !startupAutoplayTriggered) &&
              !playbackEngine.hasUserManuallyStoppedSinceBoot()
          });
        }
      }, delayMs);
      settleTimers.push(tid);
    });
  }

  function destroy() {
    isDestroyed = true;
    charChangeSeq++;
    while (settleTimers.length > 0) {
      clearTimeout(settleTimers.pop());
    }
    while (unbinders.length > 0) {
      const fn = unbinders.pop();
      try { fn(); } catch (_) {}
    }
  }

  return {
    bindHostEvents,
    completeBootSequence,
    onCharacterOrChatChanged,
    checkSilentCharacterDrift,
    destroy
  };
}
