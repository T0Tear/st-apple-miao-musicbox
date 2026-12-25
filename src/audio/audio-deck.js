/**
 * @module src/audio/audio-deck
 * @layer Audio Engine (Layer 3A)
 * @responsibility 单通道音频播放甲板（主通道纯 Web Audio API 零下拉通知栏 + HTML5 <audio> 免点突击/无CORS回退，含 Bug 1 跨曲热升级缓冲清空修复）
 * @dependencies (none)
 * @publicExports createAudioDeck, clearDeckFade, fadeDeckLevel, suppressBrowserMediaSession,
 *   restoreBrowserMediaSession, setExternalMediaActiveChecker, configureAmbientAudioSession
 */

const MEDIA_SESSION_ACTIONS = Object.freeze([
  'play', 'pause', 'stop', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward', 'seekto'
]);

let externalMediaActiveChecker = null;
let mediaSessionTrackingActive = false;
let internalMediaSessionBypass = false;
let hookedMediaSessionRef = null;
let origSetActionHandlerRef = null;
let wrappedSetActionHandlerFn = null;
let savedExternalMetadata = null;
let savedExternalPlaybackState = 'none';
const savedExternalActionHandlers = new Map();

export function setExternalMediaActiveChecker(fn) {
  externalMediaActiveChecker = typeof fn === 'function' ? fn : null;
}

function ensureMediaSessionTrackerInstalled(ms) {
  if (!ms || typeof ms.setActionHandler !== 'function') return;
  if (hookedMediaSessionRef === ms && wrappedSetActionHandlerFn) return;

  hookedMediaSessionRef = ms;
  if (ms.metadata !== null && ms.metadata !== undefined) {
    savedExternalMetadata = ms.metadata;
  }
  if (ms.playbackState && ms.playbackState !== 'none') {
    savedExternalPlaybackState = ms.playbackState;
  }

  const prevSetHandler = ms.setActionHandler;
  origSetActionHandlerRef = prevSetHandler;
  wrappedSetActionHandlerFn = function stBgmCoexistSetActionHandler(action, handler) {
    if (!internalMediaSessionBypass && mediaSessionTrackingActive) {
      if (typeof handler === 'function') {
        savedExternalActionHandlers.set(String(action), handler);
      } else {
        savedExternalActionHandlers.delete(String(action));
      }
    }
    return prevSetHandler.call(this, action, handler);
  };
  try {
    ms.setActionHandler = wrappedSetActionHandlerFn;
  } catch (_) {
    wrappedSetActionHandlerFn = null;
  }
}

function hasExternalMediaSessionOwner(ms) {
  if (externalMediaActiveChecker) {
    try {
      if (externalMediaActiveChecker()) return true;
    } catch (_) {}
  }
  // 本插件从不创建 MediaMetadata：任何非空 metadata 均由酒馆或其他 TTS/音乐插件主动设置，绝不覆盖
  if (ms && ms.metadata !== null && ms.metadata !== undefined) {
    savedExternalMetadata = ms.metadata;
    if (ms.playbackState && ms.playbackState !== 'none') {
      savedExternalPlaybackState = ms.playbackState;
    }
    return true;
  }
  if (savedExternalActionHandlers.size > 0) {
    return true;
  }
  return false;
}

export function configureAmbientAudioSession() {
  try {
    const nav = typeof globalThis.navigator !== 'undefined' ? globalThis.navigator : null;
    if (nav && nav.audioSession && nav.audioSession.type !== 'ambient') {
      nav.audioSession.type = 'ambient';
    }
  } catch (_) {}
}

/**
 * 非破坏式系统媒体栏抑制：
 * 仅在无任何外部 TTS / 第三方媒体插件持有 MediaSession 元数据或动作处理器时，
 * 抑制本插件 HTML5 回退通道产生的空白浏览器媒体通知栏，绝不清空其他插件已注册的元数据与控制器。
 */
