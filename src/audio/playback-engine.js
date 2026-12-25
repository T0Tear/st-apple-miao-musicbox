/**
 * @module src/audio/playback-engine
 * @layer Audio Engine (Layer 3A)
 * @responsibility 双通道交叉淡入淡出播放引擎、零点击自播、WebAudio 热升级、4 种循环模式、单曲循环锁歌、预热缓冲、失败自动回退与看门狗
 *   （含 Bug 1 trackId 双重核验修复 & Bug 2 删除正在播放歌曲平滑续播下一首且不误锁自播修复）
 * @dependencies ../core/constants.js, ../core/logger.js, ../core/utils.js, ../security/url-normalizer.js,
 *   ../security/url-policy-guard.js, ../security/audio-content-validator.js, ../storage/tavern-disk-store.js,
 *   ./audio-deck.js, ./autoplay-unlock.js, ./tts-ducking.js
 * @publicExports createPlaybackEngine
 */

import {
  SETTING_KEYS,
  MAX_IMPORT_AUDIO_BYTES,
  MAX_LOCAL_DIRECT_UPLOAD_BYTES,
  SAME_ORIGIN_AUDIO_FETCH_TIMEOUT_MS,
  MAX_WEBAUDIO_CACHE_ENTRIES,
  MAX_WEBAUDIO_CACHE_PCM_BYTES,
  MOBILE_MAX_WEBAUDIO_CACHE_ENTRIES,
  MOBILE_MAX_WEBAUDIO_CACHE_PCM_BYTES,
  MOBILE_STREAM_FALLBACK_COMPRESSED_BYTES,
  MAX_CORS_STREAM_ONLY_HOSTS,
  LOOP_MODE_ORDER,
  LOOP_META
} from '../core/constants.js?v=1.2.15';
import {
  extractId3StrippedAudioBuffer,
  sniffTrueAudioMimeFromBuffer
} from '../security/audio-content-validator.js?v=1.2.15';
import { isFatalSecurityFetchError } from '../core/logger.js?v=1.2.15';
import { getTrackGainRatio, getTrackStartSec } from '../core/utils.js?v=1.2.15';
import { normalizeAudioUrl, extractHostForDisplay } from '../security/url-normalizer.js?v=1.2.15';
import {
  isValidAudioUrl,
  isSafeSameOriginAudioPath,
  isTrustedPublicCardAudioUrl
} from '../security/url-policy-guard.js?v=1.2.15';
import {
  readBlobAsArrayBuffer,
  fetchSameOriginAudioArrayBufferBounded,
  getPackTavernDiskPath,
  isUrlOriginTrack,
  isBrowserCachedUrlTrack,
  isTrueLocalOriginalLinkTrack,
  getLocalRefKeyForTrack,
  getSharedBlobKeyForTrack
} from '../storage/tavern-disk-store.js?v=1.2.15';
import {
  createAudioDeck,
  clearDeckFade,
  fadeDeckLevel,
  suppressBrowserMediaSession,
  restoreBrowserMediaSession,
  setExternalMediaActiveChecker,
  configureAmbientAudioSession
} from './audio-deck.js?v=1.2.15';
import { createAutoplayUnlockManager } from './autoplay-unlock.js?v=1.2.15';
import { createTtsDuckingMonitor } from './tts-ducking.js?v=1.2.15';

