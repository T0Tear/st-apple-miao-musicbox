/**
 * @module src/audio/tts-ducking
 * @layer Audio Engine (Layer 3A)
 * @responsibility 智能 TTS 角色语音闪避监测器（监听非本插件持有的 HTMLMediaElement 播放与 Web Speech API，平滑渐隐并在结束后 380ms 恢复，安全支持多插件原型链式包裹卸载）
 * @dependencies (none)
 * @publicExports createTtsDuckingMonitor
 */

export function createTtsDuckingMonitor({ store, applyVolumeToDecks, onSpeakingChanged }) {
  const externalPlayingElements = new Set();
  const hookedElementCleanups = new Set();
  let duckAnimTimer = null;
  let duckReleaseTimer = null;
  let speechPollTimer = null;
  let unhookFn = null;

  function animateDuckFactor(targetFactor) {
    if (duckAnimTimer) clearInterval(duckAnimTimer);
    const start = store.getState().duckFactor;
    if (Math.abs(start - targetFactor) < 0.01) {
      store.setState({ duckFactor: targetFactor }, 'tts_duck_factor');
      applyVolumeToDecks();
      return;
    }
    const steps = 10;
    let step = 0;
    duckAnimTimer = setInterval(() => {
      step++;
      const next = start + (targetFactor - start) * (step / steps);
      store.setState({ duckFactor: next }, 'tts_duck_factor');
      applyVolumeToDecks();
      if (step >= steps) {
        clearInterval(duckAnimTimer);
        duckAnimTimer = null;
      }
    }, 28);
  }

  function isBrowserSpeechSynthSpeaking() {
    try {
      const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
      return Boolean(win && win.speechSynthesis && win.speechSynthesis.speaking);
    } catch (_) {
      return false;
    }
  }

  function recomputeTtsDuckingState() {
    externalPlayingElements.forEach((el) => {
      if (!el || el.paused || el.ended || el.muted || el.volume === 0) {
        externalPlayingElements.delete(el);
      }
    });
    const st = store.getState();
    const speakingNow =
      Boolean(st.settings && st.settings.enableTtsDucking) &&
      (externalPlayingElements.size > 0 || isBrowserSpeechSynthSpeaking());

    if (speakingNow) {
      if (duckReleaseTimer) {
        clearTimeout(duckReleaseTimer);
        duckReleaseTimer = null;
      }
      if (!st.isTtsSpeaking) {
        const ratio = Math.max(0.05, Math.min(0.9, (Number(st.settings.duckingPct) || 25) / 100));
        store.setState({ isTtsSpeaking: true }, 'tts_start');
        animateDuckFactor(ratio);
        if (onSpeakingChanged) onSpeakingChanged(true);
      }
    } else if (st.isTtsSpeaking && !duckReleaseTimer) {
      duckReleaseTimer = setTimeout(() => {
        duckReleaseTimer = null;
        const curSt = store.getState();
        const stillSpeaking =
          Boolean(curSt.settings && curSt.settings.enableTtsDucking) &&
          (externalPlayingElements.size > 0 || isBrowserSpeechSynthSpeaking());
        if (!stillSpeaking) {
          store.setState({ isTtsSpeaking: false }, 'tts_end');
          animateDuckFactor(1.0);
          if (onSpeakingChanged) onSpeakingChanged(false);
        }
      }, 380);
    }
  }

  function registerExternalMediaElement(el) {
    if (!el || el.__stBgmOwned || (el.dataset && el.dataset.stbgmOwned === '1')) return;
    if (el.muted || el.volume === 0) return;
    externalPlayingElements.add(el);
    if (!el.__stBgmHooked && typeof el.addEventListener === 'function') {
      el.__stBgmHooked = true;
      const onStop = () => {
        externalPlayingElements.delete(el);
        recomputeTtsDuckingState();
      };
      const onVolChange = () => {
        if (el.muted || el.volume === 0) {
          externalPlayingElements.delete(el);
        } else if (!el.paused && !el.ended) {
          externalPlayingElements.add(el);
        }
        recomputeTtsDuckingState();
      };
      el.addEventListener('pause', onStop);
      el.addEventListener('ended', onStop);
      el.addEventListener('emptied', onStop);
      el.addEventListener('error', onStop);
      el.addEventListener('volumechange', onVolChange);
      hookedElementCleanups.add(() => {
        el.removeEventListener('pause', onStop);
        el.removeEventListener('ended', onStop);
        el.removeEventListener('emptied', onStop);
        el.removeEventListener('error', onStop);
        el.removeEventListener('volumechange', onVolChange);
        delete el.__stBgmHooked;
      });
    }
    recomputeTtsDuckingState();
  }

  function mount() {
    if (unhookFn) return;
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (!doc || !win) return;

    const onDocPlay = (ev) => {
      const t = ev && ev.target;
      if (t && (t.tagName === 'AUDIO' || t.tagName === 'VIDEO')) {
        registerExternalMediaElement(t);
      }
    };
    doc.addEventListener('play', onDocPlay, true);
    doc.addEventListener('playing', onDocPlay, true);

    const Proto = win.HTMLMediaElement && win.HTMLMediaElement.prototype;
    let wrappedHere = false;
    let origPlayRef = null;
    let wrappedFn = null;
    if (Proto && (!Proto.__stBgmPlayWrapped || Proto.play === Proto.__stBgmOrigPlayRef)) {
      origPlayRef = Proto.play;
      wrappedHere = true;
      Proto.__stBgmPlayWrapped = true;
      Proto.__stBgmOrigPlayRef = origPlayRef;
      Proto.__stBgmActiveWatcher = registerExternalMediaElement;
      wrappedFn = function wrappedMediaPlay(...args) {
        const selfMedia = this;
        const res = origPlayRef.apply(selfMedia, args);
        try {
          const watcher = Proto.__stBgmActiveWatcher;
          if (watcher && !selfMedia.__stBgmOwned) {
            watcher(selfMedia);
            if (res && typeof res.then === 'function') {
              res.then(() => {
                if (Proto.__stBgmActiveWatcher && !selfMedia.__stBgmOwned) {
                  Proto.__stBgmActiveWatcher(selfMedia);
                }
              }).catch(() => {});
            }
          }
        } catch (_) {}
        return res;
      };
      Proto.play = wrappedFn;
    } else if (Proto) {
      Proto.__stBgmActiveWatcher = registerExternalMediaElement;
    }

    const startSpeechPoll = () => {
      if (speechPollTimer || doc.hidden) return;
      speechPollTimer = setInterval(() => {
        if (doc.hidden) {
          clearInterval(speechPollTimer);
          speechPollTimer = null;
          return;
        }
        const st = store.getState();
        if (!st.isTtsSpeaking && !(st.settings && st.settings.enableTtsDucking)) return;
        if (st.isTtsSpeaking || isBrowserSpeechSynthSpeaking()) {
          recomputeTtsDuckingState();
        }
      }, 1200);
    };
    const stopSpeechPoll = () => {
      if (speechPollTimer) {
        clearInterval(speechPollTimer);
        speechPollTimer = null;
      }
    };
    const onTtsDocVis = () => {
      if (doc.hidden) {
        stopSpeechPoll();
      } else {
        startSpeechPoll();
      }
    };
    doc.addEventListener('visibilitychange', onTtsDocVis);
    startSpeechPoll();

    unhookFn = () => {
      doc.removeEventListener('visibilitychange', onTtsDocVis);
      doc.removeEventListener('play', onDocPlay, true);
      doc.removeEventListener('playing', onDocPlay, true);
      if (Proto && Proto.__stBgmActiveWatcher === registerExternalMediaElement) {
        Proto.__stBgmActiveWatcher = null;
      }
      // 仅当 Proto.play 仍指向本实例安装的 wrappedFn 时才直接还原原型方法；
      // 若后加载的其他插件在 wrappedFn 外层继续套了包裹函数，仅置空 __stBgmActiveWatcher 保持无害透传，绝不破坏其他插件钩子！
      if (wrappedHere && Proto && origPlayRef && wrappedFn && Proto.play === wrappedFn) {
        try {
          Proto.play = origPlayRef;
          delete Proto.__stBgmPlayWrapped;
          delete Proto.__stBgmOrigPlayRef;
          delete Proto.__stBgmActiveWatcher;
        } catch (_) {}
      }
      if (speechPollTimer) {
        clearInterval(speechPollTimer);
        speechPollTimer = null;
      }
      if (duckAnimTimer) {
        clearInterval(duckAnimTimer);
        duckAnimTimer = null;
      }
      if (duckReleaseTimer) {
        clearTimeout(duckReleaseTimer);
        duckReleaseTimer = null;
      }
      hookedElementCleanups.forEach((cleanFn) => {
        try { cleanFn(); } catch (_) {}
      });
      hookedElementCleanups.clear();
      externalPlayingElements.clear();
    };
  }

  function destroy() {
    if (unhookFn) {
      unhookFn();
      unhookFn = null;
    }
  }

  return {
    mount,
    destroy,
    recomputeTtsDuckingState,
    registerExternalMediaElement
  };
}