export function suppressBrowserMediaSession() {
  try {
    const nav = typeof globalThis.navigator !== 'undefined' ? globalThis.navigator : null;
    if (!nav || !nav.mediaSession) return;
    const ms = nav.mediaSession;
    mediaSessionTrackingActive = true;
    ensureMediaSessionTrackerInstalled(ms);
    if (hasExternalMediaSessionOwner(ms)) {
      return;
    }
    ms.playbackState = 'none';
    internalMediaSessionBypass = true;
    try {
      for (let i = 0; i < MEDIA_SESSION_ACTIONS.length; i++) {
        const act = MEDIA_SESSION_ACTIONS[i];
        if (!savedExternalActionHandlers.has(act)) {
          try { ms.setActionHandler(act, null); } catch (_) {}
        }
      }
    } finally {
      internalMediaSessionBypass = false;
    }
  } catch (_) {}
}

/**
 * 插件卸载/停用时完整恢复外部插件原有的 MediaSession 元数据、播放状态与动作处理器，并安全解绑拦截器。
 */
export function restoreBrowserMediaSession() {
  mediaSessionTrackingActive = false;
  try {
    const nav = typeof globalThis.navigator !== 'undefined' ? globalThis.navigator : null;
    const ms = (nav && nav.mediaSession) || hookedMediaSessionRef;
    if (!ms) return;
    if (wrappedSetActionHandlerFn && origSetActionHandlerRef && ms.setActionHandler === wrappedSetActionHandlerFn) {
      try { ms.setActionHandler = origSetActionHandlerRef; } catch (_) {}
    }
    internalMediaSessionBypass = true;
    try {
      if (savedExternalMetadata !== null && (ms.metadata === null || ms.metadata === undefined)) {
        try { ms.metadata = savedExternalMetadata; } catch (_) {}
      }
      if (savedExternalPlaybackState && savedExternalPlaybackState !== 'none' && ms.playbackState === 'none') {
        try { ms.playbackState = savedExternalPlaybackState; } catch (_) {}
      }
      savedExternalActionHandlers.forEach((fn, act) => {
        if (typeof fn === 'function') {
          try { ms.setActionHandler(act, fn); } catch (_) {}
        }
      });
    } finally {
      internalMediaSessionBypass = false;
    }
  } catch (_) {
  } finally {
    hookedMediaSessionRef = null;
    origSetActionHandlerRef = null;
    wrappedSetActionHandlerFn = null;
    savedExternalMetadata = null;
    savedExternalPlaybackState = 'none';
    savedExternalActionHandlers.clear();
  }
}

function markOwnedAudio(a) {
  if (!a) return;
  a.__stBgmOwned = true;
  try {
    if (a.dataset) a.dataset.stbgmOwned = '1';
  } catch (_) {}
}

function hardKillAudioElement(a) {
  if (!a) return;
  try { a.loop = false; } catch (_) {}
  try { a.muted = true; } catch (_) {}
  try { a.volume = 0; } catch (_) {}
  try { a.pause(); } catch (_) {}
  try { a.src = ''; } catch (_) {}
  try { a.removeAttribute('src'); } catch (_) {}
  try { a.srcObject = null; } catch (_) {}
  try { a.load(); } catch (_) {}
}

export function clearDeckFade(deck) {
  if (deck && deck.fadeTimer) {
    clearInterval(deck.fadeTimer);
    deck.fadeTimer = null;
  }
}

export function fadeDeckLevel(deck, fromVol, toVol, durationSec, onDone) {
  clearDeckFade(deck);
  if (!deck) {
    if (onDone) onDone();
    return;
  }
  if (durationSec <= 0.05) {
    deck.setLevel(toVol);
    if (onDone) onDone();
    return;
  }
  const steps = Math.max(8, Math.round(durationSec * 25));
  const stepMs = (durationSec * 1000) / steps;
  let step = 0;
  deck.setLevel(fromVol);
  deck.fadeTimer = setInterval(() => {
    step++;
    const ratio = Math.min(1, step / steps);
    deck.setLevel(fromVol + (toVol - fromVol) * ratio);
    if (step >= steps) {
      clearDeckFade(deck);
      if (onDone) onDone();
    }
  }, stepMs);
}

