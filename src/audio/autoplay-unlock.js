/**
 * @module src/audio/autoplay-unlock
 * @layer Audio Engine (Layer 3A)
 * @responsibility 跨桌面/Android/iOS/Firefox/Safari/Edge WebAudio 与 HTML5 Audio 硬件输出首触解锁器
 *   （完全独立于悬浮窗开关状态，覆盖顶层窗口、文档与所有前端角色卡同源/srcdoc iframe）
 * @dependencies ./audio-deck.js
 * @publicExports UNLOCK_GESTURE_EVENTS, createAutoplayUnlockManager
 */

import { configureAmbientAudioSession } from './audio-deck.js?v=1.2.18';

export const UNLOCK_GESTURE_EVENTS = Object.freeze([
  'pointerdown', 'touchstart', 'mousedown',
  'pointerup', 'touchend', 'mouseup',
  'click', 'keydown'
]);

export function createAutoplayUnlockManager({
  getOrCreateSharedAudioContext,
  onAudioContextStateChanged,
  onUnlockGestureTriggered,
  onAnyUserGesture,
  isPausedByBackground,
  shouldSkipUnlockOnEvent
}) {
  const hookedIframeDocs = new Set();
  const hookedIframeEls = new Set();
  const trackedIframeTargets = []; // [{ target, evt, fn, capture }] 供 destroy 精确解绑

  let globalResumeGestureFn = null;
  let activeUnlockGestureFn = null;
  let unlockArmed = false;
  let unhookGlobal = null;
  let unhookArmed = null;
  let hasObservedUserGesture = false;
  let ensureIframeObserverFn = null;
  let disconnectIframeObserverFn = null;
  let wakeGlobalListenersFn = null;
  let hibernateGlobalListenersFn = null;

  function triggerAllRegisteredUnlockGestures(ev) {
    if (ev && typeof shouldSkipUnlockOnEvent === 'function' && shouldSkipUnlockOnEvent(ev)) {
      return;
    }
    hasObservedUserGesture = true;
    if (typeof globalResumeGestureFn === 'function') {
      try { globalResumeGestureFn(ev); } catch (_) {}
    }
    if (typeof activeUnlockGestureFn === 'function') {
      try { activeUnlockGestureFn(ev); } catch (_) {}
    }
  }

  function hookSingleIframeDocForUnlock(ifr) {
    if (!ifr) return;
    if (!hookedIframeEls.has(ifr) && typeof ifr.addEventListener === 'function') {
      hookedIframeEls.add(ifr);
      const onLoad = () => hookSingleIframeDocForUnlock(ifr);
      ifr.addEventListener('load', onLoad);
      trackedIframeTargets.push({ target: ifr, evt: 'load', fn: onLoad, capture: false });
    }
    let subDoc = null;
    let subWin = null;
    try {
      subWin = ifr.contentWindow || null;
      subDoc = ifr.contentDocument || (subWin && subWin.document) || null;
    } catch (_) {
      subDoc = null;
      subWin = null;
    }
    if (subDoc && !hookedIframeDocs.has(subDoc) && typeof subDoc.addEventListener === 'function') {
      hookedIframeDocs.add(subDoc);
      for (let i = 0; i < UNLOCK_GESTURE_EVENTS.length; i++) {
        const evtName = UNLOCK_GESTURE_EVENTS[i];
        try {
          subDoc.addEventListener(evtName, triggerAllRegisteredUnlockGestures, true);
          trackedIframeTargets.push({ target: subDoc, evt: evtName, fn: triggerAllRegisteredUnlockGestures, capture: true });
        } catch (_) {}
        if (subWin && typeof subWin.addEventListener === 'function') {
          try {
            subWin.addEventListener(evtName, triggerAllRegisteredUnlockGestures, true);
            trackedIframeTargets.push({ target: subWin, evt: evtName, fn: triggerAllRegisteredUnlockGestures, capture: true });
          } catch (_) {}
        }
      }
    }
  }

  function bindIframeUnlockTargets() {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    try {
      const iframes = doc.querySelectorAll('#chat iframe, iframe');
      for (let i = 0; i < iframes.length; i++) {
        hookSingleIframeDocForUnlock(iframes[i]);
      }
    } catch (_) {}
  }

  function mountGlobalUnlockListener(shouldTryResumeOnFocus) {
    if (unhookGlobal) return;
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (!doc || !win) return;

    const resumeOnceOrWhenSuspended = (ev) => {
      if (ev && typeof shouldSkipUnlockOnEvent === 'function' && shouldSkipUnlockOnEvent(ev)) {
        return;
      }
      hasObservedUserGesture = true;
      configureAmbientAudioSession();
      if (isPausedByBackground && isPausedByBackground()) return;
      const ctx = getOrCreateSharedAudioContext();
      if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
        try {
          if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
            const oneSample = ctx.createBuffer(1, 1, 22050);
            const unlockSrc = ctx.createBufferSource();
            unlockSrc.buffer = oneSample;
            unlockSrc.connect(ctx.destination);
            unlockSrc.start(0);
          }
        } catch (_) {}
        try {
          const rp = ctx.resume();
          if (rp && typeof rp.then === 'function') {
            rp.then(() => {
              if (onAudioContextStateChanged) onAudioContextStateChanged(ctx.state);
            }).catch(() => {});
          }
        } catch (_) {}
      }
      if (typeof onAnyUserGesture === 'function') {
        try { onAnyUserGesture(); } catch (_) {}
      }
      if (ctx && ctx.state === 'running' && !unlockArmed) {
        if (disconnectIframeObserverFn) disconnectIframeObserverFn();
        if (hibernateGlobalListenersFn) hibernateGlobalListenersFn();
      }
    };

    globalResumeGestureFn = resumeOnceOrWhenSuspended;
    let globalGesturesBound = false;
    const bindGlobalGestures = () => {
      if (globalGesturesBound) return;
      globalGesturesBound = true;
      UNLOCK_GESTURE_EVENTS.forEach((evtName) => {
        doc.addEventListener(evtName, resumeOnceOrWhenSuspended, true);
        win.addEventListener(evtName, resumeOnceOrWhenSuspended, true);
      });
    };
    const unbindGlobalGestures = () => {
      if (!globalGesturesBound) return;
      globalGesturesBound = false;
      UNLOCK_GESTURE_EVENTS.forEach((evtName) => {
        doc.removeEventListener(evtName, resumeOnceOrWhenSuspended, true);
        win.removeEventListener(evtName, resumeOnceOrWhenSuspended, true);
      });
    };
    bindGlobalGestures();

    const onPageShowOrFocus = () => {
      if (doc.hidden) return;
      if (unlockArmed) {
        ensureIframeObserver();
        bindIframeUnlockTargets();
      }
      if (!shouldTryResumeOnFocus || shouldTryResumeOnFocus()) {
        configureAmbientAudioSession();
        if (isPausedByBackground && isPausedByBackground()) return;
        const ctx = getOrCreateSharedAudioContext();
        if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
          try {
            const rp = ctx.resume();
            if (rp && typeof rp.then === 'function') {
              rp.then(() => {
                if (onAudioContextStateChanged) onAudioContextStateChanged(ctx.state);
              }).catch(() => {});
            }
          } catch (_) {}
        }
      }
    };
    win.addEventListener('pageshow', onPageShowOrFocus);
    win.addEventListener('focus', onPageShowOrFocus);
    bindIframeUnlockTargets();

    let iframeMutObserver = null;
    let iframeObserverActive = false;
    let iframeScanScheduled = false;
    const disconnectIframeObserver = () => {
      if (iframeMutObserver && iframeObserverActive) {
        try { iframeMutObserver.disconnect(); } catch (_) {}
      }
      iframeObserverActive = false;
    };
    const ensureIframeObserver = () => {
      if (iframeObserverActive || typeof win.MutationObserver !== 'function' || !doc.body) return;
      try {
        if (!iframeMutObserver) {
          iframeMutObserver = new win.MutationObserver(() => {
            if (iframeScanScheduled) return;
            const ctx = getOrCreateSharedAudioContext();
            if (ctx && ctx.state === 'running' && !unlockArmed) {
              disconnectIframeObserver();
              return;
            }
            iframeScanScheduled = true;
            setTimeout(() => {
              iframeScanScheduled = false;
              bindIframeUnlockTargets();
            }, 40);
          });
        }
        iframeMutObserver.observe(doc.body, { childList: true, subtree: true });
        iframeObserverActive = true;
      } catch (_) {
        iframeMutObserver = null;
        iframeObserverActive = false;
      }
    };
    ensureIframeObserverFn = ensureIframeObserver;
    disconnectIframeObserverFn = disconnectIframeObserver;
    wakeGlobalListenersFn = () => {
      bindGlobalGestures();
      if (!doc.hidden) {
        ensureIframeObserver();
        bindIframeUnlockTargets();
      }
    };
    hibernateGlobalListenersFn = () => {
      if (unlockArmed) return;
      unbindGlobalGestures();
      disconnectIframeObserver();
      while (trackedIframeTargets.length > 0) {
        const item = trackedIframeTargets.pop();
        try {
          item.target.removeEventListener(item.evt, item.fn, item.capture);
        } catch (_) {}
      }
      hookedIframeDocs.clear();
      hookedIframeEls.clear();
    };
    ensureIframeObserver();

    unhookGlobal = () => {
      globalResumeGestureFn = null;
      ensureIframeObserverFn = null;
      disconnectIframeObserverFn = null;
      wakeGlobalListenersFn = null;
      hibernateGlobalListenersFn = null;
      disconnectIframeObserver();
      iframeMutObserver = null;
      unbindGlobalGestures();
      win.removeEventListener('pageshow', onPageShowOrFocus);
      win.removeEventListener('focus', onPageShowOrFocus);
    };
  }

  function disarmAutoplayUnlock() {
    if (unhookArmed) {
      unhookArmed();
      unhookArmed = null;
    }
  }

  function armAutoplayUnlock() {
    if (unlockArmed) return;
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (!doc || !win) return;

    unlockArmed = true;
    const removeListeners = () => {
      unlockArmed = false;
      UNLOCK_GESTURE_EVENTS.forEach((evtName) => {
        doc.removeEventListener(evtName, handler, true);
        win.removeEventListener(evtName, handler, true);
      });
      activeUnlockGestureFn = null;
      unhookArmed = null;
    };

    const handler = () => {
      hasObservedUserGesture = true;
      if (onUnlockGestureTriggered) {
        onUnlockGestureTriggered(removeListeners);
      }
    };

    activeUnlockGestureFn = handler;
    unhookArmed = removeListeners;
    UNLOCK_GESTURE_EVENTS.forEach((evtName) => {
      doc.addEventListener(evtName, handler, true);
      win.addEventListener(evtName, handler, true);
    });
    if (wakeGlobalListenersFn) wakeGlobalListenersFn();
    else {
      if (ensureIframeObserverFn) ensureIframeObserverFn();
      bindIframeUnlockTargets();
    }
  }

  function destroy() {
    disarmAutoplayUnlock();
    if (unhookGlobal) {
      unhookGlobal();
      unhookGlobal = null;
    }
    while (trackedIframeTargets.length > 0) {
      const item = trackedIframeTargets.pop();
      try {
        item.target.removeEventListener(item.evt, item.fn, item.capture);
      } catch (_) {}
    }
    hookedIframeDocs.clear();
    hookedIframeEls.clear();
  }

  function syncAudioContextRunningState(ctxState, keepListeningForHotUpgrade = false) {
    if (ctxState === 'running' && !unlockArmed && !keepListeningForHotUpgrade) {
      if (hibernateGlobalListenersFn) hibernateGlobalListenersFn();
    } else if (ctxState !== 'running' && ctxState !== 'closed') {
      if (wakeGlobalListenersFn) wakeGlobalListenersFn();
    }
  }

  return {
    mountGlobalUnlockListener,
    armAutoplayUnlock,
    disarmAutoplayUnlock,
    bindIframeUnlockTargets,
    syncAudioContextRunningState,
    isArmed: () => unlockArmed,
    hasUserGestureOccurred: () => hasObservedUserGesture,
    destroy
  };
}