export function createPlaybackEngine(deps) {
  const {
    store,
    eventBus,
    trackRepo,
    settingsRepo,
    diskStore,
    audioFetcher,
    urlCacheManager,
    notify,
    getEffectivePoolAsync,
    getEffectivePoolSync,
    onSaveSettings,
    onRecordFloorAudio,
    onBeginFloorIntent,
    onCommitFloorIntent,
    onShowMiniPill,
    onOpenEmptyLibrary,
    onCheckSilentCharacterDrift,
    onTryPullRemoteLibrary,
    onRescueLocalBlobToDisk,
    fetchFn: customFetchFn,
    AudioContextCtor: customAudioContextCtor,
    AudioCtor: customAudioCtor
  } = deps;

  const fetchFn = typeof customFetchFn === 'function'
    ? customFetchFn
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);

  let isDestroyed = false;
  let sharedAudioCtx = null;
  let audioCtxMonitorBound = false;
  let bgKeepAliveSource = null;
  let bgKeepAliveGain = null;
  let prewarmNextTimer = null;
  let failRetryTimer = null;
  let webAudioProgressTimer = null;
  let loopWatchdogTimer = null;
  let unsubStoreModal = null;
  let lastObservedModalOpen = false;
  let unhookBgVisibility = null;
  let visProbeTimers = [];

  let wantPlaying = false;
  let silentAutoplayPending = false;
  let pausedByBackground = false;
  let backgroundResumePending = false;
  let userManuallyPaused = false;
  let userManuallyStoppedSinceBoot = false;
  let startupCharAutoplaySettled = false;

  let playSwitchToken = 0;
  let playLoadInFlight = false;
  let consecutiveLoadFailures = 0;
  let chainOriginPrevTrack = null;
  let haltedOnMissingLocalRefKey = '';
  let watchdogLastCurTime = -1;
  let watchdogFrozenTicks = 0;
  let lastInAppPickerAt = 0;
  let decodeMutexChain = Promise.resolve();

  const webAudioBufferLru = new Map();

  function isCoarseTouchMobileEnv() {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (!win) return false;
    if (typeof win.matchMedia === 'function') {
      const mq = win.matchMedia('(pointer: coarse)');
      if (mq && mq.matches) return true;
    }
    const nav = typeof globalThis.navigator !== 'undefined' ? globalThis.navigator : null;
    return Boolean(nav && Number(nav.maxTouchPoints) > 0 && Number(win.innerWidth) > 0 && Number(win.innerWidth) <= 960);
  }

  function getEffectiveMaxCacheEntries() {
    return isCoarseTouchMobileEnv() ? MOBILE_MAX_WEBAUDIO_CACHE_ENTRIES : MAX_WEBAUDIO_CACHE_ENTRIES;
  }

  function getEffectiveMaxCachePcmBytes() {
    return isCoarseTouchMobileEnv() ? MOBILE_MAX_WEBAUDIO_CACHE_PCM_BYTES : MAX_WEBAUDIO_CACHE_PCM_BYTES;
  }

  function withDecodeMutex(taskFn) {
    const run = decodeMutexChain.then(taskFn, taskFn);
    decodeMutexChain = run.then(() => undefined, () => undefined);
    return run;
  }
  const failedTrackIdsInChain = new Set();
  // 当前会话已确认「禁止跨域 fetch 但支持浏览器原生 <audio> 直连流式播放」的个人外链与域名集合
  const sessionCorsStreamOnlyUrls = new Set();
  // 按网站域名（host）持久化记忆防盗链流式直连通道（LRU 封顶 64 个站点，< 1.5KB，同网站旗下所有新旧歌只记 1 次、绝不随歌单膨胀）
  const sessionCorsStreamOnlyHosts = new Set();
  let corsStreamHostsLoaded = false;
  let corsStreamHostsLoadPromise = null;
  // 当前会话已完成过首次网络加载的外链集合（防止移动端 WebAudio 64MB 预算淘汰后从本地 IndexedDB 重解码或流式切歌时重复闪出 68%/93%/100% 标签）
  const completedUrlLoadsInSession = new Set();
  const deletedTrackIdsInSession = new Set();
  const activelyDeletingTrackIds = new Set();
  let activePlayLoadingTrackId = '';
  let activePlayLoadingPromise = null;
  const activeUrlLoadSessions = new Map();
  const playHistoryStack = [];

  function markTracksDeletedInSession(idSet) {
    if (!idSet || idSet.size === 0) return;
    idSet.forEach((rawId) => {
      const id = String(rawId || '').trim();
      if (!id) return;
      deletedTrackIdsInSession.delete(id);
      deletedTrackIdsInSession.add(id);
      failedTrackIdsInChain.delete(id);
    });
    while (deletedTrackIdsInSession.size > 500) {
      const oldest = deletedTrackIdsInSession.values().next().value;
      if (!oldest) break;
      deletedTrackIdsInSession.delete(oldest);
    }
    for (let i = playHistoryStack.length - 1; i >= 0; i--) {
      if (idSet.has(playHistoryStack[i])) {
        playHistoryStack.splice(i, 1);
      }
    }
    if (chainOriginPrevTrack && chainOriginPrevTrack.id && idSet.has(chainOriginPrevTrack.id)) {
      chainOriginPrevTrack = null;
    }
  }

  function isTrackStillDeletedInSession(trackId) {
    const id = String(trackId || '').trim();
    if (!id) return false;
    if (activelyDeletingTrackIds.has(id)) return true;
    if (!deletedTrackIdsInSession.has(id)) return false;
    const st = store ? store.getState() : null;
    const revivedInStoreOrPool = Boolean(
      (st && Array.isArray(st.allTracksCache) && st.allTracksCache.some((t) => t && t.id === id)) ||
      (st && Array.isArray(st.tracks) && st.tracks.some((t) => t && t.id === id)) ||
      (typeof getEffectivePoolSync === 'function' && (getEffectivePoolSync() || []).some((t) => t && t.id === id))
    );
    if (revivedInStoreOrPool) {
      deletedTrackIdsInSession.delete(id);
      return false;
    }
    return true;
  }
  const lastPlayCountRecordedAt = Object.create(null);

  function extractEligibleCorsStreamHost(rawOrNormUrl) {
    const normU = normalizeAudioUrl(rawOrNormUrl || '');
    if (!normU) return '';
    // 排除已知支持二进制拉取与完整 IndexedDB 离线缓存的 23 家公开白名单平台（如 Catbox、GitHub、HuggingFace 等），防止瞬时网络抖动误伤其离线缓存
    if (isTrustedPublicCardAudioUrl(normU)) return '';
    try {
      const parsed = new URL(normU);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      const host = String(parsed.host || '').trim().toLowerCase();
      return host && host.length <= 180 && !host.includes('/') ? host : '';
    } catch (_) {
      return '';
    }
  }

  async function ensureCorsStreamHostsLoaded() {
    if (corsStreamHostsLoaded) return;
    if (corsStreamHostsLoadPromise) return corsStreamHostsLoadPromise;
    corsStreamHostsLoadPromise = (async () => {
      try {
        if (settingsRepo && typeof settingsRepo.getArbitrarySetting === 'function') {
          const saved = await settingsRepo.getArbitrarySetting(SETTING_KEYS.CORS_STREAM_ONLY_HOSTS, []);
          if (Array.isArray(saved)) {
            for (let i = 0; i < saved.length; i++) {
              const h = typeof saved[i] === 'string' ? saved[i].trim().toLowerCase() : '';
              if (h && h.length <= 180 && !h.includes('/')) {
                sessionCorsStreamOnlyHosts.delete(h);
                sessionCorsStreamOnlyHosts.add(h);
              }
            }
            while (sessionCorsStreamOnlyHosts.size > MAX_CORS_STREAM_ONLY_HOSTS) {
              const oldest = sessionCorsStreamOnlyHosts.values().next().value;
              if (!oldest) break;
              sessionCorsStreamOnlyHosts.delete(oldest);
            }
          }
        }
      } catch (_) {}
      corsStreamHostsLoaded = true;
    })();
    return corsStreamHostsLoadPromise;
  }

  function flushCorsStreamHostsToSettings() {
    if (isDestroyed || !settingsRepo || typeof settingsRepo.setArbitrarySetting !== 'function') return;
    const list = Array.from(sessionCorsStreamOnlyHosts).slice(-MAX_CORS_STREAM_ONLY_HOSTS);
    settingsRepo.setArbitrarySetting(SETTING_KEYS.CORS_STREAM_ONLY_HOSTS, list).catch(() => {});
  }

  function hasKnownCorsStreamOnlyRouteSync(rawOrNormUrl, trackHint = null) {
    const normU = normalizeAudioUrl(rawOrNormUrl || '');
    if (!normU) return false;
    if (sessionCorsStreamOnlyUrls.has(normU)) return true;
    const hostKey = extractEligibleCorsStreamHost(normU);
    if (hostKey && sessionCorsStreamOnlyHosts.has(hostKey)) return true;
    return Boolean(trackHint && trackHint.corsStreamOnly);
  }

  function persistCorsStreamOnlyFlag(rawOrNormUrl, enabled = true) {
    const normU = normalizeAudioUrl(rawOrNormUrl || '');
    if (!normU) return;
    const flag = Boolean(enabled);
    const hostKey = extractEligibleCorsStreamHost(normU);

    if (flag) {
      if (sessionCorsStreamOnlyUrls.size >= 200) {
        const oldestKey = sessionCorsStreamOnlyUrls.values().next().value;
        if (oldestKey) sessionCorsStreamOnlyUrls.delete(oldestKey);
      }
      sessionCorsStreamOnlyUrls.add(normU);
      if (hostKey) {
        const hadHost = sessionCorsStreamOnlyHosts.has(hostKey);
        const tailHost = hadHost ? Array.from(sessionCorsStreamOnlyHosts).pop() : '';
        if (!hadHost || tailHost !== hostKey) {
          sessionCorsStreamOnlyHosts.delete(hostKey);
          sessionCorsStreamOnlyHosts.add(hostKey);
          while (sessionCorsStreamOnlyHosts.size > MAX_CORS_STREAM_ONLY_HOSTS) {
            const oldestHost = sessionCorsStreamOnlyHosts.values().next().value;
            if (!oldestHost) break;
            sessionCorsStreamOnlyHosts.delete(oldestHost);
          }
          flushCorsStreamHostsToSettings();
        }
      }
      return;
    }

    sessionCorsStreamOnlyUrls.delete(normU);
    if (rawOrNormUrl) sessionCorsStreamOnlyUrls.delete(rawOrNormUrl);
    if (hostKey && sessionCorsStreamOnlyHosts.has(hostKey)) {
      sessionCorsStreamOnlyHosts.delete(hostKey);
      flushCorsStreamHostsToSettings();
    }

    // 若存在 v1.0.8 遗留的单曲 corsStreamOnly 字段，在清除缓存或直连报错纠错时一并清理干净
    if (store && !isDestroyed) {
      const st = store.getState();
      let mutated = false;
      const cleanLegacyArr = (arr) => {
        if (!Array.isArray(arr)) return arr;
        return arr.map((item) => {
          if (!item || !isUrlOriginTrack(item) || !item.corsStreamOnly) return item;
          if (normalizeAudioUrl(item.url || item.originalUrl || '') !== normU) return item;
          mutated = true;
          const copy = Object.assign({}, item);
          delete copy.corsStreamOnly;
          return copy;
        });
      };
      const nextAll = cleanLegacyArr(st.allTracksCache);
      const nextTracks = cleanLegacyArr(st.tracks);
      let nextCur = st.currentTrack;
      if (
        nextCur &&
        nextCur.corsStreamOnly &&
        isUrlOriginTrack(nextCur) &&
        normalizeAudioUrl(nextCur.url || nextCur.originalUrl || '') === normU
      ) {
        mutated = true;
        nextCur = Object.assign({}, nextCur);
        delete nextCur.corsStreamOnly;
      }
      if (mutated) {
        store.setState(
          { allTracksCache: nextAll, tracks: nextTracks, currentTrack: nextCur },
          'urlcache:progress'
        );
      }
    }

    if (trackRepo && !isDestroyed) {
      trackRepo
        .getAllTracks()
        .then(async (all) => {
          if (isDestroyed || !Array.isArray(all)) return;
          for (let i = 0; i < all.length; i++) {
            const sib = all[i];
            if (!sib || !isUrlOriginTrack(sib) || !sib.corsStreamOnly) continue;
            if (normalizeAudioUrl(sib.url || sib.originalUrl || '') !== normU) continue;
            await trackRepo.updateTrackMeta(
              sib.id,
              (rec) => {
                delete rec.corsStreamOnly;
              },
              { browserCacheOnly: true }
            );
          }
        })
        .catch(() => {});
    }
  }

  function diagnoseTrackPlayFailure(track, ctxInfo = {}) {
    if (!track) {
      return {
        shortReason: '歌曲无法播放',
        detailReason: '未能加载该歌曲的音频数据。'
      };
    }
    if (!isUrlOriginTrack(track)) {
      const missingLocal = Boolean(ctxInfo.missingLocal || diskStore.isLocalTrackMarkedMissing(track));
      if (missingLocal) {
        return {
          shortReason: '酒馆本地目录中未找到该音频原文件',
          detailReason:
            '在当前酒馆的 user/files/ 本地目录中找不到这首本地音乐文件（可能是换了新设备/新酒馆后端且原文件尚未存入，或原文件已被清理）。点击下方「补选本地音频」重新选一次文件即可恢复。'
        };
      }
      return {
        shortReason: '本地音频数据损坏或当前浏览器不支持该编码',
        detailReason:
          '已读取到本地文件，但浏览器解码失败。可能是音频文件本身损坏，或使用了当前手机浏览器不支持的特殊编码后缀（建议转换为标准 MP3 / OGG 格式后重新导入）。'
      };
    }

    const rawUrl = String(track.url || track.originalUrl || '').trim();
    const normU = normalizeAudioUrl(rawUrl);
    const isNetease = /(?:^|\/|\.)music\.163\.com|(?:^|\/|\.)music\.126\.net/i.test(normU || rawUrl);
    const rawMsg = String(ctxInfo.rawReason || '').trim();
    const mediaErrCode = Number(ctxInfo.mediaErrorCode) || 0;

    if (isNetease) {
      return {
        shortReason: '网易云VIP/无版权受限或受海外VPN拦截',
        detailReason:
          '这首网易云外链未返回可播放的音频流，常见原因有 2 个：\n' +
          '① 该歌曲在网易云属于 VIP 会员曲、数字专辑或无版权下架曲目（网易云官方 outer/url 外链遇到 VIP 或无版权歌会自动跳转到 404 网页，无法在站外免登录播放）；\n' +
          '② 当前手机/电脑开启了海外 VPN 或代理节点，被网易云限制了海外 IP 访问（可尝试暂时关掉 VPN，或在代理软件里把 music.163.com 设为直连再点一次）。\n' +
          '💡 如果是要打包发给别人的角色卡配乐，推荐把音频文件上传到 Catbox、GitHub 等直链床，别人无需登录也不受 VIP 限制。'
      };
    }

    if (/404|410|不存在|已失效\s*\(404\)/.test(rawMsg)) {
      return {
        shortReason: '音频外链已失效 (HTTP 404)',
        detailReason:
          '音频源站返回了 404（文件不存在或分享链接已过期删除）。请检查链接是否填写完整，或联系卡片作者更换新的有效音频直链。'
      };
    }

    if (ctxInfo.sawNetworkTimeout || /超时|timeout/i.test(rawMsg) || mediaErrCode === 2) {
      return {
        shortReason: '连接音频平台超时或网络中断',
        detailReason:
          '连接该音频外链超时或传输中断。若链接托管在 Catbox（files.catbox.moe）、GitHub、Archive.org 等海外平台，国内网络直连可能无法访问，请检查网络连接或切换可用代理节点后重试。'
      };
    }

    if (ctxInfo.sawNonAudioPayload || /网页而非音频/.test(rawMsg)) {
      return {
        shortReason: '链接返回的是网页而非音频文件',
        detailReason:
          '该网址返回的不是音频流而是普通 HTML 网页（常见于原直链已失效跳回网站首页/404 页、网盘分享页需要登录提取，或粘贴的是播放页面网址而非 .mp3/.ogg 音频直链）。'
      };
    }

    if (ctxInfo.webAudioDecodeFailed || mediaErrCode === 3) {
      return {
        shortReason: '音频数据损坏或浏览器不支持该编码',
        detailReason:
          '已连接到该链接，但音频流解码失败。可能是远端音频文件损坏，或采用了当前浏览器不支持的特殊封装编码（建议改用标准 MP3 / OGG 音频直链）。'
      };
    }

    return {
      shortReason: rawMsg || '外链失效、防盗链拦截或网络无法访问',
      detailReason:
        '浏览器未能从该链接获取到可播放的音频流（可能是源站开启了防盗链拒绝站外播放、原链接已过期失效，或当前网络环境无法访问该域名）。建议更换为白名单公共直链平台（如 Catbox / GitHub）。'
    };
  }

  function maybeOpenInteractivePlayFailModal(track, ctxInfo = {}) {
    if (!track || !isAlive()) return;
    const stNow = store.getState();
    if (!stNow.modalOpen) return;
    const diag = diagnoseTrackPlayFailure(track, ctxInfo);
    const rawUrl = isUrlOriginTrack(track) ? String(track.url || track.originalUrl || '').trim() : '';
    store.setState(
      {
        activeSubModal: {
          type: 'play_fail_diag',
          trackId: track.id || '',
          title: String(track.title || '未命名曲目'),
          isLocal: !isUrlOriginTrack(track),
          fromEmbeddedCard: Boolean(track.fromEmbeddedCard),
          url: rawUrl,
          hostLabel: isUrlOriginTrack(track)
            ? extractHostForDisplay(rawUrl)
            : `酒馆本地音频 (${track.localFileName || 'user/files/'})`,
          shortReason: diag.shortReason,
          detailReason: diag.detailReason
        }
      },
      'audio:play_fail_diag'
    );
  }

  function setUrlTrackPlayFailureReason(track, reasonText) {
    if (isDestroyed || !store || !track || !track.id || !isUrlOriginTrack(track)) return;
    const clean = String(reasonText || '').trim();
    const curMap = store.getState().urlTrackFailureReasons || {};
    if (!clean) {
      if (Object.prototype.hasOwnProperty.call(curMap, track.id)) {
        const nextMap = Object.assign({}, curMap);
        delete nextMap[track.id];
        store.setState({ urlTrackFailureReasons: nextMap }, 'audio:url_fail_cleared');
      }
      return;
    }
    if (curMap[track.id] !== clean) {
      const nextMap = Object.assign({}, curMap, { [track.id]: clean });
      store.setState({ urlTrackFailureReasons: nextMap }, 'audio:url_fail_reason');
    }
  }

  function clearUrlTrackPlayFailureReason(track) {
    setUrlTrackPlayFailureReason(track, '');
  }

  function collectTrackIdsMatchingNormUrl(normU, primaryTrackId = '') {
    const ids = new Set();
    if (primaryTrackId) ids.add(primaryTrackId);
    if (normU && store) {
      const st = store.getState();
      const scan = (arr) => {
        if (!Array.isArray(arr)) return;
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          if (item && item.id && isUrlOriginTrack(item)) {
            if (normalizeAudioUrl(item.url || item.originalUrl || '') === normU) {
              ids.add(item.id);
            }
          }
        }
      };
      scan(st.allTracksCache);
      scan(st.tracks);
    }
    return Array.from(ids);
  }

  function flushUrlLoadProgressToStore(normU, primaryTrackId, pctOrNull) {
    if (isDestroyed || !store) return;
    const ids = collectTrackIdsMatchingNormUrl(normU, primaryTrackId);
    if (ids.length === 0) return;
    const curMap = store.getState().urlLoadingProgress || {};
    let changed = false;
    const nextMap = Object.assign({}, curMap);
    for (let i = 0; i < ids.length; i++) {
      const tid = ids[i];
      if (pctOrNull === null || pctOrNull <= 0) {
        if (Object.prototype.hasOwnProperty.call(nextMap, tid)) {
          delete nextMap[tid];
          changed = true;
        }
      } else {
        const cleanPct = Math.max(1, Math.min(100, Math.round(pctOrNull)));
        if (nextMap[tid] !== cleanPct) {
          nextMap[tid] = cleanPct;
          changed = true;
        }
      }
    }
    if (changed) {
      store.setState({ urlLoadingProgress: nextMap }, 'audio:url_load_progress');
    }
  }

  function clearSessionTimers(sess) {
    if (!sess) return;
    if (sess.trickleTimer) {
      clearInterval(sess.trickleTimer);
      sess.trickleTimer = null;
    }
    if (sess.pendingFlushTimer) {
      clearTimeout(sess.pendingFlushTimer);
      sess.pendingFlushTimer = null;
    }
    if (sess.hideTimer) {
      clearTimeout(sess.hideTimer);
      sess.hideTimer = null;
    }
  }

  function ensureActiveUrlLoadSession(track, ownerTag, forceVisibleStart = false) {
    if (!track || !isUrlOriginTrack(track) || isDestroyed) return null;
    const normU = normalizeAudioUrl(track.url || track.originalUrl || '');
    if (!normU) return null;

    let sess = activeUrlLoadSessions.get(normU);
    if (sess && sess.completed) {
      clearSessionTimers(sess);
      activeUrlLoadSessions.delete(normU);
      sess = null;
    }
    if (!sess) {
      const alreadyWarm = Boolean(
        completedUrlLoadsInSession.has(normU) ||
        sessionCorsStreamOnlyUrls.has(normU) ||
        Boolean(track && track.corsStreamOnly) ||
        webAudioBufferLru.has(`url:${normU}`) ||
        isBrowserCachedUrlTrack(track)
      );
      sess = {
        normUrl: normU,
        primaryTrackId: track.id,
        owners: new Set(),
        visible: false,
        completed: false,
        pct: 0,
        lastFlushedPct: 0,
        lastFlushAt: 0,
        trickleTimer: null,
        pendingFlushTimer: null,
        hideTimer: null,
        cancelSilentProbe: null
      };
      activeUrlLoadSessions.set(normU, sess);
      if ((forceVisibleStart && !alreadyWarm) || !alreadyWarm) {
        activateUrlLoadSessionVisibility(sess);
      }
    } else if (track.id) {
      sess.primaryTrackId = track.id;
      const alreadyWarmNow = Boolean(
        completedUrlLoadsInSession.has(normU) ||
        sessionCorsStreamOnlyUrls.has(normU) ||
        Boolean(track && track.corsStreamOnly) ||
        webAudioBufferLru.has(`url:${normU}`) ||
        isBrowserCachedUrlTrack(track)
      );
      if (forceVisibleStart && !alreadyWarmNow && !sess.visible) {
        activateUrlLoadSessionVisibility(sess);
      } else if (sess.visible && sess.pct > 0) {
        flushUrlLoadProgressToStore(sess.normUrl, sess.primaryTrackId, sess.pct);
      }
    }
    if (ownerTag) sess.owners.add(ownerTag);
    return sess;
  }

  function activateUrlLoadSessionVisibility(sess) {
    if (!sess || sess.visible || sess.completed || isDestroyed) return;
    sess.visible = true;
    sess.pct = Math.max(1, sess.pct || 1);
    sess.lastFlushedPct = sess.pct;
    sess.lastFlushAt = Date.now();
    flushUrlLoadProgressToStore(sess.normUrl, sess.primaryTrackId, sess.pct);
    if (!sess.trickleTimer) {
      sess.trickleTimer = setInterval(() => {
        if (isDestroyed || sess.completed || !sess.visible) {
          if (sess.trickleTimer) {
            clearInterval(sess.trickleTimer);
            sess.trickleTimer = null;
          }
          return;
        }
        if (sess.pct < 85) {
          const step = sess.pct < 30 ? 3 : sess.pct < 60 ? 2 : 1;
          const next = Math.min(85, sess.pct + step);
          if (next > sess.pct) {
            sess.pct = next;
            sess.lastFlushAt = Date.now();
            flushUrlLoadProgressToStore(sess.normUrl, sess.primaryTrackId, sess.pct);
          }
        }
      }, 220);
    }
  }

  function reportUrlTrackLoadProgress(track, rawPct, forceFlush = false, allowActivateVisibility = false) {
    if (!track || !isUrlOriginTrack(track) || isDestroyed) return;
    const normU = normalizeAudioUrl(track.url || track.originalUrl || '');
    if (!normU) return;
    // 严禁在无活跃加载 owner 时凭空复活已结束的进度会话；且仅当真正发生网络拉取（allowActivateVisibility === true）时才允许点亮隐藏会话，
    // 彻底杜绝移动端命中本地 IndexedDB 离线缓存做重解码（93%/98%）或已缓冲流式切歌（68%/88%）时重复弹出加载标签！
    const sess = activeUrlLoadSessions.get(normU);
    if (!sess || sess.completed || sess.owners.size === 0) return;
    if (!sess.visible) {
      if (!allowActivateVisibility) return;
      activateUrlLoadSessionVisibility(sess);
    }
    const clamped = Math.max(1, Math.min(99, Math.round(Number(rawPct) || 1)));
    if (clamped <= sess.pct && !forceFlush) return;
    sess.pct = Math.max(sess.pct, clamped);
    const now = Date.now();
    const bigStep = sess.pct - (sess.lastFlushedPct || 0) >= 10;
    if (forceFlush || bigStep || now - sess.lastFlushAt >= 65) {
      if (sess.pendingFlushTimer) {
        clearTimeout(sess.pendingFlushTimer);
        sess.pendingFlushTimer = null;
      }
      sess.lastFlushAt = now;
      sess.lastFlushedPct = sess.pct;
      flushUrlLoadProgressToStore(sess.normUrl, track.id || sess.primaryTrackId, sess.pct);
    } else if (!sess.pendingFlushTimer) {
      const waitMs = Math.max(16, 65 - (now - sess.lastFlushAt));
      sess.pendingFlushTimer = setTimeout(() => {
        sess.pendingFlushTimer = null;
        if (isDestroyed || sess.completed || !sess.visible) return;
        sess.lastFlushAt = Date.now();
        sess.lastFlushedPct = sess.pct;
        flushUrlLoadProgressToStore(sess.normUrl, sess.primaryTrackId, sess.pct);
      }, waitMs);
    }
  }

  function releaseUrlTrackLoadSession(track, ownerTag, ok) {
    if (!track || !isUrlOriginTrack(track)) return;
    const normU = normalizeAudioUrl(track.url || track.originalUrl || '');
    if (!normU) return;
    const sess = activeUrlLoadSessions.get(normU);
    if (!sess) return;

    if (ownerTag) sess.owners.delete(ownerTag);
    // 若主动播放已加载成功（100%），立即完成并收起标签；若仅单个 owner 退出但后台预加载仍在继续，则交由剩余 owner 收尾
    if (!ok && sess.owners.size > 0 && !isDestroyed) {
      return;
    }

    sess.owners.clear();
    sess.completed = true;
    clearSessionTimers(sess);
    if (sess.cancelSilentProbe) {
      const cancelFn = sess.cancelSilentProbe;
      sess.cancelSilentProbe = null;
      try { cancelFn(); } catch (_) {}
    }

    if (ok && !isDestroyed) {
      if (completedUrlLoadsInSession.size >= 400) {
        const oldestDone = completedUrlLoadsInSession.values().next().value;
        if (oldestDone) completedUrlLoadsInSession.delete(oldestDone);
      }
      completedUrlLoadsInSession.add(normU);
    }

    if (!sess.visible || isDestroyed) {
      clearSessionTimers(sess);
      activeUrlLoadSessions.delete(normU);
      if (!isDestroyed) {
        flushUrlLoadProgressToStore(normU, track.id || sess.primaryTrackId, null);
      }
      return;
    }

    if (ok) {
      sess.pct = 100;
      flushUrlLoadProgressToStore(normU, track.id || sess.primaryTrackId, 100);
      sess.hideTimer = setTimeout(() => {
        sess.hideTimer = null;
        if (activeUrlLoadSessions.get(normU) === sess) {
          activeUrlLoadSessions.delete(normU);
        }
        if (!isDestroyed) {
          flushUrlLoadProgressToStore(normU, track.id || sess.primaryTrackId, null);
        }
      }, 180);
    } else {
      clearSessionTimers(sess);
      activeUrlLoadSessions.delete(normU);
      flushUrlLoadProgressToStore(normU, track.id || sess.primaryTrackId, null);
    }
  }

  async function prefetchSingleImportedUrlTrack(track) {
    if (!track || !isUrlOriginTrack(track) || isBrowserCachedUrlTrack(track) || !isAlive()) return false;
    const normU = normalizeAudioUrl(track.url || track.originalUrl || '');
    if (!normU || !isValidAudioUrl(normU, false)) return false;
    if (activePlayLoadingTrackId === track.id) return false;

    await ensureCorsStreamHostsLoaded();
    if (!isAlive() || activePlayLoadingTrackId === track.id) return false;

    const sess = ensureActiveUrlLoadSession(track, 'prefetch', true);
    if (!sess) return false;

    const runSilentAudioStreamProbe = async () => {
      reportUrlTrackLoadProgress(track, 62, true, true);
      const AudioClass =
        typeof customAudioCtor === 'function'
          ? customAudioCtor
          : typeof globalThis.window !== 'undefined' && typeof globalThis.window.Audio === 'function'
          ? globalThis.window.Audio
          : null;
      if (!AudioClass || activePlayLoadingTrackId === track.id) return true;
      let confirmedCanPlay = false;
      const probeRes = await new Promise((resolve) => {
        let settled = false;
        let probeTimer = null;
        let probeAudio = null;
        const finishProbe = (resVal) => {
          if (settled) return;
          settled = true;
          if (sess.cancelSilentProbe) sess.cancelSilentProbe = null;
          if (probeTimer) {
            clearTimeout(probeTimer);
            probeTimer = null;
          }
          if (probeAudio) {
            try {
              probeAudio.onloadedmetadata = null;
              probeAudio.oncanplay = null;
              probeAudio.oncanplaythrough = null;
              probeAudio.onerror = null;
              probeAudio.pause();
              probeAudio.removeAttribute('src');
              if (typeof probeAudio.load === 'function') probeAudio.load();
            } catch (_) {}
            probeAudio = null;
          }
          resolve(resVal);
        };
        sess.cancelSilentProbe = () => finishProbe(true);
        try {
          probeAudio = new AudioClass();
          probeAudio.preload = 'auto';
          probeAudio.muted = true;
          probeAudio.volume = 0;
          probeAudio.referrerPolicy = 'no-referrer';
          probeAudio.onloadedmetadata = () => {
            reportUrlTrackLoadProgress(track, 82, true, true);
          };
          probeAudio.oncanplay = () => {
            confirmedCanPlay = true;
            reportUrlTrackLoadProgress(track, 96, true, true);
            finishProbe(true);
          };
          probeAudio.oncanplaythrough = () => {
            confirmedCanPlay = true;
            finishProbe(true);
          };
          probeAudio.onerror = () => {
            persistCorsStreamOnlyFlag(normU, false);
            finishProbe(false);
          };
          probeTimer = setTimeout(() => finishProbe(true), 1600);
          probeAudio.src = normU;
          if (typeof probeAudio.load === 'function') probeAudio.load();
        } catch (_) {
          finishProbe(true);
        }
      });
      if (probeRes && confirmedCanPlay && isAlive()) {
        await urlCacheManager.markTrackBrowserCachedBytes(
          track,
          Math.max(Number(track.browserCacheBytes) || 0, 24576),
          100
        );
      }
      return probeRes;
    };

    let ok = false;
    try {
      // 若该网站域名已被识别为防盗链流式源站（如 videotourl.com），同站后续导入的新歌直接跳过 3 级跨域中继失败等待，0ms 直走原生流式预热！
      if (!track.fromEmbeddedCard && hasKnownCorsStreamOnlyRouteSync(normU, track)) {
        const fastProbeOk = await runSilentAudioStreamProbe();
        if (fastProbeOk) {
          ok = true;
          return true;
        }
        if (!isAlive()) return false;
      }

      const blob = await audioFetcher.fetchExternalAudioBlobWithFallback(
        normU,
        track.id,
        MAX_IMPORT_AUDIO_BYTES,
        Boolean(track.fromEmbeddedCard),
        (pct) => reportUrlTrackLoadProgress(track, pct, false, true)
      );
      if (!isAlive()) return false;
      if (blob && blob.size >= 128) {
        reportUrlTrackLoadProgress(track, 95, true);
        await urlCacheManager.markTrackBrowserCachedBytes(track, blob.size, 100);
        ok = true;
        return true;
      }
    } catch (fetchErr) {
      if (!isAlive()) return false;
      if (
        fetchErr &&
        !isFatalSecurityFetchError(fetchErr) &&
        !fetchErr.hardNonPlayable &&
        fetchErr.corsBlocked &&
        !track.fromEmbeddedCard
      ) {
        persistCorsStreamOnlyFlag(normU, true);
        ok = await runSilentAudioStreamProbe();
        return ok;
      }
    } finally {
      releaseUrlTrackLoadSession(track, 'prefetch', ok && isAlive());
    }
    return false;
  }

  async function prefetchImportedUrlTracks(tracksList) {
    if (!Array.isArray(tracksList) || tracksList.length === 0 || !isAlive()) return;
    const candidates = tracksList
      .filter((t) => t && isUrlOriginTrack(t) && !isBrowserCachedUrlTrack(t))
      .slice(0, 3);
    for (let i = 0; i < candidates.length; i++) {
      if (!isAlive()) break;
      await prefetchSingleImportedUrlTrack(candidates[i]);
    }
  }

  function isAlive() {
    return !isDestroyed;
  }

  function isDocHidden() {
    try {
      return Boolean(typeof globalThis.document !== 'undefined' && globalThis.document.hidden);
    } catch (_) {
      return false;
    }
  }

  function isHtml5ZeroClickEligible() {
    if (typeof customAudioCtor === 'function') return true;
    try {
      return typeof globalThis.window !== 'undefined' && typeof globalThis.window.Audio === 'function';
    } catch (_) {
      return false;
    }
  }

  function isDeckAlignedWithTrack(deck, track) {
    return Boolean(
      deck &&
      track &&
      track.id &&
      deck.hasLoadedSource() &&
      !deck.hasError() &&
      deck.trackId === track.id
    );
  }

  function targetBgmVolume() {
    const s = store.getState().settings;
    return s.muted ? 0 : s.volume;
  }

  function getOrCreateSharedAudioContext() {
    if (isDestroyed) return null;
    if (sharedAudioCtx) return sharedAudioCtx;
    try {
      const CtxCtor =
        customAudioContextCtor ||
        (typeof globalThis.window !== 'undefined' && (globalThis.window.AudioContext || globalThis.window.webkitAudioContext)) ||
        globalThis.AudioContext;
      if (typeof CtxCtor === 'function') {
        try {
          sharedAudioCtx = new CtxCtor({ latencyHint: 'playback' });
        } catch (_) {
          sharedAudioCtx = new CtxCtor();
        }
        if (sharedAudioCtx && !audioCtxMonitorBound && typeof sharedAudioCtx.addEventListener === 'function') {
          audioCtxMonitorBound = true;
          sharedAudioCtx.addEventListener('statechange', () => {
            handleSharedAudioContextStateChanged(sharedAudioCtx ? sharedAudioCtx.state : '');
          });
        }
      }
    } catch (_) {
      sharedAudioCtx = null;
    }
    return sharedAudioCtx;
  }

  function tryResumeSharedAudioContext() {
    if (isDestroyed) return null;
    if (isDocHidden() && !wantPlaying && !(store && store.getState().isPlaying)) {
      return sharedAudioCtx;
    }
    configureAmbientAudioSession();
    const ctx = getOrCreateSharedAudioContext();
    if (ctx && ctx.state !== 'running' && ctx.state !== 'closed') {
      try {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {}
    }
    return ctx;
  }

  function syncBackgroundKeepAliveNode(shouldHoldOpen) {
    const stNow = store.getState();
    // 移动端触屏浏览器严禁在后台额外挂载无限循环静音振荡源节点，避免 OriginOS / MIUI / iOS 将后台标签页判定为高耗电活跃进程强行杀掉重载！
    const effectiveHold = Boolean(
      !isDestroyed &&
      shouldHoldOpen &&
      !isCoarseTouchMobileEnv() &&
      isDocHidden() &&
      !(stNow && stNow.settings && stNow.settings.pauseOnBackground)
    );
    if (!effectiveHold) {
      if (bgKeepAliveSource) {
        try { bgKeepAliveSource.stop(0); } catch (_) {}
        try { bgKeepAliveSource.disconnect(); } catch (_) {}
        bgKeepAliveSource = null;
      }
      if (bgKeepAliveGain) {
        try { bgKeepAliveGain.disconnect(); } catch (_) {}
        bgKeepAliveGain = null;
      }
      return;
    }
    if (bgKeepAliveSource) return;
    const ctx = getOrCreateSharedAudioContext();
    if (!ctx || typeof ctx.createBuffer !== 'function' || typeof ctx.createBufferSource !== 'function') return;
    try {
      const sr = ctx.sampleRate || 44100;
      const silentBuf = ctx.createBuffer(1, sr, sr);
      const gain = ctx.createGain();
      gain.gain.value = 0;
      gain.connect(ctx.destination);
      const src = ctx.createBufferSource();
      src.buffer = silentBuf;
      src.loop = true;
      src.connect(gain);
      src.start(0);
      bgKeepAliveGain = gain;
      bgKeepAliveSource = src;
    } catch (_) {}
  }

  function isHardwareSingleLoopAppropriate(targetTrackId) {
    const st = store.getState();
    if (!st.settings) return false;
    const curTrk =
      targetTrackId && st.allTracksCache
        ? st.allTracksCache.find((t) => t && t.id === targetTrackId) || st.currentTrack
        : st.currentTrack;
    if (curTrk && isTrueLocalOriginalLinkTrack(curTrk) && !getPackTavernDiskPath(curTrk)) return false;
    if (st.settings.loopMode === 'single') return true;
    const pool = getEffectivePoolSync();
    if (pool && pool.length === 1 && (!targetTrackId || pool[0].id === targetTrackId)) return true;
    return false;
  }

  let activeDeck = null;
  let standbyDeck = null;

  const deckFactoryOpts = {
    getSharedAudioCtx: getOrCreateSharedAudioContext,
    tryResumeSharedAudioCtx: tryResumeSharedAudioContext,
    isHardwareSingleLoopAppropriate,
    getAudioMixState: () => {
      const st = store.getState();
      return { muted: Boolean(st.settings.muted), duckFactor: st.duckFactor };
    },
    getSiblingDeck: (selfDeck) => (selfDeck === activeDeck ? standbyDeck : selfDeck === standbyDeck ? activeDeck : null),
    syncBackgroundKeepAliveNode,
    isHtml5ZeroClickEligible,
    AudioCtor: customAudioCtor
  };

  activeDeck = createAudioDeck(deckFactoryOpts);
  standbyDeck = createAudioDeck(deckFactoryOpts);

  function estimateAudioBufferPcmBytes(audioBuffer, fallbackCompressedBytes = 0) {
    if (!audioBuffer) return 0;
    const explicitPcm = Number(audioBuffer.pcmByteLength) || 0;
    if (explicitPcm > 0) return Math.floor(explicitPcm);
    const channels = Math.max(1, Number(audioBuffer.numberOfChannels) || 2);
    const length = Number(audioBuffer.length) || 0;
    if (length > 0) return Math.floor(channels * length * 4);
    const dur = Number(audioBuffer.duration) || 0;
    const sr = Math.max(8000, Number(audioBuffer.sampleRate) || 44100);
    if (dur > 0) return Math.floor(dur * sr * channels * 4);
    return Math.max(65536, Math.floor((Number(fallbackCompressedBytes) || 0) * 8));
  }

  function getProtectedLiveBuffersSet() {
    const prot = new Set();
    if (activeDeck) {
      if (activeDeck.waBuffer && (!activeDeck.isPaused() || wantPlaying || activeDeck.fadeTimer)) {
        prot.add(activeDeck.waBuffer);
      }
      if (activeDeck.pendingWaUpgradeBuffer) {
        prot.add(activeDeck.pendingWaUpgradeBuffer);
      }
    }
    if (standbyDeck) {
      if (standbyDeck.waBuffer && (!standbyDeck.isPaused() || standbyDeck.fadeTimer)) {
        prot.add(standbyDeck.waBuffer);
      }
    }
    return prot;
  }

  function releaseIdleStandbyDeckBuffer() {
    if (standbyDeck && standbyDeck !== activeDeck && standbyDeck.isPaused() && !standbyDeck.fadeTimer) {
      if (standbyDeck.waBuffer || standbyDeck.pendingWaUpgradeBuffer) {
        standbyDeck.releaseBuffer();
      }
    }
  }

  function computeLruTotalPcmBytes() {
    let total = 0;
    webAudioBufferLru.forEach((entry) => {
      total += Number(entry && entry.pcmBytes) || 0;
    });
    return total;
  }

  function enforceWebAudioMemoryBudget(justInsertedKey = '') {
    const maxEntries = getEffectiveMaxCacheEntries();
    const maxPcmBytes = getEffectiveMaxCachePcmBytes();
    const protectedBuffers = getProtectedLiveBuffersSet();

    // 第一轮优先淘汰非活动（未被 activeDeck / 交叉淡出 standbyDeck 引用）的最久未使用缓存条目
    let totalPcm = computeLruTotalPcmBytes();
    if (webAudioBufferLru.size > maxEntries || totalPcm > maxPcmBytes) {
      releaseIdleStandbyDeckBuffer();
      const keys = Array.from(webAudioBufferLru.keys());
      for (let i = 0; i < keys.length; i++) {
        if (webAudioBufferLru.size <= maxEntries && totalPcm <= maxPcmBytes) {
          break;
        }
        const k = keys[i];
        if (k === justInsertedKey && webAudioBufferLru.size > 1) continue;
        const entry = webAudioBufferLru.get(k);
        if (entry && protectedBuffers.has(entry.buffer)) continue;
        totalPcm -= Number(entry && entry.pcmBytes) || 0;
        webAudioBufferLru.delete(k);
      }
    }

    // 第二轮兜底：若活动+淡出曲目本身已在缓存 Map 中使 Map 自身超过预算，仅从 LRU Map 摘除旧引用，不中断当前播放音频
    totalPcm = computeLruTotalPcmBytes();
    if (webAudioBufferLru.size > maxEntries || totalPcm > maxPcmBytes) {
      const keys = Array.from(webAudioBufferLru.keys());
      for (let i = 0; i < keys.length; i++) {
        if (webAudioBufferLru.size <= maxEntries && totalPcm <= maxPcmBytes) {
          break;
        }
        const k = keys[i];
        if (k === justInsertedKey && webAudioBufferLru.size > 1) continue;
        const entry = webAudioBufferLru.get(k);
        totalPcm -= Number(entry && entry.pcmBytes) || 0;
        webAudioBufferLru.delete(k);
      }
    }
  }

  function putWebAudioBufferCache(cacheKey, audioBuffer, byteLength) {
    if (!cacheKey || !audioBuffer) return false;
    const maxPcmBytes = getEffectiveMaxCachePcmBytes();
    const pcmBytes = estimateAudioBufferPcmBytes(audioBuffer, byteLength);
    if (webAudioBufferLru.has(cacheKey)) {
      webAudioBufferLru.delete(cacheKey);
    }

    // 单首 PCM 超过预算上限：允许当前 activeDeck 正常播放，但禁止长期驻留 LRU 缓存，并排空空闲缓存引用
    if (pcmBytes > maxPcmBytes) {
      releaseIdleStandbyDeckBuffer();
      const protectedBuffers = getProtectedLiveBuffersSet();
      Array.from(webAudioBufferLru.keys()).forEach((k) => {
        const entry = webAudioBufferLru.get(k);
        if (!entry || !protectedBuffers.has(entry.buffer)) {
          webAudioBufferLru.delete(k);
        }
      });
      return false;
    }

    webAudioBufferLru.set(cacheKey, {
      buffer: audioBuffer,
      byteLength: Number(byteLength) || 0,
      pcmBytes,
      rawBlob: null
    });
    enforceWebAudioMemoryBudget(cacheKey);
    return true;
  }

  function getMemoryStats() {
    const lruPcmBytes = computeLruTotalPcmBytes();
    const activeDeckPcmBytes =
      activeDeck && activeDeck.waBuffer ? estimateAudioBufferPcmBytes(activeDeck.waBuffer, activeDeck.waByteLength) : 0;
    const standbyDeckPcmBytes =
      standbyDeck && standbyDeck.waBuffer
        ? estimateAudioBufferPcmBytes(standbyDeck.waBuffer, standbyDeck.waByteLength)
        : 0;
    let lruHasNonNullRawBlob = false;
    webAudioBufferLru.forEach((entry) => {
      if (entry && entry.rawBlob !== null) lruHasNonNullRawBlob = true;
    });
    return {
      lruEntryCount: webAudioBufferLru.size,
      lruKeys: Array.from(webAudioBufferLru.keys()),
      lruPcmBytes,
      lruHasNonNullRawBlob,
      activeDeckPcmBytes,
      standbyDeckPcmBytes,
      budgetBytes: MAX_WEBAUDIO_CACHE_PCM_BYTES,
      maxEntries: MAX_WEBAUDIO_CACHE_ENTRIES
    };
  }

  function ensureActiveUrlTrackCacheRecorded(trackHint) {
    const st = store.getState();
    const baseTrk = trackHint || st.currentTrack;
    if (!baseTrk || !isUrlOriginTrack(baseTrk) || !activeDeck || activeDeck.trackId !== baseTrk.id) return;
    const liveTrk =
      (Array.isArray(st.allTracksCache) && st.allTracksCache.find((t) => t && t.id === baseTrk.id)) ||
      baseTrk;
    if (isBrowserCachedUrlTrack(liveTrk)) return;

    const normU = normalizeAudioUrl(liveTrk.url || liveTrk.originalUrl || '');
    if (!normU) return;

    if (activeDeck.mode === 'webaudio' && activeDeck.waBuffer) {
      const dur = Number(activeDeck.waBuffer.duration) || 30;
      const bytes =
        Number(activeDeck.waByteLength) > 0
          ? Number(activeDeck.waByteLength)
          : activeDeck.waRawBlob && Number(activeDeck.waRawBlob.size) > 0
          ? Number(activeDeck.waRawBlob.size)
          : Math.max(32768, Math.round(dur * 16000));
      if (activeDeck.waRawBlob) {
        const blobToPersist = activeDeck.waRawBlob;
        activeDeck.waRawBlob = null;
        urlCacheManager.writeCachedUrlAudioBlob(normU, blobToPersist, liveTrk.mime || 'audio/mpeg').catch(() => {});
      }
      urlCacheManager.markTrackBrowserCachedBytes(liveTrk, bytes, 100);
    } else if (activeDeck.mode === 'html5' && activeDeck.audio) {
      urlCacheManager.recordBrowserStreamCacheProgress(liveTrk, activeDeck.audio, false);
    }
  }

  function evictWebAudioCacheForTrackOrUrls(trackId, urlsList) {
    if (trackId) {
      Array.from(webAudioBufferLru.keys()).forEach((k) => {
        if (k.startsWith(`local:${trackId}:`) || k === `local:${trackId}` || k.startsWith(`pack:${trackId}:`)) {
          webAudioBufferLru.delete(k);
        }
      });
    }
    const normPurgedSet = new Set();
    if (Array.isArray(urlsList)) {
      urlsList.forEach((u) => {
        if (!u) return;
        const nu = normalizeAudioUrl(u);
        sessionCorsStreamOnlyUrls.delete(u);
        completedUrlLoadsInSession.delete(u);
        persistCorsStreamOnlyFlag(u, false);
        if (nu) {
          normPurgedSet.add(nu);
          sessionCorsStreamOnlyUrls.delete(nu);
          completedUrlLoadsInSession.delete(nu);
          persistCorsStreamOnlyFlag(nu, false);
        }
        webAudioBufferLru.delete(`url:${u}`);
        webAudioBufferLru.delete(`disk:${u}`);
        if (nu && nu !== u) {
          webAudioBufferLru.delete(`url:${nu}`);
          webAudioBufferLru.delete(`disk:${nu}`);
        }
      });
    }

    // 若被清理缓存的曲目正处于暂停态驻留在声卡内存中，同步释放旧内存缓冲；若正在播放则标记下次重载，确保修改直链或清缓存后绝不复用旧缓冲！
    const st = store.getState();
    const findTrkById = (id) =>
      id
        ? (st.allTracksCache || []).find((t) => t && t.id === id) ||
          (st.currentTrack && st.currentTrack.id === id ? st.currentTrack : null)
        : null;

    if (trackId) {
      const evictedTrk = findTrkById(trackId);
      if (evictedTrk && isUrlOriginTrack(evictedTrk)) {
        const evNorm = normalizeAudioUrl(evictedTrk.url || evictedTrk.originalUrl || '');
        if (evNorm) {
          sessionCorsStreamOnlyUrls.delete(evNorm);
          completedUrlLoadsInSession.delete(evNorm);
          persistCorsStreamOnlyFlag(evNorm, false);
        }
      }
    }

    const deckMatchesEvicted = (d) => {
      if (!d || !d.trackId) return false;
      if (trackId && d.trackId === trackId) return true;
      if (normPurgedSet.size > 0) {
        const dTrk = findTrkById(d.trackId);
        if (dTrk && isUrlOriginTrack(dTrk)) {
          const dUrl = normalizeAudioUrl(dTrk.url || dTrk.originalUrl || '');
          if (dUrl && normPurgedSet.has(dUrl)) return true;
        }
      }
      return false;
    };

    if (standbyDeck && deckMatchesEvicted(standbyDeck)) {
      clearDeckFade(standbyDeck);
      standbyDeck.releaseBuffer();
    }
    if (activeDeck && deckMatchesEvicted(activeDeck)) {
      if (activeDeck.isPaused()) {
        clearDeckFade(activeDeck);
        activeDeck.releaseBuffer();
      } else {
        activeDeck.pendingLocalCacheUpgrade = true;
      }
    }
  }

  function emitProgressTick() {
    const st = store.getState();
    if (st.isPlaying && st.currentTrack && isUrlOriginTrack(st.currentTrack)) {
      ensureActiveUrlTrackCacheRecorded(st.currentTrack);
    }
    eventBus.emit('audio:progress', {
      currentTime: activeDeck ? activeDeck.getCurrentTime() : 0,
      duration: activeDeck ? activeDeck.getDuration() : 0
    });
  }

  async function recordTrackPlayCount(track) {
    if (!track || !track.id) return;
    const now = Date.now();
    const withinCountThrottle = now - (lastPlayCountRecordedAt[track.id] || 0) < 1200;
    if (!withinCountThrottle) {
      lastPlayCountRecordedAt[track.id] = now;
    }

    const playedNormUrl = isUrlOriginTrack(track) ? normalizeAudioUrl(track.url || track.originalUrl || '') : '';
    const st = store.getState();
    const siblingUrlTrackIds =
      playedNormUrl && Array.isArray(st.allTracksCache)
        ? st.allTracksCache
            .filter(
              (x) =>
                x &&
                x.id !== track.id &&
                isUrlOriginTrack(x) &&
                normalizeAudioUrl(x.url || x.originalUrl || '') === playedNormUrl
            )
            .map((x) => x.id)
        : [];

    try {
      let updatedTrack = null;
      if (typeof trackRepo.incrementTrackPlayCountAtomic === 'function') {
        const res = await trackRepo.incrementTrackPlayCountAtomic({
          trackId: track.id,
          siblingUrlTrackIds,
          playedAt: now,
          incrementCount: !withinCountThrottle
        });
        updatedTrack = res ? res.updatedTrack : null;
      } else {
        await settingsRepo.setLastPlayedTrackId(track.id);
        updatedTrack = await trackRepo.updateTrackMeta(track.id, (rec) => {
          rec.playCount = withinCountThrottle
            ? Math.max(1, Number(rec.playCount) || 0)
            : (Number(rec.playCount) || 0) + 1;
          rec.lastPlayedAt = now;
        });
      }

      const finalCnt = updatedTrack
        ? Number(updatedTrack.playCount) || 0
        : withinCountThrottle
        ? Math.max(1, Number(track.playCount) || 0)
        : (Number(track.playCount) || 0) + 1;
      const finalPlayedAt = updatedTrack ? Number(updatedTrack.lastPlayedAt) || now : now;

      track.playCount = finalCnt;
      track.lastPlayedAt = finalPlayedAt;
      if (updatedTrack && updatedTrack.playByClient) {
        track.playBaseCount = updatedTrack.playBaseCount;
        track.playByClient = Object.assign({}, updatedTrack.playByClient);
      }

      const curSt = store.getState();
      const syncArr = (arr) => {
        if (!Array.isArray(arr)) return;
        arr.forEach((x) => {
          if (!x) return;
          if (x.id === track.id) {
            x.playCount = Math.max(Number(x.playCount) || 0, finalCnt);
            x.lastPlayedAt = Math.max(Number(x.lastPlayedAt) || 0, finalPlayedAt);
            if (updatedTrack && updatedTrack.playByClient) {
              x.playBaseCount = updatedTrack.playBaseCount;
              x.playByClient = Object.assign({}, updatedTrack.playByClient);
            }
          } else if (
            playedNormUrl &&
            isUrlOriginTrack(x) &&
            normalizeAudioUrl(x.url || x.originalUrl || '') === playedNormUrl
          ) {
            x.lastSharedUrlPlayedAt = Math.max(Number(x.lastSharedUrlPlayedAt) || 0, finalPlayedAt);
          }
        });
      };
      syncArr(curSt.allTracksCache);
      syncArr(curSt.tracks);
    } catch (_) {}
  }

  function checkWebAudioLoopAndUrlCache(curSt) {
    if (!isAlive() || !curSt || !curSt.isPlaying || !activeDeck || activeDeck.mode !== 'webaudio') return;
    activeDeck.syncHardwareLoopMode();
    if (activeDeck.waLoopingHardware && activeDeck.waBuffer && sharedAudioCtx && curSt.currentTrack) {
      const dur = activeDeck.waBuffer.duration || 0;
      const lStart = Math.max(0, Math.min(Math.max(0, dur - 0.1), activeDeck.waLoopBaseSec || 0));
      const span = Math.max(0.2, dur - lStart);
      const elapsed = Math.max(0, sharedAudioCtx.currentTime - activeDeck.waStartCtxTime);
      const totalRel = activeDeck.waOffsetSec - lStart + elapsed;
      const loopsDone = totalRel >= span ? Math.floor(totalRel / span) : 0;
      if (loopsDone > (activeDeck.waCompletedLoops || 0)) {
        activeDeck.waCompletedLoops = loopsDone;
        recordTrackPlayCount(curSt.currentTrack);
      }
    }
    if (curSt.currentTrack && isUrlOriginTrack(curSt.currentTrack)) {
      ensureActiveUrlTrackCacheRecorded(curSt.currentTrack);
    }
  }

  function syncWebAudioProgressInterval() {
    const st = store.getState();
    // 仅在主页弹窗处于打开可见态且页面未退至后台时运行进度定时器；关闭弹窗聊天时零高频轮询省电降温！
    const needTimer = Boolean(
      isAlive() &&
      wantPlaying &&
      st.isPlaying &&
      st.modalOpen &&
      !isDocHidden() &&
      activeDeck &&
      activeDeck.mode === 'webaudio'
    );
    if (needTimer && !webAudioProgressTimer) {
      webAudioProgressTimer = setInterval(() => {
        const curSt = store.getState();
        if (!isAlive() || !curSt.isPlaying || !curSt.modalOpen || isDocHidden() || !activeDeck || activeDeck.mode !== 'webaudio') {
          syncWebAudioProgressInterval();
          return;
        }
        checkWebAudioLoopAndUrlCache(curSt);
        emitProgressTick();
      }, 300);
    } else if (!needTimer && webAudioProgressTimer) {
      clearInterval(webAudioProgressTimer);
      webAudioProgressTimer = null;
    }
  }

  function hardSilenceAllDecks() {
    wantPlaying = false;
    syncBackgroundKeepAliveNode(false);
    clearDeckFade(activeDeck);
    clearDeckFade(standbyDeck);
    activeDeck.releaseBuffer();
    standbyDeck.releaseBuffer();
    store.setState({ isPlaying: false }, 'audio:hard_silence');
    syncWebAudioProgressInterval();
    suppressBrowserMediaSession();
  }

  function isPauseOrStopControlEvent(ev) {
    if (!ev) return false;
    const st = store.getState();
    const audioActiveNow = Boolean(
      wantPlaying ||
        st.isPlaying ||
        silentAutoplayPending ||
        backgroundResumePending ||
        playLoadInFlight ||
        (activeDeck && (!activeDeck.isPaused() || activeDeck.waSource || activeDeck.waPendingAutoStart)) ||
        (standbyDeck && !standbyDeck.isPaused())
    );
    if (!audioActiveNow) return false;
    const path =
      typeof ev.composedPath === 'function'
        ? ev.composedPath()
        : ev.target
        ? [ev.target]
        : [];
    for (let i = 0; i < path.length; i++) {
      const node = path[i];
      if (!node || typeof node.getAttribute !== 'function') continue;
      const act = node.getAttribute('data-act');
      if (
        act === 'toggle-play' ||
        act === 'confirm-act' ||
        act === 'ask-confirm' ||
        act === 'clear-all-caches'
      ) {
        return true;
      }
      if (node.getAttribute('data-candy-ext-act') === 'play') return true;
      const id = node.id || node.getAttribute('id');
      if (id === 'st_apple_candy_qr_play' || id === 'st_apple_candy_enabled_cb') return true;
    }
    return false;
  }

  // 解锁与 TTS 闪避实例
  const unlockManager = createAutoplayUnlockManager({
    getOrCreateSharedAudioContext,
    onAudioContextStateChanged: (ctxState) => handleSharedAudioContextStateChanged(ctxState),
    isPausedByBackground: () => pausedByBackground,
    shouldSkipUnlockOnEvent: isPauseOrStopControlEvent,
    onAnyUserGesture: () => {
      if (!isAlive() || pausedByBackground || userManuallyPaused) return;
      activeDeck.unlockChannels();
      standbyDeck.unlockChannels();
      const st = store.getState();
      if (wantPlaying && activeDeck && typeof activeDeck.isContextSuspended === 'function' && activeDeck.isContextSuspended()) {
        tryResumeSharedAudioContext();
      }
      if (
        (silentAutoplayPending || backgroundResumePending || (wantPlaying && (!st.isPlaying || activeDeck.isContextSuspended()))) &&
        st.currentTrack &&
        !playLoadInFlight
      ) {
        if (isDeckAlignedWithTrack(activeDeck, st.currentTrack) && (activeDeck.isPaused() || activeDeck.isContextSuspended())) {
          activeDeck.setLevel(targetBgmVolume());
          activeDeck.playDeck().then(() => {
            if (!isAlive()) {
              hardSilenceAllDecks();
              return;
            }
            if (userManuallyPaused || !wantPlaying) {
              activeDeck.pauseDeck();
              return;
            }
            if (activeDeck.mode === 'webaudio' && sharedAudioCtx && sharedAudioCtx.state !== 'running') return;
            silentAutoplayPending = false;
            unlockManager.disarmAutoplayUnlock();
            activeDeck.unlocked = true;
            store.setState({ isPlaying: true }, 'audio:gesture_unlocked_play');
            syncWebAudioProgressInterval();
            suppressBrowserMediaSession();
          }).catch(() => {});
        }
      }
    },
    onUnlockGestureTriggered: (removeArmedListeners) => {
      if (!isAlive() || userManuallyPaused) {
        removeArmedListeners();
        return;
      }
      const ctx = tryResumeSharedAudioContext();
      activeDeck.unlockChannels();
      standbyDeck.unlockChannels();

      const st = store.getState();
      if (!wantPlaying || !st.currentTrack) {
        if (!silentAutoplayPending && !wantPlaying && startupCharAutoplaySettled) {
          removeArmedListeners();
        }
        return;
      }
      if (st.isPlaying && !activeDeck.isPaused() && (!ctx || ctx.state === 'running' || activeDeck.mode === 'html5')) {
        silentAutoplayPending = false;
        removeArmedListeners();
        return;
      }
      if (isDeckAlignedWithTrack(activeDeck, st.currentTrack)) {
        activeDeck.setLevel(targetBgmVolume());
        activeDeck.playDeck().then(() => {
          if (!isAlive()) {
            hardSilenceAllDecks();
            return;
          }
          if (userManuallyPaused || !wantPlaying) {
            activeDeck.pauseDeck();
            return;
          }
          if (activeDeck.mode === 'webaudio' && sharedAudioCtx && sharedAudioCtx.state !== 'running') return;
          silentAutoplayPending = false;
          removeArmedListeners();
          activeDeck.unlocked = true;
          store.setState({ isPlaying: true }, 'audio:unlocked_play');
          syncWebAudioProgressInterval();
          suppressBrowserMediaSession();
        }).catch(() => {});
      } else if (silentAutoplayPending && !playLoadInFlight) {
        playTrack(st.currentTrack, '', {
          forceReplay: true,
          inPlace: true,
          skipPlayCount: true,
          skipFloorRecord: true
        });
      }
    }
  });

  const ttsDucking = createTtsDuckingMonitor({
    store,
    applyVolumeToDecks: () => {
      activeDeck.applyEffectiveVolume();
      standbyDeck.applyEffectiveVolume();
    },
    onSpeakingChanged: () => {
      eventBus.emit('audio:tts_state', { isTtsSpeaking: store.getState().isTtsSpeaking });
    }
  });

  function handleSharedAudioContextStateChanged(ctxState) {
    if (!isAlive()) return;
    if (typeof unlockManager.syncAudioContextRunningState === 'function') {
      const needHtml5HotUpgrade = Boolean(activeDeck && activeDeck.mode === 'html5' && activeDeck.pendingWaUpgradeBuffer);
      unlockManager.syncAudioContextRunningState(ctxState, needHtml5HotUpgrade);
    }
    if (ctxState === 'suspended' || ctxState === 'interrupted') {
      if (wantPlaying && !userManuallyPaused && !pausedByBackground) {
        backgroundResumePending = true;
        // 关键防杀后台保护：处于后台隐藏态（isDocHidden）时只记轻量布尔标记，绝不在后台挂载 DOM MutationObserver 或扫描 iframe，彻底保持后台 0 CPU 静默休眠！
        if (!isDocHidden()) {
          unlockManager.armAutoplayUnlock();
        }
      }
      return;
    }
    if (ctxState !== 'running') return;
    if (pausedByBackground || userManuallyPaused) return;
    if (backgroundResumePending && wantPlaying && activeDeck && activeDeck.mode === 'webaudio' && activeDeck.waSource) {
      backgroundResumePending = false;
      silentAutoplayPending = false;
      activeDeck.waPlaying = true;
      activeDeck.applyEffectiveVolume();
      unlockManager.disarmAutoplayUnlock();
      if (!store.getState().isPlaying) {
        store.setState({ isPlaying: true }, 'audio:os_suspend_resumed');
      }
      syncWebAudioProgressInterval();
      suppressBrowserMediaSession();
    }

    if (standbyDeck && standbyDeck !== activeDeck && (!standbyDeck.fadeTimer || standbyDeck.waPendingAutoStart || standbyDeck.isPaused())) {
      clearDeckFade(standbyDeck);
      standbyDeck.releaseBuffer();
    }

    const st = store.getState();
    // HTML5 零点击自播在用户首次交互后无缝原地热升级至纯 Web Audio API（含 Bug 1 pendingWaTrackId 严格匹配校验！）
    if (
      wantPlaying &&
      st.isPlaying &&
      st.currentTrack &&
      !isTrackStillDeletedInSession(st.currentTrack.id) &&
      activeDeck &&
      activeDeck.mode === 'html5' &&
      activeDeck.pendingWaUpgradeBuffer &&
      activeDeck.pendingWaTrackId === st.currentTrack.id &&
      !activeDeck.isPaused()
    ) {
      const upTrack = st.currentTrack;
      const upBuf = activeDeck.pendingWaUpgradeBuffer;
      const upLbl = activeDeck.pendingWaSrcLabel || upTrack.id;
      const livePos = activeDeck.getCurrentTime();
      const curGain = activeDeck.baseFadeLevel || targetBgmVolume();
      let upSeq = 0;
      activeDeck.loadWebAudioBuffer(
        upBuf,
        upLbl,
        getTrackStartSec(upTrack),
        () => {
          if (activeDeck.loadSeq !== upSeq) return;
          handleTrackEnded();
        },
        () => {
          if (activeDeck.loadSeq !== upSeq) return;
          emitProgressTick();
        },
        () => {
          if (activeDeck.loadSeq !== upSeq) return;
          recoverFromTrackPlayFailure(upTrack, {
            prevTrack: null,
            incoming: activeDeck,
            outgoing: standbyDeck,
            inPlace: true,
            playedOk: true
          });
        }
      );
      upSeq = activeDeck.loadSeq;
      activeDeck.trackId = upTrack.id;
      activeDeck.trackGain = getTrackGainRatio(upTrack);
      activeDeck.setLevel(curGain);
      activeDeck.startWebAudioFromOffset(livePos).then(() => {
        if (!isAlive()) {
          hardSilenceAllDecks();
          return;
        }
        if (userManuallyPaused || !wantPlaying) {
          activeDeck.pauseDeck();
          return;
        }
        activeDeck.unlocked = true;
        if (!store.getState().isPlaying) {
          store.setState({ isPlaying: true }, 'audio:hot_upgrade_webaudio');
        }
        if (typeof unlockManager.syncAudioContextRunningState === 'function' && sharedAudioCtx) {
          unlockManager.syncAudioContextRunningState(sharedAudioCtx.state, false);
        }
        syncWebAudioProgressInterval();
        suppressBrowserMediaSession();
      }).catch(() => {});
      return;
    }

    if ((silentAutoplayPending || (wantPlaying && !st.isPlaying)) && wantPlaying && st.currentTrack && !isTrackStillDeletedInSession(st.currentTrack.id)) {
      silentAutoplayPending = false;
      if (activeDeck.mode === 'webaudio' && activeDeck.waSource && activeDeck.waPendingAutoStart && sharedAudioCtx && activeDeck.trackId === st.currentTrack.id) {
        activeDeck.waPendingAutoStart = false;
        activeDeck.waStartCtxTime = sharedAudioCtx.currentTime;
        activeDeck.waPlaying = true;
        activeDeck.unlocked = true;
        activeDeck.setLevel(targetBgmVolume());
        unlockManager.disarmAutoplayUnlock();
        store.setState({ isPlaying: true }, 'audio:wa_autostart_resumed');
        syncWebAudioProgressInterval();
        suppressBrowserMediaSession();
        return;
      }
      if (isDeckAlignedWithTrack(activeDeck, st.currentTrack)) {
        activeDeck.setLevel(targetBgmVolume());
        activeDeck.playDeck().then(() => {
          if (!isAlive()) {
            hardSilenceAllDecks();
            return;
          }
          activeDeck.unlocked = true;
          unlockManager.disarmAutoplayUnlock();
          if (sharedAudioCtx && sharedAudioCtx.state === 'running' && typeof unlockManager.syncAudioContextRunningState === 'function') {
            unlockManager.syncAudioContextRunningState('running', false);
          }
          store.setState({ isPlaying: true }, 'audio:deck_resumed');
          syncWebAudioProgressInterval();
          suppressBrowserMediaSession();
        }).catch(() => {
          silentAutoplayPending = true;
          unlockManager.armAutoplayUnlock();
        });
      } else {
        playTrack(st.currentTrack, '', {
          forceReplay: true,
          inPlace: true,
          skipPlayCount: true,
          skipFloorRecord: true
        });
      }
    }
  }

  function resolvePlayableSourceSync(track) {
    if (!track) return null;
    const packDiskPath = getPackTavernDiskPath(track);
    if (packDiskPath) {
      return { src: packDiskPath, blob: null, blobUrl: null, fromLocalDisk: true, cacheKey: `disk:${packDiskPath}` };
    }
    const rawU = track.url || track.originalUrl;
    if (rawU) {
      const u = normalizeAudioUrl(rawU);
      if (!u || !isValidAudioUrl(u, true)) return null;
      if (track.fromEmbeddedCard && !isSafeSameOriginAudioPath(u)) {
        if (!isTrustedPublicCardAudioUrl(u)) return null;
      }
      const isLocalSameOrigin = isSafeSameOriginAudioPath(u);
      return {
        src: u,
        blob: null,
        blobUrl: null,
        fromLocalDisk: isLocalSameOrigin,
        cacheKey: `${isLocalSameOrigin ? 'disk:' : 'url:'}${u}`
      };
    }
    return null;
  }

  async function resolvePlayableSource(track, allowPermissionPrompt = false) {
    const syncRes = resolvePlayableSourceSync(track);
    if (syncRes) return syncRes;
    if (!track) return null;

    const isDirectLocal = isTrueLocalOriginalLinkTrack(track);
    const refKey = isDirectLocal ? getLocalRefKeyForTrack(track) : '';
    const wasMarkedMissing = isDirectLocal ? diskStore.isLocalTrackMarkedMissing(track) : false;
    const blob = await diskStore.readStoredLocalBlobOrHandle(track.id, Boolean(allowPermissionPrompt), track);
    if (!blob) {
      // 【跨浏览器即时补拉】若原浏览器刚完成旧版本地音频补传落盘，在此实时向酒馆服务端拉取最新 serverPath 后无缝播放
      if (!isUrlOriginTrack(track) && typeof onTryPullRemoteLibrary === 'function') {
        try {
          await onTryPullRemoteLibrary();
          const stNow = store.getState();
          const refreshed =
            (stNow.allTracksCache || []).find((x) => x && x.id === track.id) ||
            (stNow.tracks || []).find((x) => x && x.id === track.id);
          if (refreshed && getPackTavernDiskPath(refreshed)) {
            Object.assign(track, refreshed);
            if (isDirectLocal) {
              diskStore.setLocalTrackMissing(refKey, false);
              failedTrackIdsInChain.delete(track.id);
              consecutiveLoadFailures = 0;
              if (haltedOnMissingLocalRefKey === refKey) haltedOnMissingLocalRefKey = '';
              eventBus.emit('library:local_availability_changed');
            }
            const pulledSyncRes = resolvePlayableSourceSync(refreshed);
            if (pulledSyncRes) return pulledSyncRes;
          }
        } catch (_) {}
      }
      if (isDirectLocal) {
        diskStore.setLocalTrackMissing(refKey, true);
        evictWebAudioCacheForTrackOrUrls(track.id, []);
        eventBus.emit('library:local_availability_changed');
      }
      return null;
    }
    if (isDirectLocal && wasMarkedMissing) {
      diskStore.setLocalTrackMissing(refKey, false);
      failedTrackIdsInChain.delete(track.id);
      consecutiveLoadFailures = 0;
      if (haltedOnMissingLocalRefKey === refKey) haltedOnMissingLocalRefKey = '';
      eventBus.emit('library:local_availability_changed');
    }
    // 【原浏览器自愈补传】播放时发现当前浏览器持有旧版未落盘 Blob，后台立即补传至酒馆 user/files/ 供其他浏览器互通
    if (typeof onRescueLocalBlobToDisk === 'function') {
      Promise.resolve(onRescueLocalBlobToDisk(track, blob)).catch(() => {});
    }
    const bSize = Number(blob.size) || Number(track.size) || 0;
    const lm = Number(blob.lastModified) || 0;
    const sharedBKey = getSharedBlobKeyForTrack(track);
    return {
      src: '',
      blob,
      blobUrl: null,
      fromLocalDisk: true,
      isLocalOriginalFile: isDirectLocal,
      cacheKey: isDirectLocal ? '' : `pack:${sharedBKey}:${bSize}:${lm}`
    };
  }

  async function tryDecodeWebAudioForResolved(track, resolved, reportLoadProgress = null) {
    const ctx = getOrCreateSharedAudioContext();
    if (!ctx || typeof ctx.decodeAudioData !== 'function') {
      return { ok: false, corsBlocked: true };
    }
    const cKey = resolved && !resolved.isLocalOriginalFile ? resolved.cacheKey : '';
    if (cKey && webAudioBufferLru.has(cKey)) {
      const hit = webAudioBufferLru.get(cKey);
      webAudioBufferLru.delete(cKey);
      webAudioBufferLru.set(cKey, hit);
      return { ok: true, audioBuffer: hit.buffer, byteLength: hit.byteLength, rawBlob: hit.rawBlob || null };
    }

    try {
      let arrayBuf = null;
      let byteLen = 0;

      if (resolved.blob) {
        arrayBuf = await readBlobAsArrayBuffer(resolved.blob);
        byteLen = arrayBuf ? arrayBuf.byteLength : 0;
        if (!byteLen) return { ok: false, mediaInvalid: true };
      } else if (resolved.fromLocalDisk && resolved.src) {
        if (!fetchFn) return { ok: false, mediaInvalid: true };
        const diskFetch = await fetchSameOriginAudioArrayBufferBounded(
          fetchFn,
          resolved.src,
          MAX_LOCAL_DIRECT_UPLOAD_BYTES,
          SAME_ORIGIN_AUDIO_FETCH_TIMEOUT_MS
        );
        if (!diskFetch.ok) {
          if (diskFetch.oversized) {
            // 单文件超过 120MB 同源读取硬上限：严禁整曲拉入内存做 WebAudio 解码以防移动端 OOM，降级交由原生 HTML5 <audio> 流式播放
            return {
              ok: false,
              webAudioDecodeFailed: true,
              oversizedStreamOnly: true,
              byteLength: Number(diskFetch.byteLength) || 0
            };
          }
          if (
            !diskFetch.timedOut &&
            (diskFetch.reason === 'http_error' || diskFetch.reason === 'bad_mime' || diskFetch.reason === 'empty') &&
            track &&
            isTrueLocalOriginalLinkTrack(track)
          ) {
            diskStore.setLocalTrackMissing(getLocalRefKeyForTrack(track), true);
            eventBus.emit('library:local_availability_changed');
          }
          return { ok: false, mediaInvalid: true, timedOut: Boolean(diskFetch.timedOut) };
        }
        arrayBuf = diskFetch.arrayBuffer;
        byteLen = diskFetch.byteLength || (arrayBuf ? arrayBuf.byteLength : 0);
        if (track && track.id && byteLen > 0 && !(Number(track.size) > 0)) {
          track.size = byteLen;
          trackRepo
            .updateTrackMeta(track.id, (rec) => { rec.size = byteLen; }, { browserCacheOnly: isUrlOriginTrack(track) })
            .catch(() => {});
        }
      } else if (resolved.src) {
        if (!isValidAudioUrl(resolved.src, false)) return { ok: false, mediaInvalid: true };
        if (track && track.fromEmbeddedCard && !isTrustedPublicCardAudioUrl(resolved.src)) {
          return { ok: false, mediaInvalid: true };
        }
        try {
          const fetchedBlob = await audioFetcher.fetchExternalAudioBlobWithFallback(
            resolved.src,
            track ? track.id : '',
            MAX_IMPORT_AUDIO_BYTES,
            Boolean(track && track.fromEmbeddedCard),
            reportLoadProgress ? (pct) => reportLoadProgress(pct, true) : null
          );
          if (!fetchedBlob) return { ok: false, mediaInvalid: true };
          arrayBuf = await readBlobAsArrayBuffer(fetchedBlob);
          byteLen = arrayBuf ? arrayBuf.byteLength : 0;
          if (byteLen < 128) return { ok: false, mediaInvalid: true };
          if (track && isUrlOriginTrack(track) && urlCacheManager) {
            urlCacheManager.markTrackBrowserCachedBytes(track, byteLen, 100).catch(() => {});
          }
        } catch (fetchErr) {
          if (fetchErr && fetchErr.message === 'too_large') {
            return { ok: false, webAudioDecodeFailed: true, oversizedStreamOnly: true };
          }
          const fetchReason =
            (fetchErr && (fetchErr.userReason || fetchErr.message)) || '外链无法访问或已失效';
          if (
            fetchErr &&
            !isFatalSecurityFetchError(fetchErr) &&
            !fetchErr.hardNonPlayable &&
            fetchErr.corsBlocked
          ) {
            return {
              ok: false,
              corsBlocked: true,
              failReason: fetchReason,
              sawNonAudioPayload: Boolean(fetchErr.sawNonAudioPayload),
              sawHttpAuthOrForbidden: Boolean(fetchErr.sawHttpAuthOrForbidden),
              sawNetworkTimeout: Boolean(fetchErr.sawNetworkTimeout)
            };
          }
          return {
            ok: false,
            mediaInvalid: true,
            failReason: fetchReason,
            sawNonAudioPayload: Boolean(fetchErr && fetchErr.sawNonAudioPayload),
            sawHttpAuthOrForbidden: Boolean(fetchErr && fetchErr.sawHttpAuthOrForbidden),
            sawNetworkTimeout: Boolean(fetchErr && fetchErr.sawNetworkTimeout)
          };
        }
      } else {
        return { ok: false, mediaInvalid: true };
      }

      // 移动端内存紧张保护：触屏手机端遇到压缩体积 > 18MB 的超长单曲时优先退回原生 <audio> 流式播放，避免一次性软解码上百 MB 浮点 PCM 引发发热与闪退
      if (isCoarseTouchMobileEnv() && byteLen > MOBILE_STREAM_FALLBACK_COMPRESSED_BYTES) {
        const trueMime = sniffTrueAudioMimeFromBuffer(arrayBuf, (track && track.mime) || 'audio/mpeg');
        const fallbackTypedBlob =
          typeof Blob === 'function' ? new Blob([arrayBuf], { type: trueMime }) : (resolved.blob || null);
        return {
          ok: false,
          webAudioDecodeFailed: true,
          oversizedStreamOnly: true,
          fallbackTypedBlob,
          trueMime,
          byteLength: byteLen
        };
      }

      const runCtxDecodeOnce = (bufToDecode) =>
        withDecodeMutex(() =>
        new Promise((resolve, reject) => {
          let settled = false;
          const onOk = (buf) => {
            if (!settled) {
              settled = true;
              resolve(buf);
            }
          };
          const onErr = (e) => {
            if (!settled) {
              settled = true;
              reject(e || new Error('decode_failed'));
            }
          };
          try {
            const p = ctx.decodeAudioData(bufToDecode.slice(0), onOk, onErr);
            if (p && typeof p.then === 'function') p.then(onOk).catch(onErr);
          } catch (err) {
            onErr(err);
          }
        }));

      let decoded = null;
      let strippedBuf = null;
      if (reportLoadProgress) {
        try { reportLoadProgress(93, false); } catch (_) {}
      }
      try {
        decoded = await runCtxDecodeOnce(arrayBuf);
      } catch (firstDecodeErr) {
        // 【第二阶自愈解码】若 Edge WebAudio 因非标 ID3v2 封面/标签头报 EncodingError，剥离头部至纯净音频帧再重试一次 WebAudio
        strippedBuf = extractId3StrippedAudioBuffer(arrayBuf);
        if (strippedBuf) {
          try {
            decoded = await runCtxDecodeOnce(strippedBuf);
          } catch (_) {
            decoded = null;
          }
        }
        if (!decoded) {
          // 【第三阶原生回退载荷】嗅探真实二进制容器 MIME（如 .mp3 后缀实为 M4A/AAC/FLAC/OGG 等），交由浏览器原生 HTML5 <audio> 硬件解码器播放
          if (arrayBuf && byteLen >= 128) {
            const trueMime = sniffTrueAudioMimeFromBuffer(arrayBuf, (track && track.mime) || 'audio/mpeg');
            const fallbackTypedBlob =
              typeof Blob === 'function' ? new Blob([arrayBuf], { type: trueMime }) : (resolved.blob || null);
            const strippedTypedBlob =
              strippedBuf && typeof Blob === 'function' ? new Blob([strippedBuf], { type: trueMime }) : null;
            return {
              ok: false,
              webAudioDecodeFailed: true,
              fallbackTypedBlob,
              strippedTypedBlob,
              trueMime,
              byteLength: byteLen
            };
          }
          throw firstDecodeErr;
        }
      }

      if (!decoded || !(decoded.duration > 0)) {
        if (arrayBuf && byteLen >= 128) {
          const trueMime = sniffTrueAudioMimeFromBuffer(arrayBuf, (track && track.mime) || 'audio/mpeg');
          const fallbackTypedBlob =
            typeof Blob === 'function' ? new Blob([arrayBuf], { type: trueMime }) : (resolved.blob || null);
          return {
            ok: false,
            webAudioDecodeFailed: true,
            fallbackTypedBlob,
            trueMime,
            byteLength: byteLen
          };
        }
        return { ok: false, mediaInvalid: true };
      }
      if (reportLoadProgress) {
        try { reportLoadProgress(98, false); } catch (_) {}
      }
      const rawBlob =
        !resolved.fromLocalDisk && isUrlOriginTrack(track) && arrayBuf && typeof Blob === 'function'
          ? new Blob([arrayBuf], { type: (track && track.mime) || 'audio/mpeg' })
          : null;
      const pcmBytes = estimateAudioBufferPcmBytes(decoded, byteLen);
      let cachedInLru = false;
      if (cKey) {
        cachedInLru = putWebAudioBufferCache(cKey, decoded, byteLen);
      }
      return {
        ok: true,
        audioBuffer: decoded,
        byteLength: byteLen,
        pcmBytes,
        cachedInLru,
        oversizedNoCache: pcmBytes > getEffectiveMaxCachePcmBytes(),
        rawBlob
      };
    } catch (_) {
      if (resolved.blob || resolved.fromLocalDisk) {
        return { ok: false, mediaInvalid: true };
      }
      return { ok: false, corsBlocked: true };
    }
  }

  function pickNextTrackFromPool(fullPool, manual = false, stepBack = false) {
    if (!fullPool || fullPool.length === 0) return null;
    const st = store.getState();
    let pool = fullPool;
    if (st.settings.loopMode === 'folder' && st.currentTrack) {
      const sameFolder = fullPool.filter((t) => (t.mood || 'default') === (st.currentTrack.mood || 'default'));
      if (sameFolder.length > 0) pool = sameFolder;
    }

    if (pool.length === 1 || (!manual && st.settings.loopMode === 'single')) {
      return !manual && st.settings.loopMode === 'single' && st.currentTrack ? st.currentTrack : pool[0];
    }

    if (stepBack) {
      if (st.settings.loopMode === 'shuffle') {
        while (playHistoryStack.length > 0) {
          const prevId = playHistoryStack.pop();
          if (!st.currentTrack || prevId !== st.currentTrack.id) {
            const foundPrev = pool.find((t) => t.id === prevId);
            if (foundPrev) return foundPrev;
          }
        }
      }
      const curIdx = st.currentTrack ? pool.findIndex((t) => t.id === st.currentTrack.id) : -1;
      const prevIdx = curIdx <= 0 ? pool.length - 1 : curIdx - 1;
      return pool[prevIdx];
    }

    if (st.settings.loopMode === 'shuffle') {
      const candidates = st.currentTrack ? pool.filter((t) => t.id !== st.currentTrack.id) : pool;
      const pickPool = candidates.length > 0 ? candidates : pool;
      return pickPool[Math.floor(Math.random() * pickPool.length)];
    }

    const idx = st.currentTrack ? pool.findIndex((t) => t.id === st.currentTrack.id) : -1;
    return pool[(idx + 1) % pool.length];
  }

  function pickFallbackCandidateOnFailure(failedTrack, rawPool, preferPrev, prevTrackCandidate) {
    const st = store.getState();
    const fullPool = (Array.isArray(rawPool) && rawPool.length > 0 ? rawPool : (st.tracks || [])).filter(
      (t) => t && (!t.id || !isTrackStillDeletedInSession(t.id))
    );
    const resolveAlivePrev = (cand) => {
      if (!cand || !cand.id || isTrackStillDeletedInSession(cand.id)) return null;
      return (
        fullPool.find((t) => t && t.id === cand.id) ||
        (st.allTracksCache || []).find((t) => t && t.id === cand.id && !isTrackStillDeletedInSession(t.id)) ||
        null
      );
    };
    const alivePrev = resolveAlivePrev(prevTrackCandidate);
    if (!fullPool || fullPool.length === 0) {
      if (
        preferPrev &&
        alivePrev &&
        alivePrev.id !== (failedTrack && failedTrack.id) &&
        !failedTrackIdsInChain.has(alivePrev.id)
      ) {
        return alivePrev;
      }
      return null;
    }

    let scopedPool = fullPool;
    if (st.settings.loopMode === 'folder' && failedTrack) {
      const sameFolder = fullPool.filter(
        (t) => t && (t.mood || 'default') === (failedTrack.mood || 'default') && !failedTrackIdsInChain.has(t.id)
      );
      if (sameFolder.length > 0) {
        scopedPool = fullPool.filter((t) => t && (t.mood || 'default') === (failedTrack.mood || 'default'));
      }
    }

    const validInScoped = scopedPool.filter(
      (t) => t && (!failedTrack || t.id !== failedTrack.id) && !failedTrackIdsInChain.has(t.id) && !isTrackStillDeletedInSession(t.id)
    );
    if (validInScoped.length === 0) {
      if (
        preferPrev &&
        alivePrev &&
        (!failedTrack || alivePrev.id !== failedTrack.id) &&
        !failedTrackIdsInChain.has(alivePrev.id)
      ) {
        return alivePrev;
      }
      return null;
    }

    if (preferPrev) {
      if (
        alivePrev &&
        (!failedTrack || alivePrev.id !== failedTrack.id) &&
        !failedTrackIdsInChain.has(alivePrev.id)
      ) {
        return alivePrev;
      }
      for (let h = playHistoryStack.length - 1; h >= 0; h--) {
        const hid = playHistoryStack[h];
        if ((!failedTrack || hid !== failedTrack.id) && !failedTrackIdsInChain.has(hid)) {
          const hFound =
            fullPool.find((t) => t && t.id === hid) ||
            (st.allTracksCache || []).find((t) => t && t.id === hid);
          if (hFound) return hFound;
        }
      }
      const curIdx = failedTrack ? scopedPool.findIndex((t) => t && t.id === failedTrack.id) : -1;
      const n = scopedPool.length;
      const startIdx = curIdx >= 0 ? curIdx : 0;
      for (let step = 1; step <= n; step++) {
        const cand = scopedPool[(startIdx - step + n * 2) % n];
        if (cand && (!failedTrack || cand.id !== failedTrack.id) && !failedTrackIdsInChain.has(cand.id)) {
          return cand;
        }
      }
      return validInScoped[validInScoped.length - 1];
    }

    if (st.settings.loopMode === 'shuffle') {
      return validInScoped[Math.floor(Math.random() * validInScoped.length)];
    }
    const fIdx = failedTrack ? scopedPool.findIndex((t) => t && t.id === failedTrack.id) : -1;
    const total = scopedPool.length;
    const baseIdx = fIdx >= 0 ? fIdx : -1;
    for (let step = 1; step <= total; step++) {
      const cand = scopedPool[(baseIdx + step) % total];
      if (cand && (!failedTrack || cand.id !== failedTrack.id) && !failedTrackIdsInChain.has(cand.id)) {
        return cand;
      }
    }
    return validInScoped[0];
  }

  async function recoverFromTrackPlayFailure(failedTrack, failCtx = {}) {
    if (!isAlive()) {
      hardSilenceAllDecks();
      return;
    }
    suppressBrowserMediaSession();
    if (failedTrack && failedTrack.id) {
      failedTrackIdsInChain.add(failedTrack.id);
    }
    consecutiveLoadFailures++;

    const st = store.getState();
    const preferPrev = Boolean(st.settings && st.settings.playFailBehavior === 'prev');
    const prevTrackSnap = failCtx.prevTrack || chainOriginPrevTrack || null;
    const incoming = failCtx.incoming || null;
    const outgoing = failCtx.outgoing || null;
    const inPlace = Boolean(failCtx.inPlace);
    const playedOk = Boolean(failCtx.playedOk);

    const curCharKeyNow = st.currentChar && st.currentChar.key ? st.currentChar.key : '__GLOBAL__';
    const prevBelongsToCurrentScope = Boolean(
      prevTrackSnap &&
        (prevTrackSnap.charKey === curCharKeyNow ||
          (prevTrackSnap.charKey === '__GLOBAL__' &&
            (curCharKeyNow === '__GLOBAL__' || st.settings.fallbackToGlobal || st.settings.includeGlobalFoldersInChar)))
    );
    const outgoingStillPlayingPrev = Boolean(
      !inPlace &&
        !playedOk &&
        prevBelongsToCurrentScope &&
        prevTrackSnap &&
        (!failedTrack || prevTrackSnap.id !== failedTrack.id) &&
        !failedTrackIdsInChain.has(prevTrackSnap.id) &&
        outgoing &&
        outgoing.hasLoadedSource() &&
        !outgoing.isPaused() &&
        (!incoming || activeDeck === incoming || activeDeck === outgoing)
    );

    if (prevTrackSnap && playHistoryStack.length > 0 && playHistoryStack[playHistoryStack.length - 1] === prevTrackSnap.id) {
      playHistoryStack.pop();
    }

    if (preferPrev && outgoingStillPlayingPrev) {
      activeDeck = outgoing;
      if (incoming && incoming !== outgoing) {
        standbyDeck = incoming;
        incoming.releaseBuffer();
      }
      clearDeckFade(outgoing);
      outgoing.setLevel(targetBgmVolume());
      store.setState({ currentTrack: prevTrackSnap, isPlaying: true }, 'audio:fail_keep_prev');
      if (failCtx.floorIntent && typeof onCommitFloorIntent === 'function') {
        Promise.resolve(onCommitFloorIntent(failCtx.floorIntent, prevTrackSnap.id)).catch(() => {});
      }
      suppressBrowserMediaSession();
      if (notify) {
        const rNote = failCtx.failReason ? `（${failCtx.failReason}）` : '';
        notify(`播放失败「${failedTrack ? failedTrack.title : '未知曲目'}」${rNote}，已自动回播上一首：${prevTrackSnap.title}`, 'warning');
      }
      return;
    }

    if (!inPlace && incoming && outgoing && activeDeck === incoming) {
      if (outgoingStillPlayingPrev) {
        activeDeck = outgoing;
        standbyDeck = incoming;
        incoming.releaseBuffer();
      } else {
        incoming.releaseBuffer();
        outgoing.pauseDeck();
        outgoing.revokeUrl();
      }
    } else if (incoming) {
      incoming.releaseBuffer();
    } else if (!inPlace && outgoing && outgoing.isPaused() && (!failedTrack || outgoing.trackId !== failedTrack.id)) {
      clearDeckFade(outgoing);
      outgoing.releaseBuffer();
    }

    // 单曲循环严格锁歌：即使单曲瞬时失败也绝不跳到其他歌
    if (st.settings && st.settings.loopMode === 'single' && st.currentTrack && failedTrack && failedTrack.id === st.currentTrack.id) {
      if (!diskStore.isLocalTrackMarkedMissing(failedTrack) && consecutiveLoadFailures <= 4) {
        store.setState({ isPlaying: false }, 'audio:single_retry_wait');
        if (failRetryTimer) clearTimeout(failRetryTimer);
        const retryToken = playSwitchToken;
        failRetryTimer = setTimeout(() => {
          failRetryTimer = null;
          if (!isAlive() || retryToken !== playSwitchToken || userManuallyPaused || !wantPlaying || pausedByBackground) return;
          if (failedTrack && failedTrack.id && isTrackStillDeletedInSession(failedTrack.id)) return;
          failedTrackIdsInChain.clear();
          playTrack(failedTrack, '', {
            forceReplay: true,
            inPlace: true,
            _forceFreshLoad: true,
            _isFailRecovery: true,
            skipFloorRecord: true
          });
        }, 2000);
        return;
      }
      wantPlaying = false;
      store.setState({ isPlaying: false }, 'audio:single_halted');
      if (isTrueLocalOriginalLinkTrack(failedTrack) && diskStore.isLocalTrackMarkedMissing(failedTrack)) {
        haltedOnMissingLocalRefKey = getLocalRefKeyForTrack(failedTrack);
      }
      if (notify) {
        notify(`单曲循环曲目无法播放，已保持当前曲目未跳歌：${failedTrack.title || '未知曲目'}`, 'warning');
      }
      return;
    }

    const pool = await getEffectivePoolAsync();
    if (!isAlive()) {
      hardSilenceAllDecks();
      return;
    }

    const target = pickFallbackCandidateOnFailure(failedTrack, pool, preferPrev, prevTrackSnap);
    if (target && consecutiveLoadFailures <= Math.max(12, pool.length + 2)) {
      if (
        !preferPrev &&
        outgoingStillPlayingPrev &&
        prevTrackSnap &&
        target.id === prevTrackSnap.id &&
        activeDeck === outgoing &&
        !outgoing.isPaused()
      ) {
        clearDeckFade(outgoing);
        outgoing.setLevel(targetBgmVolume());
        store.setState({ currentTrack: prevTrackSnap, isPlaying: true }, 'audio:fail_continue_prev');
        if (failCtx.floorIntent && typeof onCommitFloorIntent === 'function') {
          Promise.resolve(onCommitFloorIntent(failCtx.floorIntent, prevTrackSnap.id)).catch(() => {});
        }
        suppressBrowserMediaSession();
        if (notify) {
          const rNote = failCtx.failReason ? `（${failCtx.failReason}）` : '';
          notify(`播放失败「${failedTrack ? failedTrack.title : '未知曲目'}」${rNote}，已跳过失败歌曲并继续播放：${prevTrackSnap.title}`, 'warning');
        }
        return;
      }
      if (notify) {
        const rNote = failCtx.failReason ? `（${failCtx.failReason}）` : '';
        notify(
          preferPrev
            ? `播放失败「${failedTrack ? failedTrack.title : '未知曲目'}」${rNote}，已自动回播上一首：${target.title}`
            : `播放失败「${failedTrack ? failedTrack.title : '未知曲目'}」${rNote}，已跳过并播放下一首：${target.title}`,
          'warning'
        );
      }
      await playTrack(target, preferPrev ? '失败自动回播' : '跳过失败歌曲', {
        forceReplay: true,
        isStepBack: preferPrev,
        inPlace: isDocHidden(),
        _isFailRecovery: true,
        explicitFloorId: failCtx.floorIntent ? failCtx.floorIntent.floorId : undefined
      });
      return;
    }

    if (failedTrack && !diskStore.isLocalTrackMarkedMissing(failedTrack) && consecutiveLoadFailures <= 4) {
      store.setState({ isPlaying: false }, 'audio:transient_retry_wait');
      if (failRetryTimer) clearTimeout(failRetryTimer);
      const retryToken = playSwitchToken;
      failRetryTimer = setTimeout(() => {
        failRetryTimer = null;
        if (!isAlive() || retryToken !== playSwitchToken || userManuallyPaused || !wantPlaying || pausedByBackground) return;
        if (failedTrack && failedTrack.id && isTrackStillDeletedInSession(failedTrack.id)) return;
        failedTrackIdsInChain.clear();
        playTrack(failedTrack, '', {
          forceReplay: true,
          inPlace: true,
          _forceFreshLoad: true,
          _isFailRecovery: true,
          skipFloorRecord: true
        });
      }, 2400);
      return;
    }

    wantPlaying = false;
    store.setState({ isPlaying: false }, 'audio:all_candidates_failed');
    if (failedTrack && isTrueLocalOriginalLinkTrack(failedTrack) && diskStore.isLocalTrackMarkedMissing(failedTrack)) {
      haltedOnMissingLocalRefKey = getLocalRefKeyForTrack(failedTrack);
    }
    if (notify) {
      const rNote = failCtx.failReason ? `（原因：${failCtx.failReason}）` : '';
      notify(`音频播放失败${rNote}，且当前列表内无其他可用有效曲目：${failedTrack ? failedTrack.title : '未知曲目'}`, 'warning');
    }
  }

  function schedulePrewarmNextTrack() {
    if (prewarmNextTimer) clearTimeout(prewarmNextTimer);
    if (isCoarseTouchMobileEnv()) return;
    prewarmNextTimer = setTimeout(async () => {
      prewarmNextTimer = null;
      const st = store.getState();
      if (!isAlive() || !wantPlaying || !st.currentTrack || isDocHidden() || isCoarseTouchMobileEnv()) return;
      try {
        const activePcm =
          activeDeck && activeDeck.waBuffer
            ? estimateAudioBufferPcmBytes(activeDeck.waBuffer, activeDeck.waByteLength)
            : 0;
        // 活动曲目已超过 PCM 预算 75%（例如长音频/无损大曲目）时暂停后台预热解码，保护 Android 标签页峰值内存
        if (activePcm >= MAX_WEBAUDIO_CACHE_PCM_BYTES * 0.75) return;

        const pool = await getEffectivePoolAsync();
        if (!pool || pool.length <= 1) return;
        const nextCand = pickNextTrackFromPool(pool, false, false);
        if (!nextCand || nextCand.id === st.currentTrack.id) return;
        // 已知压缩体积 > 25MB 的超长单曲跳过后台预热，留待实际切歌时按需解码或流式回退
        if (Number(nextCand.size) > 25 * 1024 * 1024) return;

        const res = await resolvePlayableSource(nextCand, false);
        if (!res || (res.cacheKey && webAudioBufferLru.has(res.cacheKey))) return;
        const wa = await tryDecodeWebAudioForResolved(nextCand, res);
        if (wa && wa.ok && !res.fromLocalDisk && wa.byteLength > 0) {
          await urlCacheManager.markTrackBrowserCachedBytes(nextCand, wa.byteLength, 100);
        }
      } catch (_) {}
    }, 1200);
  }

  function handleTrackEnded() {
    if (!isAlive()) {
      hardSilenceAllDecks();
      return;
    }
    if (!wantPlaying || userManuallyPaused) return;
    const st = store.getState();
    if (st.currentTrack && isUrlOriginTrack(st.currentTrack)) {
      const endedNormU = normalizeAudioUrl(st.currentTrack.url || st.currentTrack.originalUrl || '');
      if (endedNormU && activeUrlLoadSessions.has(endedNormU)) {
        releaseUrlTrackLoadSession(st.currentTrack, '', false);
      } else {
        flushUrlLoadProgressToStore(endedNormU, st.currentTrack.id, null);
      }
    }
    if (st.currentTrack && activeDeck.mode === 'html5' && activeDeck.audio) {
      urlCacheManager.recordBrowserStreamCacheProgress(st.currentTrack, activeDeck.audio, true);
    }
    const syncPool = getEffectivePoolSync();
    let nextTrack =
      st.settings.loopMode === 'single' && st.currentTrack
        ? st.currentTrack
        : pickNextTrackFromPool(syncPool, false, false);
    if (!nextTrack && st.currentTrack) {
      nextTrack = st.currentTrack;
    }

    wantPlaying = true;
    watchdogLastCurTime = -1;
    watchdogFrozenTicks = 0;

    if (
      nextTrack &&
      st.currentTrack &&
      nextTrack.id === st.currentTrack.id &&
      (!isTrueLocalOriginalLinkTrack(nextTrack) || Boolean(getPackTavernDiskPath(nextTrack))) &&
      activeDeck.mode === 'webaudio' &&
      activeDeck.waBuffer
    ) {
      const sameRef = st.currentTrack;
      const targetStart = getTrackStartSec(sameRef);
      activeDeck.setLevel(targetBgmVolume());
      activeDeck.startWebAudioFromOffset(targetStart).then(() => {
        if (!isAlive()) return;
        store.setState({ isPlaying: true }, 'audio:same_track_wa_loop');
        recordTrackPlayCount(sameRef);
        suppressBrowserMediaSession();
        syncWebAudioProgressInterval();
      }).catch(() => {
        playTrack(sameRef, '', { forceReplay: true, inPlace: true, _forceFreshLoad: true, skipFloorRecord: true });
      });
      return;
    }

    if (
      nextTrack &&
      st.currentTrack &&
      nextTrack.id === st.currentTrack.id &&
      activeDeck.mode === 'html5' &&
      activeDeck.audio &&
      !activeDeck.audio.error
    ) {
      const sameTrackRef = st.currentTrack;
      const seqAtReplay = activeDeck.loadSeq;
      const targetStart = getTrackStartSec(sameTrackRef);
      try {
        activeDeck.audio.loop = false;
        try {
          if (activeDeck.audio.readyState === undefined || activeDeck.audio.readyState >= 1) {
            activeDeck.audio.currentTime = targetStart;
          }
        } catch (_) {}
        activeDeck.setLevel(targetBgmVolume());
        const p = activeDeck.audio.play();
        const onSameOk = () => {
          if (!isAlive() || activeDeck.loadSeq !== seqAtReplay) return;
          store.setState({ isPlaying: true }, 'audio:same_track_html5_loop');
          recordTrackPlayCount(sameTrackRef);
          suppressBrowserMediaSession();
        };
        const onSameFail = (err) => {
          if (!isAlive() || activeDeck.loadSeq !== seqAtReplay) return;
          if (err && err.name === 'NotAllowedError' && !(activeDeck.audio && activeDeck.audio.error)) {
            store.setState({ isPlaying: false }, 'audio:html5_loop_await_unlock');
            if (isDocHidden()) backgroundResumePending = true;
            else {
              silentAutoplayPending = true;
              unlockManager.armAutoplayUnlock();
            }
            return;
          }
          playTrack(sameTrackRef, '', { forceReplay: true, inPlace: true, _forceFreshLoad: true, skipFloorRecord: true });
        };
        if (p && typeof p.then === 'function') p.then(onSameOk).catch(onSameFail);
        else onSameOk();
        return;
      } catch (_) {}
    }

    if (nextTrack) {
      const latest = (st.allTracksCache && st.allTracksCache.find((t) => t.id === nextTrack.id)) || nextTrack;
      const reason =
        st.settings.loopMode === 'single'
          ? '单曲循环'
          : st.settings.loopMode === 'shuffle'
          ? '随机续播'
          : st.settings.loopMode === 'folder'
          ? '分类循环'
          : '列表连播';
      const isSameLoopTrack = Boolean(st.currentTrack && latest.id === st.currentTrack.id);
      playTrack(latest, reason, {
        forceReplay: true,
        inPlace: isSameLoopTrack || isDocHidden(),
        noCrossfade: isSameLoopTrack
      });
      return;
    }
    playNextTrack(false);
  }

  function startWebAudioOnDeck(track, audioBuffer, byteLength, resolved, reason, opts = {}, mySwitchToken = playSwitchToken) {
    if (!isAlive()) {
      hardSilenceAllDecks();
      return Promise.resolve();
    }
    if (mySwitchToken !== playSwitchToken || (track && track.id && isTrackStillDeletedInSession(track.id))) {
      return Promise.resolve();
    }
    const st = store.getState();
    const inPlace = Boolean(opts.inPlace) || isDocHidden();
    const fadeSec = inPlace || Boolean(opts.noCrossfade) || isDocHidden() ? 0 : (Number(st.settings.crossfadeSec) || 0);
    const outgoing = activeDeck;
    const incoming = inPlace ? activeDeck : standbyDeck;

    if (inPlace && standbyDeck && standbyDeck !== activeDeck) {
      clearDeckFade(standbyDeck);
      standbyDeck.releaseBuffer();
    } else if (!inPlace && outgoing && outgoing !== incoming) {
      const outgoingNotAudible = Boolean(
        fadeSec <= 0.05 ||
          outgoing.isPaused() ||
          outgoing.waPendingAutoStart ||
          (outgoing.mode === 'webaudio' && sharedAudioCtx && sharedAudioCtx.state !== 'running')
      );
      if (outgoingNotAudible) {
        clearDeckFade(outgoing);
        outgoing.releaseBuffer();
      }
    }
    if (!inPlace) {
      activeDeck = incoming;
      standbyDeck = outgoing;
    }

    const prevTrackForRollback = opts._prevTrackSnap !== undefined ? opts._prevTrackSnap : st.currentTrack;
    clearDeckFade(incoming);
    incoming.trackGain = getTrackGainRatio(track);
    let expectedSeq = 0;

    incoming.loadWebAudioBuffer(
      audioBuffer,
      resolved.cacheKey || track.id,
      getTrackStartSec(track),
      () => {
        if (incoming.loadSeq !== expectedSeq) return;
        handleTrackEnded();
      },
      () => {
        if (incoming.loadSeq !== expectedSeq) return;
        emitProgressTick();
      },
      () => {
        if (incoming.loadSeq !== expectedSeq) return;
        recoverFromTrackPlayFailure(track, {
          prevTrack: prevTrackForRollback,
          incoming,
          outgoing,
          inPlace,
          playedOk: false,
          floorIntent: opts._floorIntent || null
        });
      }
    );
    expectedSeq = incoming.loadSeq;
    incoming.trackId = track.id;
    incoming.waByteLength = Number(byteLength) || 0;
    incoming.waRawBlob = opts._rawAudioBlob || null;
    incoming.pendingLocalCacheUpgrade = false;

    wantPlaying = true;
    watchdogLastCurTime = -1;
    watchdogFrozenTicks = 0;

    const finalVol = targetBgmVolume();
    incoming.setLevel(fadeSec > 0.05 ? 0 : finalVol);

    if (!opts.isStepBack && prevTrackForRollback && prevTrackForRollback.id && prevTrackForRollback.id !== track.id) {
      if (playHistoryStack[playHistoryStack.length - 1] !== prevTrackForRollback.id) {
        playHistoryStack.push(prevTrackForRollback.id);
        if (playHistoryStack.length > 40) playHistoryStack.shift();
      }
    }
    store.setState({ currentTrack: track }, 'audio:track_selected');

    return incoming.startWebAudioFromOffset(getTrackStartSec(track)).then(() => {
      if (!isAlive()) {
        hardSilenceAllDecks();
        return;
      }
      if (
        mySwitchToken !== playSwitchToken ||
        activeDeck !== incoming ||
        incoming.loadSeq !== expectedSeq ||
        (track && track.id && isTrackStillDeletedInSession(track.id))
      ) {
        if (activeDeck !== incoming || (track && track.id && isTrackStillDeletedInSession(track.id))) {
          clearDeckFade(incoming);
          incoming.releaseBuffer();
        }
        return;
      }
      backgroundResumePending = false;
      incoming.unlocked = true;
      unlockManager.disarmAutoplayUnlock();
      if (typeof unlockManager.syncAudioContextRunningState === 'function' && sharedAudioCtx && sharedAudioCtx.state === 'running') {
        unlockManager.syncAudioContextRunningState('running', false);
      }
      consecutiveLoadFailures = 0;
      failedTrackIdsInChain.clear();
      haltedOnMissingLocalRefKey = '';
      chainOriginPrevTrack = track;
      if (!isUrlOriginTrack(track) && typeof diskStore.clearLocalTrackPlayFailureReason === 'function') {
        if (diskStore.clearLocalTrackPlayFailureReason(track)) {
          eventBus.emit('library:local_availability_changed');
        }
      } else if (isUrlOriginTrack(track)) {
        clearUrlTrackPlayFailureReason(track);
      }
      store.setState({ currentTrack: track, isPlaying: true }, 'audio:playing_webaudio');
      suppressBrowserMediaSession();
      syncWebAudioProgressInterval();

      if (!resolved.fromLocalDisk && byteLength > 0) {
        urlCacheManager.markTrackBrowserCachedBytes(track, byteLength, 100);
      }
      if (!opts.skipPlayCount) {
        recordTrackPlayCount(track);
      }
      if (fadeSec > 0.05) {
        fadeDeckLevel(incoming, 0, finalVol, fadeSec);
      } else {
        incoming.setLevel(finalVol);
      }
      if (!inPlace && !outgoing.isPaused()) {
        fadeDeckLevel(outgoing, outgoing.baseFadeLevel || finalVol, 0, fadeSec, () => {
          outgoing.releaseBuffer();
        });
      } else if (!inPlace) {
        outgoing.releaseBuffer();
      }
      if (!opts.skipFloorRecord) {
        if (typeof opts._commitFloorOnce === 'function') opts._commitFloorOnce(track.id);
        else if (onRecordFloorAudio) onRecordFloorAudio(track.id);
      }
      if (!isUrlOriginTrack(track)) incoming.waRawBlob = null;
      else ensureActiveUrlTrackCacheRecorded(track);
      if (reason && store.getState().settings.showSwitchToast && !isDocHidden() && onShowMiniPill) {
        onShowMiniPill(`♪ ${track.title}${reason ? ` · ${reason}` : ''}`);
      }
    }).catch((err) => {
      if (!isAlive()) {
        hardSilenceAllDecks();
        return;
      }
      if (mySwitchToken !== playSwitchToken || incoming.loadSeq !== expectedSeq || activeDeck !== incoming) {
        if (activeDeck !== incoming) {
          clearDeckFade(incoming);
          incoming.releaseBuffer();
        }
        return;
      }
      const isAutoplayWait = Boolean(
        (err && (err.isAutoplaySuspended || err.name === 'NotAllowedError')) ||
          (sharedAudioCtx && sharedAudioCtx.state !== 'running')
      );
      if (isAutoplayWait) {
        if (!inPlace && outgoing && outgoing !== incoming) {
          clearDeckFade(outgoing);
          outgoing.releaseBuffer();
        }
        if (sharedAudioCtx && sharedAudioCtx.state === 'running' && incoming.waSource) {
          incoming.waPendingAutoStart = false;
          incoming.waStartCtxTime = sharedAudioCtx.currentTime;
          incoming.waPlaying = true;
          incoming.unlocked = true;
          incoming.setLevel(finalVol);
          silentAutoplayPending = false;
          store.setState({ currentTrack: track, isPlaying: true }, 'audio:wa_late_running');
          suppressBrowserMediaSession();
          syncWebAudioProgressInterval();
          if (!resolved.fromLocalDisk && byteLength > 0) {
            urlCacheManager.markTrackBrowserCachedBytes(track, byteLength, 100);
          }
          if (!opts.skipPlayCount) recordTrackPlayCount(track);
          return;
        }

        if (isHtml5ZeroClickEligible()) {
          const rawBlobForDesktop = opts._rawAudioBlob;
          let desktopBlobUrl = '';
          let desktopSrcUrl = '';
          if (resolved && resolved.fromLocalDisk && resolved.src) {
            desktopSrcUrl = resolved.src;
          } else if (rawBlobForDesktop && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            try {
              desktopBlobUrl = URL.createObjectURL(rawBlobForDesktop);
              desktopSrcUrl = desktopBlobUrl;
            } catch (_) {}
          } else if (resolved && resolved.src) {
            desktopSrcUrl = resolved.src;
          }
          if (desktopSrcUrl) {
            const startSecVal = getTrackStartSec(track);
            let htmlSeq = 0;
            incoming.loadTrackSource(
              desktopSrcUrl,
              isHardwareSingleLoopAppropriate(track.id),
              startSecVal,
              () => {
                if (incoming.loadSeq !== htmlSeq) return;
                handleTrackEnded();
              },
              () => {
                if (incoming.loadSeq !== htmlSeq) return;
                emitProgressTick();
              },
              () => {
                if (incoming.loadSeq !== htmlSeq) return;
                recoverFromTrackPlayFailure(track, {
                  prevTrack: prevTrackForRollback,
                  incoming,
                  outgoing,
                  inPlace,
                  playedOk: false,
                  floorIntent: opts._floorIntent || null
                });
              }
            );
            htmlSeq = incoming.loadSeq;
            if (desktopBlobUrl) incoming.blobUrl = desktopBlobUrl;
            incoming.pendingWaUpgradeBuffer = audioBuffer;
            incoming.pendingWaSrcLabel = resolved.cacheKey || track.id;
            incoming.pendingWaTrackId = track.id;
            incoming.trackId = track.id;
            incoming.trackGain = getTrackGainRatio(track);
            incoming.setLevel(!store.getState().settings.muted && finalVol > 0 ? finalVol : 0.01);
            return incoming.playDeck().then(() => {
              if (!isAlive()) {
                hardSilenceAllDecks();
                return;
              }
              if (mySwitchToken !== playSwitchToken || incoming.loadSeq !== htmlSeq || activeDeck !== incoming) {
                if (activeDeck !== incoming || mySwitchToken !== playSwitchToken) {
                  incoming.releaseBuffer();
                }
                return;
              }
              backgroundResumePending = false;
              silentAutoplayPending = false;
              incoming.unlocked = true;
              consecutiveLoadFailures = 0;
              failedTrackIdsInChain.clear();
              haltedOnMissingLocalRefKey = '';
              chainOriginPrevTrack = track;
              if (!isUrlOriginTrack(track) && typeof diskStore.clearLocalTrackPlayFailureReason === 'function') {
                if (diskStore.clearLocalTrackPlayFailureReason(track)) {
                  eventBus.emit('library:local_availability_changed');
                }
              }
              store.setState({ currentTrack: track, isPlaying: true }, 'audio:playing_html5_mei');
              suppressBrowserMediaSession();
              syncWebAudioProgressInterval();
              if (!resolved.fromLocalDisk && byteLength > 0) {
                urlCacheManager.markTrackBrowserCachedBytes(track, byteLength, 100);
              }
              if (!opts.skipPlayCount) recordTrackPlayCount(track);
              incoming.setLevel(finalVol);
              if (!opts.skipFloorRecord) {
                if (typeof opts._commitFloorOnce === 'function') opts._commitFloorOnce(track.id);
                else if (onRecordFloorAudio) onRecordFloorAudio(track.id);
              }
              if (reason && store.getState().settings.showSwitchToast && !isDocHidden() && onShowMiniPill) {
                onShowMiniPill(`♪ ${track.title}${reason ? ` · ${reason}` : ''}`);
              }
            }).catch(() => {
              if (!isAlive() || incoming.loadSeq !== htmlSeq || activeDeck !== incoming) return;
              incoming.destroyFallbackAudio();
              incoming.revokeUrl();
              let rearmSeq = 0;
              incoming.loadWebAudioBuffer(
                audioBuffer,
                resolved.cacheKey || track.id,
                startSecVal,
                () => { if (incoming.loadSeq === rearmSeq) handleTrackEnded(); },
                () => { if (incoming.loadSeq === rearmSeq) emitProgressTick(); },
                () => {}
              );
              rearmSeq = incoming.loadSeq;
              incoming.trackId = track.id;
              incoming.trackGain = getTrackGainRatio(track);
              incoming.setLevel(finalVol);
              incoming.startWebAudioFromOffset(startSecVal).catch(() => {});
              wantPlaying = true;
              silentAutoplayPending = true;
              store.setState({ currentTrack: track, isPlaying: false }, 'audio:armed_await_gesture');
              unlockManager.armAutoplayUnlock();
            });
          }
        }

        wantPlaying = true;
        incoming.setLevel(finalVol);
        silentAutoplayPending = true;
        store.setState({ currentTrack: track, isPlaying: false }, 'audio:armed_await_gesture');
        unlockManager.armAutoplayUnlock();
        return;
      }

      if (!isUrlOriginTrack(track) && typeof diskStore.setLocalTrackPlayFailureReason === 'function') {
        if (diskStore.setLocalTrackPlayFailureReason(track, '⚠️ 本地音频无法播放 · 点此更换')) {
          eventBus.emit('library:local_availability_changed');
        }
      }
      recoverFromTrackPlayFailure(track, {
        prevTrack: prevTrackForRollback,
        incoming,
        outgoing,
        inPlace,
        playedOk: false,
        floorIntent: opts._floorIntent || null
      });
    });
  }

  async function tryImmediateZeroClickHtml5Start(track, resolved, reason, opts, mySwitchToken) {
    if (!isAlive() || mySwitchToken !== playSwitchToken || (track && track.id && isTrackStillDeletedInSession(track.id))) return false;
    if (!isHtml5ZeroClickEligible()) return false;

    let fastBlobUrl = '';
    let fastSrcUrl = '';
    const preferTypedBlob = Boolean(opts && opts._preferTypedBlob);

    if (preferTypedBlob && resolved.blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        fastBlobUrl = URL.createObjectURL(resolved.blob);
        fastSrcUrl = fastBlobUrl;
      } catch (_) {}
    }
    if (!fastSrcUrl && resolved.fromLocalDisk && resolved.src) {
      fastSrcUrl = resolved.src;
    } else if (!fastSrcUrl && resolved.blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        fastBlobUrl = URL.createObjectURL(resolved.blob);
        fastSrcUrl = fastBlobUrl;
      } catch (_) {}
    } else if (!fastSrcUrl && resolved.src) {
      if (!isValidAudioUrl(resolved.src, false)) return false;
      const allowVerifiedCardDirectStream = Boolean(
        track.fromEmbeddedCard &&
          opts &&
          opts._allowVerifiedCardStream &&
          isTrustedPublicCardAudioUrl(resolved.src)
      );
      if (track.fromEmbeddedCard && !allowVerifiedCardDirectStream) {
        try {
          const safeCardBlob = await audioFetcher.fetchExternalAudioBlobWithFallback(
            resolved.src,
            track.id,
            MAX_IMPORT_AUDIO_BYTES,
            true,
            opts && typeof opts._reportUrlProgress === 'function'
              ? (pct) => opts._reportUrlProgress(pct, true)
              : null
          );
          if (!isAlive() || mySwitchToken !== playSwitchToken) return false;
          if (safeCardBlob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            fastBlobUrl = URL.createObjectURL(safeCardBlob);
            fastSrcUrl = fastBlobUrl;
          }
        } catch (_) {
          return false;
        }
      } else {
        try {
          const cachedPersonalBlob = await urlCacheManager.readCachedUrlAudioBlob(resolved.src);
          if (!isAlive() || mySwitchToken !== playSwitchToken) return false;
          if (cachedPersonalBlob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
            fastBlobUrl = URL.createObjectURL(cachedPersonalBlob);
            fastSrcUrl = fastBlobUrl;
          } else {
            fastSrcUrl = resolved.src;
          }
        } catch (_) {
          fastSrcUrl = resolved.src;
        }
      }
    }

    if (!fastSrcUrl || !isAlive() || mySwitchToken !== playSwitchToken) {
      if (fastBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(fastBlobUrl); } catch (_) {}
      }
      return false;
    }

    const st = store.getState();
    const inPlace = Boolean(opts && opts.inPlace) || isDocHidden();
    const fadeSec = inPlace || Boolean(opts && opts.noCrossfade) || isDocHidden() ? 0 : (Number(st.settings.crossfadeSec) || 0);
    const outgoing = activeDeck;
    const incoming = inPlace ? activeDeck : standbyDeck;
    const prevTrackForRollback = opts && opts._prevTrackSnap !== undefined ? opts._prevTrackSnap : st.currentTrack;

    if (inPlace && standbyDeck && standbyDeck !== activeDeck) {
      clearDeckFade(standbyDeck);
      standbyDeck.releaseBuffer();
    } else if (!inPlace && outgoing && outgoing !== incoming) {
      const outgoingNotAudible = Boolean(
        fadeSec <= 0.05 ||
          outgoing.isPaused() ||
          outgoing.waPendingAutoStart ||
          (outgoing.mode === 'webaudio' && sharedAudioCtx && sharedAudioCtx.state !== 'running')
      );
      if (outgoingNotAudible) {
        clearDeckFade(outgoing);
        outgoing.releaseBuffer();
      }
    }

    const probeEl = incoming.ensureFallbackAudio();
    if (!probeEl) {
      if (fastBlobUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(fastBlobUrl); } catch (_) {}
      }
      return false;
    }

    if (!inPlace) {
      activeDeck = incoming;
      standbyDeck = outgoing;
    }
    clearDeckFade(incoming);

    const startSecVal = getTrackStartSec(track);
    const finalVol = targetBgmVolume();
    let htmlSeq = 0;

    const reportHtmlLoadPct =
      opts && typeof opts._reportUrlProgress === 'function' ? opts._reportUrlProgress : null;
    let htmlStartupPhaseActive = true;
    const htmlAttemptStartedAt = Date.now();
    if (reportHtmlLoadPct && !fastBlobUrl) {
      reportHtmlLoadPct(68, false);
    }
    incoming.onProgressCb = () => {
      if (incoming.loadSeq === htmlSeq && incoming.audio) {
        if (htmlStartupPhaseActive && reportHtmlLoadPct) {
          reportHtmlLoadPct(88, false);
        }
        urlCacheManager.recordBrowserStreamCacheProgress(track, incoming.audio, false);
      }
    };
    incoming.loadTrackSource(
      fastSrcUrl,
      isHardwareSingleLoopAppropriate(track.id),
      startSecVal,
      () => {
        if (incoming.loadSeq !== htmlSeq) return;
        handleTrackEnded();
      },
      () => {
        if (incoming.loadSeq !== htmlSeq) return;
        emitProgressTick();
      },
      () => {
        if (incoming.loadSeq !== htmlSeq) return;
        if (fastSrcUrl) {
          persistCorsStreamOnlyFlag(fastSrcUrl, false);
          completedUrlLoadsInSession.delete(fastSrcUrl);
        }
        const mediaErrCode = (incoming.audio && incoming.audio.error && incoming.audio.error.code) || 0;
        if (opts && opts._captureMediaErr) {
          opts._captureMediaErr.code = mediaErrCode;
        }
        if (htmlStartupPhaseActive) {
          return;
        }
        const diag = diagnoseTrackPlayFailure(track, { mediaErrorCode: mediaErrCode });
        const streamErrReason = isUrlOriginTrack(track) ? diag.shortReason : '';
        if (streamErrReason) setUrlTrackPlayFailureReason(track, streamErrReason);
        if (opts && opts.interactiveUiTap && Date.now() - htmlAttemptStartedAt < 12000) {
          maybeOpenInteractivePlayFailModal(track, { mediaErrorCode: mediaErrCode, rawReason: streamErrReason });
        }
        recoverFromTrackPlayFailure(track, {
          prevTrack: prevTrackForRollback,
          incoming,
          outgoing,
          inPlace,
          playedOk: false,
          failReason: streamErrReason
        });
      }
    );
    htmlSeq = incoming.loadSeq;
    if (fastBlobUrl) incoming.blobUrl = fastBlobUrl;
    incoming.trackId = track.id;
    incoming.trackGain = getTrackGainRatio(track);

    const initialProbeVol = !st.settings.muted && finalVol > 0 ? finalVol : 0.01;
    incoming.setLevel(initialProbeVol);
    incoming.onUnexpectedPauseCb = () => {
      if (!isAlive() || activeDeck !== incoming || incoming.loadSeq !== htmlSeq) return;
      if (wantPlaying && !pausedByBackground) {
        silentAutoplayPending = true;
        store.setState({ isPlaying: false }, 'audio:unexpected_pause');
        unlockManager.armAutoplayUnlock();
      }
    };

    try {
      await incoming.playDeck();
      htmlStartupPhaseActive = false;
    } catch (firstPlayErr) {
      htmlStartupPhaseActive = false;
      // 若为启动未交互手势拦截且音频流无错误，挂载首触自动解锁接力
      const isGestureNotAllowed = Boolean(
        firstPlayErr &&
          (firstPlayErr.name === 'NotAllowedError' ||
            /notallowederror|user didn't interact|not allowed by the user agent/i.test(
              String(firstPlayErr.message || firstPlayErr)
            )) &&
          !(incoming.audio && incoming.audio.error)
      );
      if (isGestureNotAllowed && (Boolean(opts && opts._isDecodeFallback) || Boolean(fastBlobUrl))) {
        wantPlaying = true;
        silentAutoplayPending = true;
        incoming.setLevel(finalVol);
        store.setState({ currentTrack: track, isPlaying: false }, 'audio:armed_await_gesture');
        unlockManager.armAutoplayUnlock();
        return true;
      }

      // 若带嗅探 MIME 的 Blob URL 仍失败，依次尝试剥离 ID3 后的纯净 Blob 或直接走酒馆原始 /user/files/ URL
      let retriedOk = false;
      const altSources = [];
      if (
        opts &&
        opts._strippedTypedBlob &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
      ) {
        try {
          altSources.push({ url: URL.createObjectURL(opts._strippedTypedBlob), isBlob: true });
        } catch (_) {}
      }
      if (preferTypedBlob && resolved.fromLocalDisk && resolved.src && fastSrcUrl !== resolved.src) {
        altSources.push({ url: resolved.src, isBlob: false });
      }

      for (let ai = 0; ai < altSources.length && !retriedOk; ai++) {
        const cand = altSources[ai];
        incoming.revokeUrl();
        fastBlobUrl = cand.isBlob ? cand.url : '';
        fastSrcUrl = cand.url;
        incoming.loadTrackSource(
          fastSrcUrl,
          isHardwareSingleLoopAppropriate(track.id),
          startSecVal,
          () => { if (incoming.loadSeq === htmlSeq) handleTrackEnded(); },
          () => { if (incoming.loadSeq === htmlSeq) emitProgressTick(); },
          () => {
            if (incoming.loadSeq !== htmlSeq) return;
            recoverFromTrackPlayFailure(track, {
              prevTrack: prevTrackForRollback,
              incoming,
              outgoing,
              inPlace,
              playedOk: false
            });
          }
        );
        htmlSeq = incoming.loadSeq;
        if (fastBlobUrl) incoming.blobUrl = fastBlobUrl;
        incoming.trackId = track.id;
        incoming.trackGain = getTrackGainRatio(track);
        incoming.setLevel(initialProbeVol);
        try {
          await incoming.playDeck();
          retriedOk = true;
        } catch (retryErr) {
          if (
            opts &&
            opts._isDecodeFallback &&
            retryErr &&
            retryErr.name === 'NotAllowedError' &&
            !(incoming.audio && incoming.audio.error)
          ) {
            wantPlaying = true;
            silentAutoplayPending = true;
            incoming.setLevel(finalVol);
            store.setState({ currentTrack: track, isPlaying: false }, 'audio:armed_await_gesture');
            unlockManager.armAutoplayUnlock();
            return true;
          }
          if (cand.isBlob && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
            try { URL.revokeObjectURL(cand.url); } catch (_) {}
          }
        }
      }

      if (!retriedOk) {
        incoming.destroyFallbackAudio();
        incoming.revokeUrl();
        if (!inPlace && activeDeck === incoming) {
          activeDeck = outgoing;
          standbyDeck = incoming;
        }
        return false;
      }
    }

    if (
      !isAlive() ||
      mySwitchToken !== playSwitchToken ||
      activeDeck !== incoming ||
      incoming.loadSeq !== htmlSeq ||
      (track && track.id && isTrackStillDeletedInSession(track.id))
    ) {
      incoming.releaseBuffer();
      return true;
    }

    if (!(opts && opts.isStepBack) && prevTrackForRollback && prevTrackForRollback.id && prevTrackForRollback.id !== track.id) {
      if (playHistoryStack[playHistoryStack.length - 1] !== prevTrackForRollback.id) {
        playHistoryStack.push(prevTrackForRollback.id);
        if (playHistoryStack.length > 40) playHistoryStack.shift();
      }
    }

    wantPlaying = true;
    watchdogLastCurTime = -1;
    watchdogFrozenTicks = 0;
    backgroundResumePending = false;
    silentAutoplayPending = false;
    incoming.unlocked = true;
    consecutiveLoadFailures = 0;
    failedTrackIdsInChain.clear();
    haltedOnMissingLocalRefKey = '';
    chainOriginPrevTrack = track;
    if (!isUrlOriginTrack(track) && typeof diskStore.clearLocalTrackPlayFailureReason === 'function') {
      if (diskStore.clearLocalTrackPlayFailureReason(track)) {
        eventBus.emit('library:local_availability_changed');
      }
    } else if (isUrlOriginTrack(track)) {
      clearUrlTrackPlayFailureReason(track);
    }
    store.setState({ currentTrack: track, isPlaying: true }, 'audio:playing_zero_click_html5');
    suppressBrowserMediaSession();
    syncWebAudioProgressInterval();

    if (isUrlOriginTrack(track) && incoming.audio) {
      urlCacheManager.recordBrowserStreamCacheProgress(track, incoming.audio, false);
    }
    if (!(opts && opts.skipPlayCount)) {
      recordTrackPlayCount(track);
    }
    if (!inPlace && outgoing && outgoing !== incoming && !outgoing.isPaused() && fadeSec > 0.05) {
      fadeDeckLevel(incoming, Math.min(finalVol, 0.08), finalVol, fadeSec);
    } else {
      incoming.setLevel(finalVol);
    }
    if (!inPlace && outgoing && outgoing !== incoming && !outgoing.isPaused()) {
      fadeDeckLevel(outgoing, outgoing.baseFadeLevel || finalVol, 0, fadeSec, () => {
        outgoing.releaseBuffer();
      });
    }
    if (!(opts && opts.skipFloorRecord)) {
      if (opts && typeof opts._commitFloorOnce === 'function') opts._commitFloorOnce(track.id);
      else if (onRecordFloorAudio) onRecordFloorAudio(track.id);
    }
    if (reason && store.getState().settings.showSwitchToast && !isDocHidden() && onShowMiniPill) {
      onShowMiniPill(`♪ ${track.title}${reason ? ` · ${reason}` : ''}`);
    }
    schedulePrewarmNextTrack();

    // 后台静默预解码 Web Audio 缓冲，首次点击页面时无缝原地热升级（已知当前浏览器 WebAudio 不支持该编码时跳过重复解码）
    if (!(opts && opts._skipWaHotUpgrade)) {
      tryDecodeWebAudioForResolved(track, resolved).then((bgWa) => {
      if (!isAlive() || mySwitchToken !== playSwitchToken) return;
      if (!bgWa || !bgWa.ok || !bgWa.audioBuffer) return;
      if (!resolved.fromLocalDisk && bgWa.byteLength > 0) {
        urlCacheManager.markTrackBrowserCachedBytes(track, bgWa.byteLength, 100);
      }
      if (activeDeck === incoming && incoming.mode === 'html5' && incoming.loadSeq === htmlSeq && incoming.trackId === track.id) {
        incoming.pendingWaUpgradeBuffer = bgWa.audioBuffer;
        incoming.pendingWaSrcLabel = resolved.cacheKey || track.id;
        incoming.pendingWaTrackId = track.id;
        if (sharedAudioCtx && sharedAudioCtx.state === 'running') {
          handleSharedAudioContextStateChanged('running');
        }
      }
      }).catch(() => {});
    }

    return true;
  }

  const MANUAL_INSTANT_SWITCH_REASONS = new Set([
    '手动点播',
    '开始播放',
    '手动切歌',
    '随机切歌',
    '上一首',
    '楼层回听',
    '导入试听',
    '外链试听',
    '恢复本地播放',
    '更换本地音频',
    '更新直链',
    '切换全局音乐：通用',
    '切换角色音乐',
    '授权载入随卡配乐',
    '载入随卡本地配乐'
  ]);

  // 仅当用户显式发起播放/点歌/切歌/回听时才解除「手动暂停锁」，
  // 彻底阻断后台剧情导演、楼层回档、角色切换、同步轮询、可见性恢复或延迟定时器在暂停后偷偷自动起播！
  const EXPLICIT_UNPAUSE_PLAY_REASONS = new Set([
    '手动点播',
    '开始播放',
    '手动切歌',
    '随机切歌',
    '上一首',
    '楼层回听',
    '恢复本地播放',
    '更换本地音频',
    '更新直链'
  ]);

  const SCOPE_BINDING_PLAY_REASONS = new Set([
    '手动点播',
    '开始播放',
    '外链试听',
    '导入试听',
    '楼层回听',
    '剧情指令',
    '恢复本地播放',
    '切换角色自动播放',
    '启动自动播放',
    '授权载入随卡配乐',
    '载入随卡本地配乐'
  ]);

  function syncActivePlayScopeForTrack(targetTrack, playReason) {
    if (!targetTrack || !SCOPE_BINDING_PLAY_REASONS.has(playReason)) return;
    const isGlobalTrack = !targetTrack.charKey || targetTrack.charKey === '__GLOBAL__';
    const nextScope =
      isGlobalTrack && (playReason === '手动点播' || playReason === '开始播放' || playReason === '外链试听' || playReason === '导入试听' || playReason === '楼层回听')
        ? '__GLOBAL__'
        : null;
    if (store.getState().activePlayScopeKey !== nextScope) {
      store.setState({ activePlayScopeKey: nextScope }, 'audio:sync_play_scope');
    }
  }

  async function playTrack(trackInput, reason = '', rawOpts = {}) {
    let track = trackInput;
    if (!track || !isAlive()) return;
    if (track.id && isTrackStillDeletedInSession(track.id)) return;

    const canClearManualPause = Boolean(
      rawOpts.manualSwitch || rawOpts.explicitUserUnpause || EXPLICIT_UNPAUSE_PLAY_REASONS.has(reason)
    );
    if (canClearManualPause) {
      userManuallyPaused = false;
      userManuallyStoppedSinceBoot = false;
    } else if (userManuallyPaused) {
      return;
    }
    syncActivePlayScopeForTrack(track, reason);

    // 若同一首曲目已在全速加载途中（且非修改直链/替换本地音频的 _forceFreshLoad 强制重载），幂等复用并共享当前在途 Promise，绝不自相打断或重置进度
    if (
      !rawOpts._forceFreshLoad &&
      playLoadInFlight &&
      activePlayLoadingTrackId &&
      track.id &&
      activePlayLoadingTrackId === track.id &&
      activePlayLoadingPromise
    ) {
      return activePlayLoadingPromise;
    }

    const isManualInstant = Boolean(
      rawOpts.manualSwitch || rawOpts.noCrossfade || MANUAL_INSTANT_SWITCH_REASONS.has(reason)
    );
    const opts = isManualInstant
      ? Object.assign({}, rawOpts, { inPlace: true, noCrossfade: true, manualSwitch: true })
      : rawOpts;

    const mySwitchToken = ++playSwitchToken;
    const runPromise = (async () => {
    const floorIntent = opts.skipFloorRecord
      ? null
      : typeof onBeginFloorIntent === 'function'
      ? onBeginFloorIntent(opts.explicitFloorId !== undefined ? opts.explicitFloorId : null)
      : null;
    let floorCommittedForThisSwitch = false;
    const commitFloorOnce = (finalTrackId) => {
      if (floorCommittedForThisSwitch || opts.skipFloorRecord || !finalTrackId) return;
      if (mySwitchToken !== playSwitchToken) return;
      floorCommittedForThisSwitch = true;
      if (floorIntent && typeof onCommitFloorIntent === 'function') {
        Promise.resolve(onCommitFloorIntent(floorIntent, finalTrackId)).catch(() => {});
      } else if (typeof onRecordFloorAudio === 'function') {
        Promise.resolve(onRecordFloorAudio(finalTrackId)).catch(() => {});
      }
    };
    playLoadInFlight = true;
    let urlLoadOwned = false;
    let urlLoadSettledOk = false;
    let playLoadReporterOpen = true;
    try {
      // 【Bug 2 关键防护】任何新切歌启动瞬间立即清空副卡座残留淡出或播放源，确保任意时刻绝不会出现两首歌同时叠加播放
      if (standbyDeck && standbyDeck !== activeDeck && (!standbyDeck.isPaused() || standbyDeck.fadeTimer || standbyDeck.hasLoadedSource())) {
        clearDeckFade(standbyDeck);
        standbyDeck.releaseBuffer();
      }
      pausedByBackground = false;
      backgroundResumePending = false;
      const st = store.getState();
      const isFailRecovery = Boolean(opts._isFailRecovery);
      const prevTrackSnap = st.currentTrack;
      if (!isFailRecovery) {
        failedTrackIdsInChain.clear();
        consecutiveLoadFailures = 0;
        if (prevTrackSnap && prevTrackSnap.id !== track.id) {
          chainOriginPrevTrack = prevTrackSnap;
        }
      }

      const latestInCache = st.allTracksCache && st.allTracksCache.find((t) => t.id === track.id);
      if (latestInCache && latestInCache.serverPath && !track.serverPath) {
        track = latestInCache;
      }

      const forceReplay = Boolean(opts.forceReplay);
      const forceFreshLoad = Boolean(opts._forceFreshLoad);
      wantPlaying = true;

      if (
        !forceFreshLoad &&
        (!isTrueLocalOriginalLinkTrack(track) || Boolean(getPackTavernDiskPath(track))) &&
        !activeDeck.pendingLocalCacheUpgrade &&
        st.currentTrack &&
        st.currentTrack.id === track.id &&
        activeDeck.hasLoadedSource() &&
        !activeDeck.hasError() &&
        activeDeck.trackId === track.id
      ) {
        if (!forceReplay && st.isPlaying && !activeDeck.isPaused()) {
          if (isUrlOriginTrack(track)) ensureActiveUrlTrackCacheRecorded(track);
          commitFloorOnce(track.id);
          return;
        }
        try {
          clearDeckFade(activeDeck);
          clearDeckFade(standbyDeck);
          standbyDeck.releaseBuffer();
          activeDeck.trackGain = getTrackGainRatio(track);
          activeDeck.setLevel(targetBgmVolume());
          activeDeck.seekTo(getTrackStartSec(track));
          await activeDeck.playDeck();
          if (!isAlive() || mySwitchToken !== playSwitchToken) return;
          wantPlaying = true;
          failedTrackIdsInChain.clear();
          activeDeck.unlocked = true;
          unlockManager.disarmAutoplayUnlock();
          if (activeDeck.mode === 'webaudio' && typeof unlockManager.syncAudioContextRunningState === 'function' && sharedAudioCtx && sharedAudioCtx.state === 'running') {
            unlockManager.syncAudioContextRunningState('running', false);
          }
          consecutiveLoadFailures = 0;
          chainOriginPrevTrack = track;
          if (!isUrlOriginTrack(track) && typeof diskStore.clearLocalTrackPlayFailureReason === 'function') {
            if (diskStore.clearLocalTrackPlayFailureReason(track)) {
              eventBus.emit('library:local_availability_changed');
            }
          }
          store.setState({ currentTrack: track, isPlaying: true }, 'audio:replayed_same');
          if (isUrlOriginTrack(track)) ensureActiveUrlTrackCacheRecorded(track);
          suppressBrowserMediaSession();
          syncWebAudioProgressInterval();
          if (forceReplay && !opts.skipPlayCount) recordTrackPlayCount(track);
          commitFloorOnce(track.id);
          return;
        } catch (e) {
          if (e && e.name === 'NotAllowedError' && !activeDeck.hasError()) {
            silentAutoplayPending = true;
            unlockManager.armAutoplayUnlock();
            return;
          }
        }
      }

      activePlayLoadingTrackId = track.id || '';
      if (isUrlOriginTrack(track)) {
        await ensureCorsStreamHostsLoaded();
        if (!isAlive() || mySwitchToken !== playSwitchToken) return;
        const normPlayUrl = normalizeAudioUrl(track.url || track.originalUrl || '');
        const existingSess = normPlayUrl ? activeUrlLoadSessions.get(normPlayUrl) : null;
        if (existingSess && existingSess.cancelSilentProbe) {
          const stopProbe = existingSess.cancelSilentProbe;
          existingSess.cancelSilentProbe = null;
          try { stopProbe(); } catch (_) {}
        }
        urlLoadOwned = true;
        ensureActiveUrlLoadSession(track, 'play', false);
      }

      const preCtx = getOrCreateSharedAudioContext();
      if (preCtx && preCtx.state !== 'running') {
        tryResumeSharedAudioContext();
        unlockManager.armAutoplayUnlock();
      }
      const isUserDirectTap = MANUAL_INSTANT_SWITCH_REASONS.has(reason) || Boolean(opts.manualSwitch);
      if (isUserDirectTap) userManuallyStoppedSinceBoot = false;

      // 【手动切歌零延迟秒切】用户手动点击上一首/下一首或在曲库点歌名时：立即切断旧歌余音、0ms 切换曲库高亮，不做交叉淡入淡出
      if (isManualInstant) {
        clearDeckFade(standbyDeck);
        standbyDeck.releaseBuffer();
        clearDeckFade(activeDeck);
        if (activeDeck.trackId !== track.id) {
          activeDeck.releaseBuffer();
        } else if (!activeDeck.isPaused()) {
          activeDeck.pauseDeck();
        }
        if (!st.currentTrack || st.currentTrack.id !== track.id) {
          store.setState({ currentTrack: track, isPlaying: false }, 'audio:manual_switching');
        }
      }

      const resolved = resolvePlayableSourceSync(track) || (await resolvePlayableSource(track, isUserDirectTap));
      if (!isAlive() || mySwitchToken !== playSwitchToken || (track.id && isTrackStillDeletedInSession(track.id))) return;
      if (!resolved) {
        if (!isUrlOriginTrack(track)) {
          if (isTrueLocalOriginalLinkTrack(track)) {
            diskStore.setLocalTrackMissing(getLocalRefKeyForTrack(track), true);
          } else if (typeof diskStore.setLocalTrackPlayFailureReason === 'function') {
            diskStore.setLocalTrackPlayFailureReason(track, '⚠️ 本地文件不存在 · 点此补选');
          }
          eventBus.emit('library:local_availability_changed');
          if (opts && opts.interactiveUiTap) {
            maybeOpenInteractivePlayFailModal(track, { missingLocal: true });
          } else if (!isDocHidden() && notify) {
            notify(
              `⚠️ 本地歌曲「${track.title || '未知曲目'}」无法播放（歌名已标红，可在作者模式下查看原因或补选音频）`,
              'warning'
            );
          }
        }
        await recoverFromTrackPlayFailure(track, {
          prevTrack: prevTrackSnap,
          incoming: null,
          outgoing: activeDeck,
          inPlace: Boolean(opts.inPlace),
          playedOk: false,
          floorIntent
        });
        return;
      }

      const reportPlayUrlProgress = urlLoadOwned
        ? (pct, allowActivate = false) => {
            if (playLoadReporterOpen && isAlive() && mySwitchToken === playSwitchToken) {
              reportUrlTrackLoadProgress(track, pct, false, Boolean(allowActivate));
            }
          }
        : null;
      const forwardOpts = Object.assign({}, opts, {
        _prevTrackSnap: prevTrackSnap,
        _floorIntent: floorIntent,
        _commitFloorOnce: commitFloorOnce,
        _reportUrlProgress: reportPlayUrlProgress
      });

      const isPersonalExternalStreamUrl = Boolean(
        resolved && resolved.src && !resolved.fromLocalDisk && !track.fromEmbeddedCard
      );
      const isWhitelistedCardStreamUrl = Boolean(
        resolved &&
          resolved.src &&
          !resolved.fromLocalDisk &&
          track.fromEmbeddedCard &&
          isTrustedPublicCardAudioUrl(resolved.src)
      );
      if (isUserDirectTap && (isPersonalExternalStreamUrl || isWhitelistedCardStreamUrl)) {
        activeDeck.ensureFallbackAudio();
        if (standbyDeck && standbyDeck !== activeDeck) {
          standbyDeck.ensureFallbackAudio();
        }
      }

      // 快速零点击启动突击
      if (preCtx && preCtx.state !== 'running') {
        await new Promise((r) => setTimeout(r, 35));
        if (!isAlive() || mySwitchToken !== playSwitchToken) return;
        if (preCtx.state !== 'running') {
          const fastStarted = await tryImmediateZeroClickHtml5Start(track, resolved, reason, forwardOpts, mySwitchToken);
          if (!isAlive() || mySwitchToken !== playSwitchToken) return;
          if (fastStarted) {
            urlLoadSettledOk = true;
            return;
          }
        }
      }

      // 若该网站域名已记入防盗链流式直连名单（如 videotourl.com），或旧版已标记流式缓存但无 IDB 二进制块：
      // 无论刷新浏览器重播老歌，还是首次点播同网站导入的新歌，均 0ms 跳过三道失败的 fetch/中继探测直走原生流式！
      const liveStreamMeta =
        (store.getState().allTracksCache || []).find((x) => x && x.id === track.id) || track;
      let usePersistedCorsDirectStream = Boolean(
        isPersonalExternalStreamUrl && hasKnownCorsStreamOnlyRouteSync(resolved.src, liveStreamMeta)
      );
      if (!usePersistedCorsDirectStream && isPersonalExternalStreamUrl && isBrowserCachedUrlTrack(liveStreamMeta)) {
        const hasIdbCachedBlob = await urlCacheManager.readCachedUrlAudioBlob(resolved.src);
        if (!isAlive() || mySwitchToken !== playSwitchToken) return;
        if (!hasIdbCachedBlob) {
          usePersistedCorsDirectStream = true;
          persistCorsStreamOnlyFlag(resolved.src, true);
        }
      } else if (usePersistedCorsDirectStream && liveStreamMeta && liveStreamMeta.corsStreamOnly) {
        // 将 v1.0.8 单曲标记平滑归并升级至域名级记忆
        persistCorsStreamOnlyFlag(resolved.src, true);
      }

      if (usePersistedCorsDirectStream) {
        sessionCorsStreamOnlyUrls.add(resolved.src);
        const directStreamOpts = Object.assign({}, forwardOpts, {
          _skipWaHotUpgrade: true,
          _isDecodeFallback: true
        });
        const directHtmlStarted = await tryImmediateZeroClickHtml5Start(
          track,
          resolved,
          reason,
          directStreamOpts,
          mySwitchToken
        );
        if (!isAlive() || mySwitchToken !== playSwitchToken) return;
        if (directHtmlStarted) {
          persistCorsStreamOnlyFlag(resolved.src, true);
          const curCheck =
            (store.getState().allTracksCache || []).find((x) => x && x.id === track.id) || track;
          if (!isBrowserCachedUrlTrack(curCheck)) {
            urlCacheManager
              .markTrackBrowserCachedBytes(
                track,
                Math.max(Number(curCheck.browserCacheBytes) || 0, 24576),
                Math.max(Number(curCheck.browserCachePct) || 0, 80)
              )
              .catch(() => {});
          }
          urlLoadSettledOk = true;
          return;
        }
        // 自动纠错：若该域名直连播放失败，立即撤销域名标记并无缝回退执行完整标准抓取链路
        persistCorsStreamOnlyFlag(resolved.src, false);
      }

      const waAttempt = await tryDecodeWebAudioForResolved(track, resolved, reportPlayUrlProgress);
      if (!isAlive() || mySwitchToken !== playSwitchToken || (track.id && isTrackStillDeletedInSession(track.id))) return;
      if (waAttempt.ok && waAttempt.audioBuffer) {
        forwardOpts._rawAudioBlob = waAttempt.rawBlob || null;
        syncBackgroundKeepAliveNode(true);
        await startWebAudioOnDeck(
          track,
          waAttempt.audioBuffer,
          waAttempt.byteLength,
          resolved,
          reason,
          forwardOpts,
          mySwitchToken
        );
        urlLoadSettledOk = true;
        schedulePrewarmNextTrack();
        return;
      }

      // 【关键跨浏览器兼容修复】当酒馆本地目录音频（如 Edge 对特殊编码 MP3/M4A/AAC/FLAC）在 WebAudio 解码失败时，
      // 自动携真实嗅探 MIME 回退至浏览器原生 HTML5 <audio> 硬件解码器播放，绝不再因 !resolved.fromLocalDisk 硬拦截拒播！
      if (
        waAttempt.webAudioDecodeFailed &&
        (resolved.fromLocalDisk || resolved.blob || waAttempt.fallbackTypedBlob || !track.fromEmbeddedCard)
      ) {
        const html5Resolved = Object.assign(
          {},
          resolved,
          waAttempt.fallbackTypedBlob ? { blob: waAttempt.fallbackTypedBlob } : {}
        );
        const html5FallbackOpts = Object.assign({}, forwardOpts, {
          _preferTypedBlob: Boolean(waAttempt.fallbackTypedBlob),
          _strippedTypedBlob: waAttempt.strippedTypedBlob || null,
          _skipWaHotUpgrade: true,
          _isDecodeFallback: true
        });
        const localHtmlStarted = await tryImmediateZeroClickHtml5Start(
          track,
          html5Resolved,
          reason,
          html5FallbackOpts,
          mySwitchToken
        );
        if (!isAlive() || mySwitchToken !== playSwitchToken) return;
        if (localHtmlStarted) {
          urlLoadSettledOk = true;
          return;
        }
      }

      const capturedHtmlMediaErr = { code: 0 };
      if (waAttempt.corsBlocked && (isPersonalExternalStreamUrl || isWhitelistedCardStreamUrl)) {
        const corsFallbackOpts = Object.assign({}, forwardOpts, {
          _skipWaHotUpgrade: true,
          _isDecodeFallback: true,
          _allowVerifiedCardStream: isWhitelistedCardStreamUrl,
          _captureMediaErr: capturedHtmlMediaErr
        });
        const corsHtmlStarted = await tryImmediateZeroClickHtml5Start(
          track,
          resolved,
          reason,
          corsFallbackOpts,
          mySwitchToken
        );
        if (!isAlive() || mySwitchToken !== playSwitchToken) return;
        if (corsHtmlStarted) {
          if (isPersonalExternalStreamUrl) {
            persistCorsStreamOnlyFlag(resolved.src, true);
          }
          const curCheck =
            (store.getState().allTracksCache || []).find((x) => x && x.id === track.id) || track;
          if (!isBrowserCachedUrlTrack(curCheck)) {
            urlCacheManager
              .markTrackBrowserCachedBytes(
                track,
                Math.max(Number(curCheck.browserCacheBytes) || 0, 24576),
                Math.max(Number(curCheck.browserCachePct) || 0, 80)
              )
              .catch(() => {});
          }
          urlLoadSettledOk = true;
          return;
        }
      }

      const failDiag = diagnoseTrackPlayFailure(track, {
        rawReason: waAttempt && waAttempt.failReason,
        sawNonAudioPayload: Boolean(waAttempt && waAttempt.sawNonAudioPayload),
        sawHttpAuthOrForbidden: Boolean(waAttempt && waAttempt.sawHttpAuthOrForbidden),
        sawNetworkTimeout: Boolean(waAttempt && waAttempt.sawNetworkTimeout),
        webAudioDecodeFailed: Boolean(waAttempt && waAttempt.webAudioDecodeFailed),
        mediaErrorCode: capturedHtmlMediaErr.code
      });

      let resolvedFailReason = '';
      if (!isUrlOriginTrack(track) && typeof diskStore.setLocalTrackPlayFailureReason === 'function') {
        const reasonBadge =
          waAttempt && (waAttempt.webAudioDecodeFailed || waAttempt.mediaInvalid)
            ? '⚠️ 音频损坏或格式不支持 · 点此更换'
            : '⚠️ 本地音频无法播放 · 点此更换';
        diskStore.setLocalTrackPlayFailureReason(track, reasonBadge);
        eventBus.emit('library:local_availability_changed');
      } else if (isUrlOriginTrack(track)) {
        resolvedFailReason = failDiag.shortReason;
        setUrlTrackPlayFailureReason(track, resolvedFailReason);
      }

      if (opts && opts.interactiveUiTap) {
        maybeOpenInteractivePlayFailModal(track, {
          rawReason: waAttempt && waAttempt.failReason,
          sawNonAudioPayload: Boolean(waAttempt && waAttempt.sawNonAudioPayload),
          sawHttpAuthOrForbidden: Boolean(waAttempt && waAttempt.sawHttpAuthOrForbidden),
          sawNetworkTimeout: Boolean(waAttempt && waAttempt.sawNetworkTimeout),
          webAudioDecodeFailed: Boolean(waAttempt && waAttempt.webAudioDecodeFailed),
          mediaErrorCode: capturedHtmlMediaErr.code
        });
      }

      await recoverFromTrackPlayFailure(track, {
        prevTrack: prevTrackSnap,
        incoming: null,
        outgoing: activeDeck,
        inPlace: Boolean(opts.inPlace),
        playedOk: false,
        floorIntent,
        failReason: resolvedFailReason
      });
    } finally {
      playLoadReporterOpen = false;
      if (urlLoadOwned) {
        releaseUrlTrackLoadSession(
          track,
          'play',
          Boolean(urlLoadSettledOk && isAlive() && mySwitchToken === playSwitchToken)
        );
      }
      if (mySwitchToken === playSwitchToken) {
        playLoadInFlight = false;
        activePlayLoadingTrackId = '';
        activePlayLoadingPromise = null;
      }
    }
    })();
    activePlayLoadingPromise = runPromise;
    return runPromise;
  }

  function stopPlaybackInternal(fade = false, markManualStop = true) {
    playSwitchToken++;
    haltedOnMissingLocalRefKey = '';
    if (markManualStop) {
      userManuallyPaused = true;
      userManuallyStoppedSinceBoot = true;
    }
    if (prewarmNextTimer) {
      clearTimeout(prewarmNextTimer);
      prewarmNextTimer = null;
    }
    if (failRetryTimer) {
      clearTimeout(failRetryTimer);
      failRetryTimer = null;
    }
    wantPlaying = false;
    pausedByBackground = false;
    backgroundResumePending = false;
    silentAutoplayPending = false;
    unlockManager.disarmAutoplayUnlock();
    syncBackgroundKeepAliveNode(false);
    clearDeckFade(standbyDeck);
    standbyDeck.releaseBuffer();

    const fadeSec = fade ? (Number(store.getState().settings.crossfadeSec) || 0.6) : 0;
    const deck = activeDeck;
    store.setState({ isPlaying: false }, 'audio:stopped');
    syncWebAudioProgressInterval();
    suppressBrowserMediaSession();

    const finishStop = () => {
      if (markManualStop) {
        deck.pauseDeck();
      } else {
        deck.releaseBuffer();
      }
    };
    if (!deck.isPaused() && fadeSec > 0.05) {
      fadeDeckLevel(deck, deck.baseFadeLevel || targetBgmVolume(), 0, fadeSec, finishStop);
    } else {
      clearDeckFade(deck);
      finishStop();
    }
  }

  function stopPlayback(fade = false) {
    stopPlaybackInternal(fade, true);
  }

  /**
   * 【Bug 2 关键修复】当用户删除了当前正在播放（或当前选中）的曲目时：
   * 绝不误设 `userManuallyStoppedSinceBoot = true`！
   * 若当时处于播放中，自动在剩余可用歌单中平滑续播下一首；若歌单已删空则静默释放并清空 currentTrack。
   */
  async function handleActiveTracksDeleted(deletedTrackIds, opts = {}) {
    const idSet = deletedTrackIds instanceof Set ? deletedTrackIds : new Set(deletedTrackIds || []);
    if (idSet.size === 0) return { affected: false, wasActivelyPlaying: false };
    const stopOnly = Boolean(opts && opts.stopOnly);
    if (stopOnly) {
      idSet.forEach((id) => {
        if (id) activelyDeletingTrackIds.add(String(id));
      });
    } else {
      idSet.forEach((id) => {
        if (id) activelyDeletingTrackIds.delete(String(id));
      });
    }
    markTracksDeletedInSession(idSet);

    const st = store.getState();
    const curMatches = Boolean(st.currentTrack && idSet.has(st.currentTrack.id));
    const activeDeckMatches = Boolean(
      activeDeck &&
        ((activeDeck.trackId && idSet.has(activeDeck.trackId)) ||
          (activeDeck.pendingWaTrackId && idSet.has(activeDeck.pendingWaTrackId)))
    );
    const standbyDeckMatches = Boolean(
      standbyDeck &&
        ((standbyDeck.trackId && idSet.has(standbyDeck.trackId)) ||
          (standbyDeck.pendingWaTrackId && idSet.has(standbyDeck.pendingWaTrackId)))
    );
    const loadingMatches = Boolean(
      playLoadInFlight && activePlayLoadingTrackId && idSet.has(activePlayLoadingTrackId)
    );

    if (!curMatches && !activeDeckMatches && !loadingMatches && standbyDeckMatches) {
      clearDeckFade(standbyDeck);
      standbyDeck.releaseBuffer();
    }

    const preAffected = Boolean(opts && opts.preAffected);
    const liveAffected = Boolean(curMatches || activeDeckMatches || loadingMatches);
    if (!liveAffected && !preAffected) {
      return { affected: false, wasActivelyPlaying: false };
    }

    const livePlaying = Boolean(
      st.isPlaying ||
        wantPlaying ||
        silentAutoplayPending ||
        (activeDeckMatches && activeDeck && !activeDeck.isPaused()) ||
        (standbyDeckMatches && standbyDeck && !standbyDeck.isPaused()) ||
        loadingMatches
    );
    const wasActivelyPlaying = preAffected
      ? Boolean((opts && opts.wasActivelyPlaying) || livePlaying)
      : livePlaying;

    if (liveAffected) {
      playLoadInFlight = false;
      activePlayLoadingTrackId = '';
      activePlayLoadingPromise = null;
      stopPlaybackInternal(false, false);
      store.setState({ currentTrack: null, isPlaying: false }, 'audio:deleted_active_track');
    }

    if (stopOnly) {
      return { affected: true, wasActivelyPlaying };
    }

    const remainingPool = await getEffectivePoolAsync();
    if (!isAlive()) return { affected: true, wasActivelyPlaying };
    const nextCandidate =
      remainingPool.find((t) => t && !idSet.has(t.id) && !isTrackStillDeletedInSession(t.id)) || null;

    store.setState({ currentTrack: nextCandidate, isPlaying: false }, 'audio:deleted_active_track');

    if (wasActivelyPlaying && nextCandidate) {
      await playTrack(nextCandidate, '自动续播下一首', {
        forceReplay: true,
        inPlace: true,
        noCrossfade: true
      });
    }
    return { affected: true, wasActivelyPlaying };
  }

  async function togglePlayPause() {
    const st = store.getState();
    const isCurrentlyActiveOrPending = Boolean(
      wantPlaying ||
        st.isPlaying ||
        silentAutoplayPending ||
        backgroundResumePending ||
        playLoadInFlight ||
        !activeDeck.isPaused() ||
        Boolean(activeDeck.waSource) ||
        Boolean(activeDeck.waPendingAutoStart) ||
        (standbyDeck && (!standbyDeck.isPaused() || standbyDeck.waSource || standbyDeck.waPendingAutoStart))
    );

    if (isCurrentlyActiveOrPending) {
      userManuallyPaused = true;
      userManuallyStoppedSinceBoot = true;
      playSwitchToken++;
      playLoadInFlight = false;
      haltedOnMissingLocalRefKey = '';
      wantPlaying = false;
      pausedByBackground = false;
      backgroundResumePending = false;
      silentAutoplayPending = false;
      if (prewarmNextTimer) {
        clearTimeout(prewarmNextTimer);
        prewarmNextTimer = null;
      }
      if (failRetryTimer) {
        clearTimeout(failRetryTimer);
        failRetryTimer = null;
      }
      unlockManager.disarmAutoplayUnlock();
      syncBackgroundKeepAliveNode(false);
      clearDeckFade(standbyDeck);
      standbyDeck.releaseBuffer();
      clearDeckFade(activeDeck);
      activeDeck.pendingWaUpgradeBuffer = null;
      activeDeck.pendingWaTrackId = '';
      activeDeck.pendingWaSrcLabel = '';
      if (st.currentTrack && activeDeck.trackId && activeDeck.trackId !== st.currentTrack.id) {
        activeDeck.releaseBuffer();
      } else {
        activeDeck.pauseDeck();
      }
      store.setState({ isPlaying: false }, 'audio:paused');
      syncWebAudioProgressInterval();
      suppressBrowserMediaSession();
      return;
    }

    userManuallyPaused = false;
    userManuallyStoppedSinceBoot = false;
    pausedByBackground = false;
    backgroundResumePending = false;
    silentAutoplayPending = false;
    tryResumeSharedAudioContext();
    activeDeck.unlockChannels();
    standbyDeck.unlockChannels();
    if (st.currentTrack && activeDeck.hasLoadedSource() && activeDeck.trackId !== st.currentTrack.id) {
      clearDeckFade(activeDeck);
      activeDeck.releaseBuffer();
    }
    if (isDeckAlignedWithTrack(activeDeck, st.currentTrack)) {
      if (isTrueLocalOriginalLinkTrack(st.currentTrack) && !getPackTavernDiskPath(st.currentTrack)) {
        const liveLocalCheck = await resolvePlayableSource(st.currentTrack, false);
        if (!liveLocalCheck) {
          activeDeck.releaseBuffer();
          if (notify) {
            notify(`⚠️ 本地歌曲「${st.currentTrack.title || '未知曲目'}」本地文件不存在，无法播放`, 'warning');
          }
          await recoverFromTrackPlayFailure(st.currentTrack, { prevTrack: chainOriginPrevTrack });
          return;
        }
      }
      wantPlaying = true;
      try {
        const dur = activeDeck.getDuration();
        if (activeDeck.isEnded() || (dur > 0.5 && activeDeck.getCurrentTime() >= dur - 0.15)) {
          activeDeck.seekTo(getTrackStartSec(st.currentTrack));
        }
        activeDeck.setLevel(targetBgmVolume());
        await activeDeck.playDeck();
        if (!isAlive()) {
          hardSilenceAllDecks();
          return;
        }
        activeDeck.unlocked = true;
        unlockManager.disarmAutoplayUnlock();
        if (activeDeck.mode === 'webaudio' && typeof unlockManager.syncAudioContextRunningState === 'function' && sharedAudioCtx && sharedAudioCtx.state === 'running') {
          unlockManager.syncAudioContextRunningState('running', false);
        }
        store.setState({ isPlaying: true }, 'audio:resumed');
        if (isUrlOriginTrack(st.currentTrack)) ensureActiveUrlTrackCacheRecorded(st.currentTrack);
        syncWebAudioProgressInterval();
        suppressBrowserMediaSession();
        return;
      } catch (e) {
        if ((e && e.name === 'NotSupportedError') || activeDeck.hasError()) {
          await recoverFromTrackPlayFailure(st.currentTrack, { prevTrack: chainOriginPrevTrack });
          return;
        }
      }
    } else if (st.currentTrack && activeDeck.hasError()) {
      await recoverFromTrackPlayFailure(st.currentTrack, { prevTrack: chainOriginPrevTrack });
      return;
    }

    const list = await getEffectivePoolAsync();
    if (list.length === 0) {
      if (onOpenEmptyLibrary) onOpenEmptyLibrary();
      if (notify) notify('当前曲库还没有音乐，点击「本地导入」或「URL导入」添加几首吧！', 'info');
      return;
    }
    failedTrackIdsInChain.clear();
    consecutiveLoadFailures = 0;
    const curInList = st.currentTrack ? list.find((t) => t && t.id === st.currentTrack.id) : null;
    const def = curInList || list.find((t) => t.isDefault) || list[0];
    await playTrack(def, '开始播放', { forceReplay: true, _forceFreshLoad: Boolean(curInList) });
  }

  async function playNextTrack(manual = true) {
    if (!manual && userManuallyPaused) return;
    if (manual) {
      userManuallyPaused = false;
      userManuallyStoppedSinceBoot = false;
      tryResumeSharedAudioContext();
      activeDeck.unlockChannels();
      standbyDeck.unlockChannels();
    }
    const fullPool = await getEffectivePoolAsync();
    const target = pickNextTrackFromPool(fullPool, manual, false);
    if (!target) return;
    const loopMode = store.getState().settings.loopMode;
    const reason =
      loopMode === 'shuffle'
        ? (manual ? '随机切歌' : '随机续播')
        : (manual ? '手动切歌' : '列表连播');
    await playTrack(target, reason, {
      forceReplay: true,
      manualSwitch: Boolean(manual),
      noCrossfade: Boolean(manual),
      inPlace: Boolean(manual) || isDocHidden()
    });
  }

  async function playPreviousTrack(manual = true) {
    if (!manual && userManuallyPaused) return;
    if (manual) {
      userManuallyPaused = false;
      userManuallyStoppedSinceBoot = false;
      tryResumeSharedAudioContext();
      activeDeck.unlockChannels();
      standbyDeck.unlockChannels();
    }
    const fullPool = await getEffectivePoolAsync();
    const target = pickNextTrackFromPool(fullPool, Boolean(manual), true);
    if (!target) return;
    await playTrack(target, manual ? '上一首' : '自动回退上一首', {
      forceReplay: true,
      isStepBack: true,
      manualSwitch: Boolean(manual),
      noCrossfade: Boolean(manual),
      inPlace: Boolean(manual) || isDocHidden()
    });
  }

  async function cycleLoopMode() {
    const curMode = store.getState().settings.loopMode;
    const curIdx = LOOP_MODE_ORDER.indexOf(curMode);
    const nextMode = LOOP_MODE_ORDER[(curIdx + 1) % LOOP_MODE_ORDER.length];
    store.updateSettings({ loopMode: nextMode }, 'audio:loop_mode');
    activeDeck.syncHardwareLoopMode();
    if (onSaveSettings) await onSaveSettings();
    if (notify && LOOP_META[nextMode]) {
      notify(`已切换为：${LOOP_META[nextMode].label}`, 'info');
    }
  }

  function seekToRatio(ratio) {
    const dur = activeDeck.getDuration();
    if (!(dur > 0)) return;
    const clampedRatio = Math.max(0, Math.min(1, Number(ratio) || 0));
    activeDeck.seekTo(dur * clampedRatio);
    emitProgressTick();
  }

  function applyVolumeAndMute() {
    const vol = targetBgmVolume();
    activeDeck.setLevel(vol);
    standbyDeck.applyEffectiveVolume();
  }

  function markInAppFilePickerOpened() {
    lastInAppPickerAt = Date.now();
  }

  function stopLoopWatchdog() {
    if (loopWatchdogTimer) {
      clearInterval(loopWatchdogTimer);
      loopWatchdogTimer = null;
    }
    watchdogFrozenTicks = 0;
  }

  /**
   * 切入后台瞬间主动瘦身释放全部非在播空闲内存（防 Android OriginOS / MIUI / iOS 因后台标签页 RAM 偏高杀进程重载「酒馆初始化中」）：
   * - 清空 webAudioBufferLru 中全部历史已解码浮点 PCM 缓存（单首即可释放 50~100MB 原生堆内存，仅 activeDeck 持有当前在播曲目，不影响当前播放）；
   * - 释放副卡座 standbyDeck 与临时原始 Blob 引用，取消下一首预解码定时器。
   */
  function shedIdleAudioMemoryOnBackground() {
    if (prewarmNextTimer) {
      clearTimeout(prewarmNextTimer);
      prewarmNextTimer = null;
    }
    const st = store.getState();
    if (st.currentTrack && isUrlOriginTrack(st.currentTrack)) {
      ensureActiveUrlTrackCacheRecorded(st.currentTrack);
    }
    if (activeDeck) {
      activeDeck.waRawBlob = null;
      if (activeDeck.mode === 'webaudio') {
        activeDeck.pendingWaUpgradeBuffer = null;
        activeDeck.pendingWaSrcLabel = '';
        activeDeck.pendingWaTrackId = '';
      }
    }
    if (standbyDeck && standbyDeck !== activeDeck) {
      clearDeckFade(standbyDeck);
      standbyDeck.releaseBuffer();
    }
    webAudioBufferLru.clear();
  }

  function mountBackgroundVisibilityMonitor() {
    if (unhookBgVisibility) return;
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    if (!doc) return;
    let lastForegroundHandledAt = 0;

    const clearVisTimers = () => {
      visProbeTimers.forEach((tid) => clearTimeout(tid));
      visProbeTimers = [];
    };

    const handleHidden = () => {
      clearVisTimers();
      syncWebAudioProgressInterval();
      // 切入后台立即停掉 2.5s 循环看门狗定时器，实现后台 0 JS 轮询唤醒，让手机浏览器将标签页安全冻结在内存中而非杀进程刷新！
      stopLoopWatchdog();
      if (Date.now() - lastInAppPickerAt < 2500) return;

      shedIdleAudioMemoryOnBackground();

      const st = store.getState();
      if (!st.settings.pauseOnBackground) {
        if ((st.isPlaying || wantPlaying) && activeDeck && activeDeck.mode === 'webaudio') {
          syncBackgroundKeepAliveNode(true);
        }
        return;
      }
      if ((st.isPlaying || wantPlaying) && !activeDeck.isPaused()) {
        pausedByBackground = true;
        syncBackgroundKeepAliveNode(false);
        wantPlaying = false;
        clearDeckFade(activeDeck);
        clearDeckFade(standbyDeck);
        activeDeck.pauseDeck();
        standbyDeck.pauseDeck();
        store.setState({ isPlaying: false }, 'audio:bg_paused');
        syncWebAudioProgressInterval();
        suppressBrowserMediaSession();
      }
    };

    const handleVisible = () => {
      if (doc.hidden || !isAlive()) return;
      const nowTs = Date.now();
      const isBurstDup = nowTs - lastForegroundHandledAt < 280;
      lastForegroundHandledAt = nowTs;

      syncBackgroundKeepAliveNode(false);
      if (!loopWatchdogTimer) {
        mountLoopWatchdog();
      }
      syncWebAudioProgressInterval();

      const st = store.getState();
      if (!isBurstDup) {
        const hasAnyNonUrlTrack =
          Array.isArray(st.allTracksCache) && st.allTracksCache.some((t) => t && !isUrlOriginTrack(t));
        if (hasAnyNonUrlTrack) {
          diskStore.probeAllLocalTracksAvailability(st.allTracksCache).then((changed) => {
            if (changed && isAlive()) eventBus.emit('library:local_availability_changed');
          }).catch(() => {});
          clearVisTimers();
          if (st.modalOpen || Date.now() - lastInAppPickerAt < 8000) {
            visProbeTimers = [1100].map((delayMs) =>
              setTimeout(() => {
                if (isAlive() && !doc.hidden) {
                  diskStore.probeAllLocalTracksAvailability(store.getState().allTracksCache).then((changed) => {
                    if (changed && isAlive()) eventBus.emit('library:local_availability_changed');
                  }).catch(() => {});
                }
              }, delayMs)
            );
          }
        }
      }

      if (userManuallyPaused) {
        pausedByBackground = false;
        backgroundResumePending = false;
        return;
      }

      const ctxWasSuspendedInBg =
        typeof activeDeck.isContextSuspended === 'function' && activeDeck.isContextSuspended();

      if (
        (backgroundResumePending || (wantPlaying && (activeDeck.isPaused() || ctxWasSuspendedInBg))) &&
        !st.settings.pauseOnBackground &&
        isDeckAlignedWithTrack(activeDeck, st.currentTrack)
      ) {
        backgroundResumePending = false;
        wantPlaying = true;
        activeDeck.setLevel(targetBgmVolume());
        activeDeck.playDeck().then(() => {
          if (!isAlive()) {
            hardSilenceAllDecks();
            return;
          }
          silentAutoplayPending = false;
          unlockManager.disarmAutoplayUnlock();
          store.setState({ isPlaying: true }, 'audio:bg_resumed');
          syncWebAudioProgressInterval();
          suppressBrowserMediaSession();
        }).catch(() => {
          backgroundResumePending = true;
          silentAutoplayPending = true;
          store.setState({ isPlaying: false }, 'audio:bg_await_unlock');
          unlockManager.armAutoplayUnlock();
        });
        return;
      }

      if (wantPlaying || pausedByBackground || backgroundResumePending || silentAutoplayPending) {
        tryResumeSharedAudioContext();
      }

      if (!pausedByBackground) return;
      pausedByBackground = false;
      if (!st.settings.pauseOnBackground) return;
      if (isDeckAlignedWithTrack(activeDeck, st.currentTrack)) {
        wantPlaying = true;
        activeDeck.setLevel(targetBgmVolume());
        activeDeck.playDeck().then(() => {
          if (!isAlive()) {
            hardSilenceAllDecks();
            return;
          }
          store.setState({ isPlaying: true }, 'audio:fg_resumed');
          syncWebAudioProgressInterval();
          suppressBrowserMediaSession();
        }).catch(() => {
          store.setState({ isPlaying: false }, 'audio:fg_await_unlock');
          unlockManager.armAutoplayUnlock();
        });
      }
    };

    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    const onVisChange = () => {
      if (doc.hidden) handleHidden();
      else handleVisible();
    };
    const onWinForeground = () => {
      if (!doc.hidden) handleVisible();
    };
    const onPageHide = () => {
      clearVisTimers();
      stopLoopWatchdog();
      syncBackgroundKeepAliveNode(false);
      const stNow = store.getState();
      if (stNow.isPlaying || wantPlaying || !activeDeck.isPaused() || (standbyDeck && !standbyDeck.isPaused())) {
        pausedByBackground = true;
        wantPlaying = false;
        clearDeckFade(activeDeck);
        clearDeckFade(standbyDeck);
        activeDeck.pauseDeck();
        if (standbyDeck) standbyDeck.releaseBuffer();
        if (sharedAudioCtx && sharedAudioCtx.state === 'running' && typeof sharedAudioCtx.suspend === 'function') {
          try { sharedAudioCtx.suspend(); } catch (_) {}
        }
        store.setState({ isPlaying: false }, 'audio:pagehide_paused');
        syncWebAudioProgressInterval();
        suppressBrowserMediaSession();
      }
    };
    doc.addEventListener('visibilitychange', onVisChange);
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('focus', onWinForeground);
      win.addEventListener('pageshow', onWinForeground);
      win.addEventListener('pagehide', onPageHide);
    }
    unhookBgVisibility = () => {
      clearVisTimers();
      doc.removeEventListener('visibilitychange', onVisChange);
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('focus', onWinForeground);
        win.removeEventListener('pageshow', onWinForeground);
        win.removeEventListener('pagehide', onPageHide);
      }
    };
  }

  function mountLoopWatchdog() {
    if (loopWatchdogTimer) clearInterval(loopWatchdogTimer);
    if (isDocHidden()) return;
    loopWatchdogTimer = setInterval(() => {
      if (!isAlive()) return;
      if (isDocHidden()) {
        stopLoopWatchdog();
        return;
      }
      if (!sharedAudioCtx || sharedAudioCtx.state !== 'running' || unlockManager.isArmed()) {
        unlockManager.bindIframeUnlockTargets();
      }
      if (onCheckSilentCharacterDrift) {
        onCheckSilentCharacterDrift();
      }

      if (standbyDeck && standbyDeck !== activeDeck && !standbyDeck.fadeTimer && !standbyDeck.isPaused()) {
        standbyDeck.releaseBuffer();
      }
      const st = store.getState();
      if (userManuallyPaused) {
        if (!activeDeck.isPaused()) activeDeck.pauseDeck();
        if (standbyDeck && !standbyDeck.isPaused()) standbyDeck.releaseBuffer();
        if (st.isPlaying) {
          store.setState({ isPlaying: false }, 'audio:watchdog_respect_manual_pause');
          syncWebAudioProgressInterval();
        }
        watchdogFrozenTicks = 0;
        return;
      }
      if (!activeDeck || !activeDeck.hasLoadedSource()) {
        if (!wantPlaying && st.isPlaying) {
          store.setState({ isPlaying: false }, 'audio:watchdog_sync_stop');
          syncWebAudioProgressInterval();
        }
        return;
      }

      if (
        silentAutoplayPending &&
        wantPlaying &&
        !pausedByBackground &&
        st.currentTrack &&
        sharedAudioCtx &&
        sharedAudioCtx.state === 'running'
      ) {
        silentAutoplayPending = false;
        activeDeck.setLevel(targetBgmVolume());
        activeDeck.playDeck().then(() => {
          if (!isAlive()) {
            hardSilenceAllDecks();
            return;
          }
          activeDeck.unlocked = true;
          store.setState({ isPlaying: true }, 'audio:watchdog_unlocked');
          syncWebAudioProgressInterval();
          suppressBrowserMediaSession();
        }).catch(() => {
          silentAutoplayPending = true;
          unlockManager.armAutoplayUnlock();
        });
        return;
      }

      if (!wantPlaying || pausedByBackground || silentAutoplayPending || backgroundResumePending) {
        if (activeDeck.isPaused() && st.isPlaying) {
          store.setState({ isPlaying: false }, 'audio:watchdog_paused');
          syncWebAudioProgressInterval();
        }
        watchdogFrozenTicks = 0;
        return;
      }

      if (!st.currentTrack) return;
      if (activeDeck.trackId && activeDeck.trackId !== st.currentTrack.id) {
        if (!playLoadInFlight) {
          clearDeckFade(activeDeck);
          activeDeck.releaseBuffer();
          if (st.isPlaying) {
            store.setState({ isPlaying: false }, 'audio:watchdog_release_misaligned');
            syncWebAudioProgressInterval();
          }
        }
        return;
      }

      if (activeDeck.mode === 'webaudio') {
        checkWebAudioLoopAndUrlCache(st);
        if (sharedAudioCtx && (sharedAudioCtx.state === 'suspended' || sharedAudioCtx.state === 'interrupted')) {
          tryResumeSharedAudioContext();
        }
        if (activeDeck.isEnded()) {
          watchdogFrozenTicks = 0;
          handleTrackEnded();
          return;
        }
        if (activeDeck.isPaused()) {
          watchdogFrozenTicks = 0;
          activeDeck.setLevel(targetBgmVolume());
          activeDeck.playDeck().then(() => {
            if (!isAlive()) return;
            store.setState({ isPlaying: true }, 'audio:watchdog_wa_resume');
            syncWebAudioProgressInterval();
          }).catch(() => {});
        } else if (!st.isPlaying) {
          store.setState({ isPlaying: true }, 'audio:watchdog_wa_sync');
          syncWebAudioProgressInterval();
        }
        return;
      }

      const a = activeDeck.audio;
      if (!a) return;
      if (a.ended || (Number.isFinite(a.duration) && a.duration > 0.5 && a.currentTime >= a.duration - 0.08 && a.paused)) {
        watchdogFrozenTicks = 0;
        handleTrackEnded();
        return;
      }
      if (a.paused) {
        watchdogFrozenTicks = 0;
        try {
          activeDeck.setLevel(targetBgmVolume());
          const wp = a.play();
          if (wp && typeof wp.then === 'function') {
            wp.then(() => {
              if (!isAlive()) return;
              store.setState({ isPlaying: true }, 'audio:watchdog_html5_resume');
              suppressBrowserMediaSession();
            }).catch((err) => {
              if (!isAlive()) return;
              if ((err && err.name === 'NotSupportedError') || a.error) {
                recoverFromTrackPlayFailure(st.currentTrack, { prevTrack: chainOriginPrevTrack, inPlace: true });
                return;
              }
              store.setState({ isPlaying: false }, 'audio:watchdog_html5_blocked');
              if (isDocHidden()) backgroundResumePending = true;
              else {
                silentAutoplayPending = true;
                unlockManager.armAutoplayUnlock();
              }
            });
          }
        } catch (_) {
          store.setState({ isPlaying: false }, 'audio:watchdog_html5_err');
        }
        return;
      }

      const ct = Number(a.currentTime) || 0;
      if (Math.abs(ct - watchdogLastCurTime) > 0.04) {
        watchdogLastCurTime = ct;
        watchdogFrozenTicks = 0;
        if (!st.isPlaying) store.setState({ isPlaying: true }, 'audio:watchdog_html5_sync');
      } else {
        watchdogFrozenTicks++;
        if (watchdogFrozenTicks === 2) {
          try {
            a.currentTime = ct > 0.2 ? ct : getTrackStartSec(st.currentTrack);
            const np = a.play();
            if (np && typeof np.catch === 'function') np.catch(() => {});
          } catch (_) {}
        } else if (watchdogFrozenTicks >= 4) {
          watchdogFrozenTicks = 0;
          playTrack(st.currentTrack, '', {
            forceReplay: true,
            inPlace: true,
            _forceFreshLoad: true,
            skipPlayCount: true,
            skipFloorRecord: true
          });
        }
      }
    }, 2500);
  }

  function mount() {
    ensureCorsStreamHostsLoaded().catch(() => {});
    setExternalMediaActiveChecker(() => Boolean(store.getState().isTtsSpeaking));
    suppressBrowserMediaSession();
    unlockManager.mountGlobalUnlockListener(
      () => Boolean(!userManuallyPaused && (silentAutoplayPending || wantPlaying) && !pausedByBackground)
    );
    mountBackgroundVisibilityMonitor();
    ttsDucking.mount();
    mountLoopWatchdog();
    lastObservedModalOpen = Boolean(store.getState().modalOpen);
    if (typeof store.subscribe === 'function' && !unsubStoreModal) {
      unsubStoreModal = store.subscribe((nextState) => {
        const nextOpen = Boolean(nextState && nextState.modalOpen);
        if (nextOpen !== lastObservedModalOpen) {
          lastObservedModalOpen = nextOpen;
          syncWebAudioProgressInterval();
          if (nextOpen && nextState && nextState.isPlaying) {
            emitProgressTick();
          }
        }
      });
    }
  }

  function destroy() {
    if (isDestroyed) return;
    isDestroyed = true;
    playSwitchToken++;
    if (unsubStoreModal) {
      try { unsubStoreModal(); } catch (_) {}
      unsubStoreModal = null;
    }
    if (loopWatchdogTimer) {
      clearInterval(loopWatchdogTimer);
      loopWatchdogTimer = null;
    }
    if (prewarmNextTimer) {
      clearTimeout(prewarmNextTimer);
      prewarmNextTimer = null;
    }
    if (failRetryTimer) {
      clearTimeout(failRetryTimer);
      failRetryTimer = null;
    }
    if (webAudioProgressTimer) {
      clearInterval(webAudioProgressTimer);
      webAudioProgressTimer = null;
    }
    if (unhookBgVisibility) {
      unhookBgVisibility();
      unhookBgVisibility = null;
    }
    unlockManager.destroy();
    ttsDucking.destroy();
    hardSilenceAllDecks();
    setExternalMediaActiveChecker(null);
    restoreBrowserMediaSession();
    webAudioBufferLru.clear();
    sessionCorsStreamOnlyUrls.clear();
    sessionCorsStreamOnlyHosts.clear();
    corsStreamHostsLoaded = false;
    corsStreamHostsLoadPromise = null;
    completedUrlLoadsInSession.clear();
    deletedTrackIdsInSession.clear();
    activelyDeletingTrackIds.clear();
    activePlayLoadingTrackId = '';
    activeUrlLoadSessions.forEach((sess) => {
      clearSessionTimers(sess);
      if (sess.cancelSilentProbe) {
        try { sess.cancelSilentProbe(); } catch (_) {}
      }
    });
    activeUrlLoadSessions.clear();
    if (sharedAudioCtx) {
      try {
        if (typeof sharedAudioCtx.suspend === 'function') sharedAudioCtx.suspend();
      } catch (_) {}
      try { sharedAudioCtx.close(); } catch (_) {}
      sharedAudioCtx = null;
    }
  }

  return {
    mount,
    destroy,
    playTrack,
    stopPlayback,
    stopPlaybackInternal,
    handleActiveTracksDeleted,
    togglePlayPause,
    playNextTrack,
    playPreviousTrack,
    cycleLoopMode,
    seekToRatio,
    applyVolumeAndMute,
    evictWebAudioCacheForTrackOrUrls,
    getMemoryStats,
    tryResumeSharedAudioContext,
    recomputeTtsDucking: () => ttsDucking.recomputeTtsDuckingState(),
    bindIframeUnlockTargets: () => unlockManager.bindIframeUnlockTargets(),
    markInAppFilePickerOpened,
    getActiveDeck: () => activeDeck,
    getStandbyDeck: () => standbyDeck,
    getCurrentTime: () => (activeDeck ? activeDeck.getCurrentTime() : 0),
    getDuration: () => (activeDeck ? activeDeck.getDuration() : 0),
    isPlayLoadInFlight: () => playLoadInFlight,
    isTrackActivelyLoadingForPlay: (trackId) =>
      Boolean(playLoadInFlight && activePlayLoadingTrackId && trackId && activePlayLoadingTrackId === trackId),
    getTrackUrlLoadProgress: (trackId) =>
      Number((store && store.getState().urlLoadingProgress && store.getState().urlLoadingProgress[trackId]) || 0),
    prefetchImportedUrlTracks,
    isSilentAutoplayPending: () => silentAutoplayPending,
    isWantPlaying: () => wantPlaying,
    isUserManuallyPaused: () => userManuallyPaused,
    hasUserManuallyStoppedSinceBoot: () => userManuallyStoppedSinceBoot,
    setStartupCharAutoplaySettled: (val) => { startupCharAutoplaySettled = Boolean(val); }
  };
}