export function createAudioDeck(opts = {}) {
  const getSharedAudioCtx = opts.getSharedAudioCtx;
  const tryResumeSharedAudioCtx = opts.tryResumeSharedAudioCtx;
  const isHardwareSingleLoopAppropriate = opts.isHardwareSingleLoopAppropriate || (() => false);
  const getAudioMixState = opts.getAudioMixState || (() => ({ muted: false, duckFactor: 1.0 }));
  const getSiblingDeck = opts.getSiblingDeck || (() => null);
  const syncBackgroundKeepAliveNode = opts.syncBackgroundKeepAliveNode || (() => {});
  const isHtml5ZeroClickEligible = opts.isHtml5ZeroClickEligible || (() => false);
  const AudioCtor = opts.AudioCtor !== undefined
    ? opts.AudioCtor
    : (typeof globalThis.Audio === 'function' ? globalThis.Audio : null);

  let mediaEl = null;

  const deck = {
    mode: 'none', // 'webaudio' | 'html5' | 'none'
    audio: null,
    waGain: null,
    waSource: null,
    waBuffer: null,
    waByteLength: 0,
    waRawBlob: null,
    waStartCtxTime: 0,
    waOffsetSec: 0,
    waLoopBaseSec: 0,
    waLoopingHardware: false,
    waCompletedLoops: 0,
    waPlaying: false,
    waPendingAutoStart: false,
    waSrcLabel: '',
    // 热升级待切换 WebAudio 缓冲（修复 Bug 1：任何新音源加载均立即清空旧曲目的待热升级缓冲）
    pendingWaUpgradeBuffer: null,
    pendingWaSrcLabel: '',
    pendingWaTrackId: '',
    unlocked: false,
    loadSeq: 0,
    blobUrl: null,
    trackId: null,
    trackGain: 1.0,
    baseFadeLevel: 0,
    fadeTimer: null,
    pendingSeekHandler: null,
    pendingLocalCacheUpgrade: false,
    onEndedCb: null,
    onTimeCb: null,
    onProgressCb: null,
    onErrorCb: null,
    onPlayingCb: null,
    onUnexpectedPauseCb: null,
    onHardwareResumeCb: null,

    ensureFallbackAudio() {
      if (mediaEl) return mediaEl;
      if (typeof AudioCtor !== 'function') return null;
      try {
        mediaEl = new AudioCtor();
      } catch (_) {
        mediaEl = null;
        this.audio = null;
        return null;
      }
      this.audio = mediaEl;
      markOwnedAudio(mediaEl);
      mediaEl.preload = 'none';
      mediaEl.controls = false;
      mediaEl.autoplay = false;
      try {
        mediaEl.referrerPolicy = 'no-referrer';
        if (typeof mediaEl.setAttribute === 'function') {
          mediaEl.setAttribute('referrerpolicy', 'no-referrer');
          mediaEl.setAttribute('disableremoteplayback', '');
          mediaEl.setAttribute('x-webkit-airplay', 'deny');
          mediaEl.setAttribute('playsinline', '');
          mediaEl.setAttribute('webkit-playsinline', '');
        }
        mediaEl.disableRemotePlayback = true;
      } catch (_) {}
      this.bindAudioElementListeners(mediaEl);
      return mediaEl;
    },

    destroyFallbackAudio() {
      this.clearPendingSeek();
      const oldEl = mediaEl;
      mediaEl = null;
      this.audio = null;
      if (oldEl) hardKillAudioElement(oldEl);
    },

    computeLiveWebAudioOffset() {
      if (!this.waBuffer) return 0;
      const dur = this.waBuffer.duration || 0;
      if (dur <= 0) return 0;
      const ctx = getSharedAudioCtx();
      if (!this.waPlaying || !ctx) return Math.min(dur, this.waOffsetSec || 0);
      const elapsed = Math.max(0, ctx.currentTime - this.waStartCtxTime);
      if (this.waLoopingHardware) {
        const loopStart = Math.max(0, Math.min(Math.max(0, dur - 0.1), this.waLoopBaseSec || 0));
        const span = Math.max(0.05, dur - loopStart);
        const rel = (this.waOffsetSec - loopStart) + elapsed;
        if (rel < span) return Math.min(dur, loopStart + Math.max(0, rel));
        return loopStart + (rel % span);
      }
      return Math.min(dur, (this.waOffsetSec || 0) + elapsed);
    },

    syncHardwareLoopMode() {
      const ctx = getSharedAudioCtx();
      if (this.mode === 'webaudio' && this.waSource && this.waBuffer) {
        const dur = this.waBuffer.duration || 0;
        const wantHwLoop = Boolean(dur > 0.4 && isHardwareSingleLoopAppropriate(this.trackId));
        if (Boolean(this.waLoopingHardware) !== wantHwLoop) {
          const livePos = this.computeLiveWebAudioOffset();
          this.waOffsetSec = livePos;
          this.waStartCtxTime = ctx ? ctx.currentTime : 0;
          this.waCompletedLoops = 0;
          this.waLoopingHardware = wantHwLoop;
          try {
            if (wantHwLoop) {
              const lStart = Math.max(0, Math.min(dur - 0.15, this.waLoopBaseSec || 0));
              this.waSource.loopStart = lStart;
              this.waSource.loopEnd = dur;
              this.waSource.loop = true;
            } else {
              this.waSource.loop = false;
            }
          } catch (_) {}
        }
      } else if (this.mode === 'html5' && mediaEl) {
        const wantHtmlLoop = Boolean(isHardwareSingleLoopAppropriate(this.trackId) && !(this.waLoopBaseSec > 0.1));
        try { mediaEl.loop = wantHtmlLoop; } catch (_) {}
      }
    },

    ensureGainNode() {
      const ctx = getSharedAudioCtx();
      if (!ctx) return null;
      if (!this.waGain) {
        try {
          this.waGain = ctx.createGain();
          this.waGain.connect(ctx.destination);
        } catch (_) {
          this.waGain = null;
        }
      }
      return this.waGain;
    },

    stopWebAudioNodeOnly(preserveOffset) {
      const ctx = getSharedAudioCtx();
      if (this.waSource) {
        if (preserveOffset && this.waPlaying && ctx && this.waBuffer) {
          this.waOffsetSec = this.computeLiveWebAudioOffset();
        }
        const oldSrc = this.waSource;
        this.waSource = null;
        try { oldSrc.onended = null; } catch (_) {}
        try { oldSrc.stop(0); } catch (_) {}
        try { oldSrc.disconnect(); } catch (_) {}
      }
      this.waPlaying = false;
      this.waPendingAutoStart = false;
      this.waLoopingHardware = false;
    },

    isPaused() {
      if (this.mode === 'webaudio') return !this.waPlaying;
      return Boolean(!mediaEl || mediaEl.paused);
    },

    isContextSuspended() {
      if (this.mode !== 'webaudio') return false;
      const ctx = getSharedAudioCtx();
      return Boolean(ctx && (ctx.state === 'suspended' || ctx.state === 'interrupted'));
    },

    hasLoadedSource() {
      if (this.mode === 'webaudio') return Boolean(this.waBuffer);
      const curSrc = mediaEl && (typeof mediaEl.getAttribute === 'function' ? mediaEl.getAttribute('src') : mediaEl.src);
      return Boolean(curSrc && !mediaEl.error);
    },

    hasError() {
      if (this.mode === 'webaudio') return false;
      return Boolean(mediaEl && mediaEl.error);
    },

    isEnded() {
      if (this.mode === 'webaudio') {
        if (!this.waBuffer || this.waLoopingHardware) return false;
        return !this.waPlaying && this.waOffsetSec >= Math.max(0, this.waBuffer.duration - 0.05);
      }
      return Boolean(mediaEl && mediaEl.ended);
    },

    getCurrentTime() {
      if (this.mode === 'webaudio') return this.computeLiveWebAudioOffset();
      return Number(mediaEl && mediaEl.currentTime) || 0;
    },

    getDuration() {
      if (this.mode === 'webaudio') {
        return this.waBuffer && Number.isFinite(this.waBuffer.duration) ? this.waBuffer.duration : 0;
      }
      return mediaEl && Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;
    },

    seekTo(targetSec) {
      const dur = this.getDuration();
      const clamped = dur > 0
        ? Math.max(0, Math.min(Math.max(0, dur - 0.05), Number(targetSec) || 0))
        : Math.max(0, Number(targetSec) || 0);
      if (this.mode === 'webaudio') {
        if (!this.waBuffer) return;
        const wasPlaying = this.waPlaying;
        this.stopWebAudioNodeOnly(false);
        this.waOffsetSec = clamped;
        if (wasPlaying) {
          this.startWebAudioFromOffset(clamped).catch(() => {});
        }
        return;
      }
      if (mediaEl) {
        try { mediaEl.currentTime = clamped; } catch (_) {}
      }
    },

    pauseDeck() {
      this.stopWebAudioNodeOnly(this.mode === 'webaudio');
      if (mediaEl) {
        try { mediaEl.pause(); } catch (_) {}
      }
    },

    startWebAudioFromOffset(offsetSec) {
      const ctx = tryResumeSharedAudioCtx();
      const gainNode = this.ensureGainNode();
      if (!ctx || !gainNode || !this.waBuffer) {
        return Promise.reject(new Error('WebAudio unavailable'));
      }
      this.stopWebAudioNodeOnly(false);
      this.destroyFallbackAudio();

      const siblingDeck = getSiblingDeck(this);
      if (
        siblingDeck &&
        siblingDeck !== this &&
        (siblingDeck.waPendingAutoStart || (ctx.state !== 'running' && siblingDeck.mode === 'webaudio'))
      ) {
        clearDeckFade(siblingDeck);
        siblingDeck.releaseBuffer();
      }

      const dur = this.waBuffer.duration || 0;
      const safeOffset = dur > 0.2 && offsetSec > 0 && offsetSec < dur - 0.15 ? offsetSec : 0;
      const seqSnap = this.loadSeq;

      const srcNode = ctx.createBufferSource();
      srcNode.buffer = this.waBuffer;
      const useHwLoop = Boolean(dur > 0.4 && isHardwareSingleLoopAppropriate(this.trackId));
      if (useHwLoop) {
        const lStart = Math.max(0, Math.min(dur - 0.15, this.waLoopBaseSec || 0));
        try {
          srcNode.loopStart = lStart;
          srcNode.loopEnd = dur;
          srcNode.loop = true;
        } catch (_) {
          srcNode.loop = false;
        }
      } else {
        srcNode.loop = false;
      }
      srcNode.connect(gainNode);
      this.waSource = srcNode;
      this.waOffsetSec = safeOffset;
      this.waStartCtxTime = ctx.currentTime;
      this.waLoopingHardware = Boolean(srcNode.loop);
      this.waCompletedLoops = 0;
      this.waPlaying = ctx.state === 'running';
      this.waPendingAutoStart = !this.waPlaying;
      this.applyEffectiveVolume();
      suppressBrowserMediaSession();

      srcNode.onended = () => {
        if (this.waSource !== srcNode) return;
        this.waSource = null;
        this.waPlaying = false;
        this.waPendingAutoStart = false;
        this.waLoopingHardware = false;
        this.waOffsetSec = dur;
        if (this.loadSeq !== seqSnap) return;
        if (this.onEndedCb) this.onEndedCb();
      };

      try {
        srcNode.start(0, safeOffset);
        syncBackgroundKeepAliveNode(true);
      } catch (err) {
        this.waSource = null;
        this.waPlaying = false;
        this.waPendingAutoStart = false;
        this.waLoopingHardware = false;
        return Promise.reject(err);
      }

      if (ctx.state !== 'running') {
        return new Promise((resolve, reject) => {
          let settled = false;
          let stateListener = null;
          const cleanupWait = () => {
            if (stateListener && typeof ctx.removeEventListener === 'function') {
              try { ctx.removeEventListener('statechange', stateListener); } catch (_) {}
            }
            stateListener = null;
          };
          const completeRunning = () => {
            if (settled) return;
            settled = true;
            clearTimeout(unlockWaitTimer);
            cleanupWait();
            if (this.waSource !== srcNode || this.loadSeq !== seqSnap) {
              const stoppedErr = new Error('WebAudio source stopped before context resumed');
              stoppedErr.name = 'AbortError';
              reject(stoppedErr);
              return;
            }
            this.waPendingAutoStart = false;
            this.waStartCtxTime = ctx.currentTime;
            this.waPlaying = true;
            suppressBrowserMediaSession();
            if (this.onPlayingCb) this.onPlayingCb();
            resolve();
          };
          const failStillSuspended = () => {
            if (settled) return;
            if (ctx.state === 'running') {
              completeRunning();
              return;
            }
            settled = true;
            clearTimeout(unlockWaitTimer);
            cleanupWait();
            this.waPlaying = false;
            this.waPendingAutoStart = this.waSource === srcNode;
            this.waOffsetSec = safeOffset;
            const suspErr = new Error('AudioContext suspended awaiting gesture');
            suspErr.name = 'NotAllowedError';
            suspErr.isAutoplaySuspended = true;
            reject(suspErr);
          };
          if (typeof ctx.addEventListener === 'function') {
            stateListener = () => {
              if (ctx.state === 'running') completeRunning();
            };
            try { ctx.addEventListener('statechange', stateListener); } catch (_) {}
          }
          const unlockWaitTimer = setTimeout(failStillSuspended, isHtml5ZeroClickEligible() ? 80 : 280);
          try {
            const rp = ctx.resume();
            if (rp && typeof rp.then === 'function') {
              rp.then(() => {
                if (ctx.state === 'running') completeRunning();
              }).catch(() => failStillSuspended());
            } else if (ctx.state === 'running') {
              completeRunning();
            }
          } catch (_) {
            failStillSuspended();
          }
        });
      }

      if (this.onPlayingCb) this.onPlayingCb();
      return Promise.resolve();
    },

    playDeck() {
      const ctx = getSharedAudioCtx();
      if (this.mode === 'webaudio') {
        if (this.waSource && this.waPendingAutoStart && ctx) {
          const rCtx = tryResumeSharedAudioCtx();
          if (rCtx && rCtx.state === 'running') {
            this.waPendingAutoStart = false;
            this.waStartCtxTime = rCtx.currentTime;
            this.waPlaying = true;
            this.applyEffectiveVolume();
            suppressBrowserMediaSession();
            if (this.onPlayingCb) this.onPlayingCb();
            return Promise.resolve();
          }
          return new Promise((resolve, reject) => {
            try {
              const rp = rCtx ? rCtx.resume() : null;
              if (rp && typeof rp.then === 'function') {
                rp.then(() => {
                  if (rCtx && rCtx.state === 'running' && this.waSource) {
                    this.waPendingAutoStart = false;
                    this.waStartCtxTime = rCtx.currentTime;
                    this.waPlaying = true;
                    this.applyEffectiveVolume();
                    suppressBrowserMediaSession();
                    if (this.onPlayingCb) this.onPlayingCb();
                    resolve();
                  } else {
                    const e = new Error('AudioContext still suspended');
                    e.name = 'NotAllowedError';
                    e.isAutoplaySuspended = true;
                    reject(e);
                  }
                }).catch(reject);
                return;
              }
            } catch (err) {
              reject(err);
              return;
            }
            const e = new Error('AudioContext still suspended');
            e.name = 'NotAllowedError';
            e.isAutoplaySuspended = true;
            reject(e);
          });
        }
        // 若手机切后台期间系统省电挂起了 AudioContext（waSource 仍存活且 ctx.currentTime 冻结在原地），
        // 直接原位 resume() 即可从暂停前的精确采样毫秒处无缝续播，绝不打回 0:00 重头放，也不注册任何系统通知栏播放器！
        if (this.waSource && !this.waPendingAutoStart && ctx) {
          if (ctx.state === 'running') {
            this.waPlaying = true;
            this.applyEffectiveVolume();
            suppressBrowserMediaSession();
            return Promise.resolve();
          }
          const rCtxLive = tryResumeSharedAudioCtx() || ctx;
          if (rCtxLive && rCtxLive.state === 'running') {
            this.waPlaying = true;
            this.applyEffectiveVolume();
            suppressBrowserMediaSession();
            if (this.onPlayingCb) this.onPlayingCb();
            return Promise.resolve();
          }
          return new Promise((resolve, reject) => {
            try {
              const rp = rCtxLive ? rCtxLive.resume() : null;
              if (rp && typeof rp.then === 'function') {
                rp.then(() => {
                  if (rCtxLive && rCtxLive.state === 'running' && this.waSource) {
                    this.waPlaying = true;
                    this.applyEffectiveVolume();
                    suppressBrowserMediaSession();
                    if (this.onPlayingCb) this.onPlayingCb();
                    resolve();
                  } else {
                    const e = new Error('AudioContext still suspended');
                    e.name = 'NotAllowedError';
                    e.isAutoplaySuspended = true;
                    reject(e);
                  }
                }).catch(reject);
                return;
              }
            } catch (err) {
              reject(err);
              return;
            }
            const e = new Error('AudioContext still suspended');
            e.name = 'NotAllowedError';
            e.isAutoplaySuspended = true;
            reject(e);
          });
        }
        const dur = this.getDuration();
        const curOff = dur > 0.2 && this.waOffsetSec >= dur - 0.12 ? (this.waLoopBaseSec || 0) : (this.waOffsetSec || 0);
        return this.startWebAudioFromOffset(curOff);
      }
      if (this.mode === 'html5' && mediaEl) {
        this.stopWebAudioNodeOnly(false);
        try {
          const p = mediaEl.play();
          return p && typeof p.then === 'function' ? p : Promise.resolve();
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return Promise.reject(new Error('WebAudio buffer not loaded'));
    },

    loadWebAudioBuffer(audioBuffer, srcLabel, startSec, onEnded, onTimeUpdate, onError) {
      this.loadSeq = (this.loadSeq || 0) + 1;
      this.pendingWaUpgradeBuffer = null;
      this.pendingWaSrcLabel = '';
      this.pendingWaTrackId = '';
      this.stopWebAudioNodeOnly(false);
      this.destroyFallbackAudio();
      this.revokeUrl();
      this.mode = 'webaudio';
      this.waBuffer = audioBuffer;
      this.waSrcLabel = srcLabel || 'webaudio';
      const dur = audioBuffer ? (audioBuffer.duration || 0) : 0;
      const cleanStart = startSec && startSec > 0 && (!dur || startSec < dur - 0.3) ? startSec : 0;
      this.waLoopBaseSec = cleanStart;
      this.waOffsetSec = cleanStart;
      this.waCompletedLoops = 0;
      this.onEndedCb = onEnded;
      this.onTimeCb = onTimeUpdate;
      this.onErrorCb = onError;
    },

    bindAudioElementListeners(el) {
      el.addEventListener('ended', () => {
        if (el !== mediaEl || this.mode !== 'html5') return;
        if (this.onEndedCb) this.onEndedCb();
      });
      el.addEventListener('timeupdate', () => {
        if (el !== mediaEl || this.mode !== 'html5') return;
        if (this.onTimeCb) this.onTimeCb();
      });
      el.addEventListener('playing', () => {
        if (el !== mediaEl || this.mode !== 'html5') return;
        const curSrc = typeof el.getAttribute === 'function' ? el.getAttribute('src') : el.src;
        if (!curSrc) return;
        suppressBrowserMediaSession();
        if (this.onHardwareResumeCb) this.onHardwareResumeCb();
        if (this.onPlayingCb) this.onPlayingCb();
      });
      el.addEventListener('pause', () => {
        if (el !== mediaEl || this.mode !== 'html5') return;
        const curSrc = typeof el.getAttribute === 'function' ? el.getAttribute('src') : el.src;
        if (!curSrc || el.ended) return;
        if (Number.isFinite(el.duration) && el.duration > 0.5 && el.currentTime >= el.duration - 0.35) {
          return;
        }
        if (this.onUnexpectedPauseCb) this.onUnexpectedPauseCb();
      });
      el.addEventListener('progress', () => {
        if (el !== mediaEl || this.mode !== 'html5') return;
        if (this.onProgressCb) this.onProgressCb();
      });
      el.addEventListener('canplaythrough', () => {
        if (el !== mediaEl || this.mode !== 'html5') return;
        if (this.onProgressCb) this.onProgressCb();
      });
      el.addEventListener('error', () => {
        if (el !== mediaEl || this.mode !== 'html5') return;
        const curSrc = typeof el.getAttribute === 'function' ? el.getAttribute('src') : el.src;
        if (!curSrc) return;
        if (this.onErrorCb) this.onErrorCb();
      });
    },

    unlockChannels() {
      const ctx = tryResumeSharedAudioCtx();
      if (ctx) this.unlocked = true;
      suppressBrowserMediaSession();
    },

    clearPendingSeek() {
      if (this.pendingSeekHandler && mediaEl) {
        try { mediaEl.removeEventListener('loadedmetadata', this.pendingSeekHandler); } catch (_) {}
      }
      this.pendingSeekHandler = null;
    },

    loadTrackSource(srcUrl, loopSingleFlag, startSec, onEnded, onTimeUpdate, onError) {
      this.loadSeq = (this.loadSeq || 0) + 1;
      // 【Bug 1 关键修复】HTML5 模式加载新曲目时强制清空上一首残留的待热升级 WebAudio 缓冲，防止首次点击页面误跳回上一首！
      this.pendingWaUpgradeBuffer = null;
      this.pendingWaSrcLabel = '';
      this.pendingWaTrackId = '';
      this.stopWebAudioNodeOnly(false);
      this.waBuffer = null;
      this.waByteLength = 0;
      this.waRawBlob = null;
      this.mode = 'html5';
      this.clearPendingSeek();
      this.revokeUrl();
      this.onEndedCb = onEnded;
      this.onTimeCb = onTimeUpdate;
      this.onErrorCb = onError;
      this.waLoopBaseSec = Number(startSec) || 0;

      const el = this.ensureFallbackAudio();
      if (!el) return;
      el.loop = Boolean(loopSingleFlag && !(startSec > 0.1));
      try {
        el.referrerPolicy = 'no-referrer';
        if (typeof el.setAttribute === 'function') el.setAttribute('referrerpolicy', 'no-referrer');
        el.preload = 'auto';
      } catch (_) {}
      el.src = srcUrl;
      if (typeof el.setAttribute === 'function') {
        try { el.setAttribute('src', srcUrl); } catch (_) {}
      }
      suppressBrowserMediaSession();

      if (startSec && startSec > 0) {
        const seekOnce = () => {
          this.clearPendingSeek();
          try {
            if (el === mediaEl && (!Number.isFinite(el.duration) || startSec < el.duration - 0.5)) {
              el.currentTime = startSec;
            }
          } catch (_) {}
        };
        this.pendingSeekHandler = seekOnce;
        el.addEventListener('loadedmetadata', seekOnce);
      }
    },

    applyEffectiveVolume() {
      const mix = getAudioMixState();
      const rawEff = mix.muted
        ? 0
        : Math.max(0, Math.min(2.0, this.baseFadeLevel * this.trackGain * (Number(mix.duckFactor) || 1.0)));
      const ctx = getSharedAudioCtx();
      if (this.mode === 'webaudio' && this.waGain && ctx) {
        try {
          this.waGain.gain.cancelScheduledValues(ctx.currentTime);
          this.waGain.gain.setValueAtTime(rawEff, ctx.currentTime);
        } catch (_) {
          try { this.waGain.gain.value = rawEff; } catch (_2) {}
        }
      }
      if (mediaEl) {
        try {
          mediaEl.muted = Boolean(mix.muted);
          mediaEl.volume = Math.min(1, rawEff);
        } catch (_) {}
      }
    },

    setLevel(val) {
      this.baseFadeLevel = Math.max(0, Math.min(1, Number(val) || 0));
      this.applyEffectiveVolume();
    },

    revokeUrl() {
      if (this.blobUrl) {
        try {
          if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            URL.revokeObjectURL(this.blobUrl);
          }
        } catch (_) {}
        this.blobUrl = null;
      }
    },

    releaseBuffer() {
      this.loadSeq = (this.loadSeq || 0) + 1;
      this.pendingWaUpgradeBuffer = null;
      this.pendingWaSrcLabel = '';
      this.pendingWaTrackId = '';
      this.stopWebAudioNodeOnly(false);
      if (this.waGain) {
        const ctx = getSharedAudioCtx();
        try {
          if (ctx && typeof this.waGain.gain.cancelScheduledValues === 'function') {
            this.waGain.gain.cancelScheduledValues(ctx.currentTime);
          }
        } catch (_) {}
        try { this.waGain.gain.value = 0; } catch (_) {}
        try { this.waGain.disconnect(); } catch (_) {}
        this.waGain = null;
      }
      this.waBuffer = null;
      this.waByteLength = 0;
      this.waRawBlob = null;
      this.waOffsetSec = 0;
      this.waLoopBaseSec = 0;
      this.waCompletedLoops = 0;
      this.mode = 'none';
      this.trackId = null;
      this.onEndedCb = null;
      this.onTimeCb = null;
      this.onProgressCb = null;
      this.onErrorCb = null;
      this.onPlayingCb = null;
      this.onUnexpectedPauseCb = null;
      this.onHardwareResumeCb = null;
      this.destroyFallbackAudio();
      this.revokeUrl();
      suppressBrowserMediaSession();
    }
  };

  return deck;
}
