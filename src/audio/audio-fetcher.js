/**
 * @module src/audio/audio-fetcher
 * @layer Audio Engine (Layer 3A)
 * @responsibility 三阶段安全音频二进制拉取器（直连无凭证 -> 酒馆同源 /proxy/ -> 非签名公开链接 CORS 中继单分支独立取消与全流超时竞速）与作者打包 HTTPS 自动升级实测器
 * @dependencies ../core/constants.js, ../core/logger.js, ../core/utils.js, ../security/url-policy-guard.js, ../security/audio-content-validator.js
 * @publicExports createAudioFetcher
 */

import { MAX_IMPORT_AUDIO_BYTES } from '../core/constants.js?v=1.2.18';
import { makeSecurityBlockError, isFatalSecurityFetchError } from '../core/logger.js?v=1.2.18';
import { guessExtFromMimeOrName } from '../core/utils.js?v=1.2.18';
import {
  inspectPublicHttpUrlSecurity,
  isValidAudioUrl,
  classifyCardShareAudioUrl,
  isTrustedPublicCardAudioUrl,
  hasSensitiveUrlCredentialsOrSignature
} from '../security/url-policy-guard.js?v=1.2.18';
import {
  REJECTED_NON_AUDIO_MIME_RE,
  readResponseArrayBufferWithCap,
  looksLikeValidAudioArrayBuffer
} from '../security/audio-content-validator.js?v=1.2.18';

export function createAudioFetcher(opts = {}) {
  const store = opts.store || null;
  const isThirdPartyCorsRelayAllowedFn =
    typeof opts.isThirdPartyCorsRelayAllowed === 'function' ? opts.isThirdPartyCorsRelayAllowed : null;
  const fetchFn = typeof opts.fetchFn === 'function'
    ? opts.fetchFn
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  let urlCacheManager = opts.urlCacheManager || null;

  function setUrlCacheManager(mgr) {
    urlCacheManager = mgr || null;
  }

  const activeControllers = new Set();
  const inFlightUrlFetches = new Map();
  const cfgRelayHeaderTimeoutMs = Number(opts.relayHeaderTimeoutMs) > 0 ? Number(opts.relayHeaderTimeoutMs) : 10000;
  const cfgRelayIdleTimeoutMs = Number(opts.relayStreamIdleTimeoutMs) > 0 ? Number(opts.relayStreamIdleTimeoutMs) : 20000;
  const cfgRelayHardTimeoutMs = Number(opts.relayMaxHardTimeoutMs) > 0 ? Number(opts.relayMaxHardTimeoutMs) : 120000;

  // 官方第一方原生 CORS 镜像直连地址转换（Archive.org 官方 cors.archive.org 与 Freesound 官方 cdn.freesound.org）
  function buildOfficialFirstPartyCorsMirrorUrl(normUrl) {
    const iaMatch = String(normUrl || '').match(/^https?:\/\/archive\.org\/download\/([^?#]+)(\?[^#]*)?$/i);
    if (iaMatch && iaMatch[1]) {
      return `https://cors.archive.org/cors/${iaMatch[1]}${iaMatch[2] || ''}`;
    }
    const fsMatch = String(normUrl || '').match(/^https?:\/\/(?:www\.)?freesound\.org\/data\/previews\/([^?#]+)(\?[^#]*)?$/i);
    if (fsMatch && fsMatch[1]) {
      return `https://cdn.freesound.org/previews/${fsMatch[1]}${fsMatch[2] || ''}`;
    }
    return '';
  }

  async function fetchWithTimeout(url, fetchOpts = {}, timeoutMs = 15000) {
    if (!fetchFn) throw new Error('当前运行环境不支持 fetch');
    const ms = Math.max(500, Number(timeoutMs) || 15000);
    const AbortCtor = typeof globalThis.AbortController === 'function' ? globalThis.AbortController : null;
    const ctrl = AbortCtor ? new AbortCtor() : null;
    let timedOut = false;
    let timer = null;
    let fallbackTimer = null;
    if (ctrl) activeControllers.add(ctrl);

    try {
      const mergedOpts = Object.assign({}, fetchOpts);
      if (ctrl && !mergedOpts.signal) mergedOpts.signal = ctrl.signal;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          if (ctrl) {
            try { ctrl.abort(); } catch (_) {}
          }
        }, ms);
        fallbackTimer = setTimeout(() => {
          timedOut = true;
          const err = new Error('timeout');
          err.isTimeout = true;
          reject(err);
        }, ms + 60);
      });
      return await Promise.race([fetchFn(url, mergedOpts), timeoutPromise]);
    } catch (err) {
      if (timedOut || (err && (err.name === 'AbortError' || err.isTimeout))) {
        const te = new Error('网络请求超时');
        te.isTimeout = true;
        throw te;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (ctrl) activeControllers.delete(ctrl);
    }
  }

  /**
   * 三阶段安全拉取外部音频二进制：
   * - Stage 0：IndexedDB URL 离线缓存瞬时命中（仅在 URL 安全与白名单校验全部通过后才允许读取）
   * - Stage 1：浏览器无凭证直连（`credentials: 'omit', referrerPolicy: 'no-referrer'`），并严格校验 301/302 落地 `resp.url`
   * - Stage 2：酒馆本地同源 `/proxy/`
   * - Stage 3：公开 HTTPS CORS 中继 —— 【安全与流量硬约束】私有签名链接严禁进入；每分支独立全流超时且任一有效音频胜出后立即 abort 其余慢分支！
   */
  async function fetchExternalAudioBlobWithFallback(
    normUrl,
    _trackId = '',
    maxBytes = MAX_IMPORT_AUDIO_BYTES,
    requireTrustedCardHost = false,
    onProgress = null
  ) {
    if (!isValidAudioUrl(normUrl, false)) {
      const baseSec = inspectPublicHttpUrlSecurity(normUrl, { requireHttps443: false, rejectWebpages: true });
      throw makeSecurityBlockError(baseSec.reason || '不允许访问非公网、网页或非 HTTP(S) 音频地址');
    }

    let initCardCls = null;
    if (requireTrustedCardHost) {
      initCardCls = classifyCardShareAudioUrl(normUrl);
      if (!initCardCls.allowedNow) {
        throw makeSecurityBlockError(initCardCls.reason || '随卡外链域名不在已验证公共音频平台白名单内');
      }
    }

    // Stage 0: 本地已缓存的已验证音频二进制
    if (urlCacheManager) {
      const cachedBlob = await urlCacheManager.readCachedUrlAudioBlob(normUrl);
      if (cachedBlob) return cachedBlob;
    }

    const dedupKey = `${normUrl}::${requireTrustedCardHost ? 'card' : 'user'}::${Number(maxBytes) || 0}`;
    const existingFlight = inFlightUrlFetches.get(dedupKey);
    if (existingFlight) {
      if (typeof onProgress === 'function') {
        existingFlight.listeners.add(onProgress);
        if (existingFlight.lastPct > 0) {
          try { onProgress(existingFlight.lastPct); } catch (_) {}
        }
      }
      return existingFlight.promise;
    }

    const flightEntry = {
      lastPct: 0,
      listeners: new Set(),
      promise: null
    };
    if (typeof onProgress === 'function') {
      flightEntry.listeners.add(onProgress);
    }
    const emitNetworkPct = (rawPct) => {
      const clamped = Math.max(1, Math.min(90, Math.round(Number(rawPct) || 1)));
      if (clamped <= flightEntry.lastPct) return;
      flightEntry.lastPct = clamped;
      flightEntry.listeners.forEach((fn) => {
        try { fn(clamped); } catch (_) {}
      });
    };
    const calcStageBytePct = (minP, maxP, loadedBytes, totalBytes) => {
      const span = Math.max(1, maxP - minP);
      if (totalBytes > 0) {
        return minP + Math.round(Math.min(1, loadedBytes / totalBytes) * span);
      }
      return minP + Math.round(span * (1 - Math.exp(-Math.max(0, loadedBytes) / (3.6 * 1024 * 1024))));
    };

    const runNetworkFetchStages = async () => {
      emitNetworkPct(1);

    const validateFinalTargetUrl = (finalUrl) => {
      if (!finalUrl) return;
      let allowAuditedCdnHttp = false;
      if (requireTrustedCardHost && initCardCls && initCardCls.allowAuditedHttpRedirectHosts) {
        const baseFinal = inspectPublicHttpUrlSecurity(finalUrl, { requireHttps443: false, rejectWebpages: true });
        if (
          baseFinal.ok &&
          baseFinal.parsed &&
          baseFinal.parsed.protocol === 'http:' &&
          (!baseFinal.parsed.port || baseFinal.parsed.port === '80') &&
          initCardCls.allowAuditedHttpRedirectHosts.test(baseFinal.host)
        ) {
          allowAuditedCdnHttp = true;
        }
      }
      const finalSec = inspectPublicHttpUrlSecurity(finalUrl, {
        requireHttps443: Boolean(requireTrustedCardHost && !allowAuditedCdnHttp),
        rejectWebpages: true
      });
      if (!finalSec.ok) {
        throw makeSecurityBlockError(`外链重定向到了不安全或非音频地址：${finalSec.reason || '已拦截'}`);
      }
      if (requireTrustedCardHost && !allowAuditedCdnHttp) {
        const finalCls = classifyCardShareAudioUrl(finalUrl);
        if (!finalCls.allowedNow) {
          throw makeSecurityBlockError(`随卡外链重定向到了非白名单域名（${finalCls.host || '未知域名'}），已自动阻断`);
        }
      }
    };

    const extractValidatedBlob = async (
      resp,
      checkRedirectHost,
      stageMinPct = 8,
      stageMaxPct = 88,
      onChunkHeartbeat = null,
      idleTimeoutMs = 24000
    ) => {
      if (!resp || !resp.ok) return null;
      if (resp.type === 'opaque' || resp.type === 'opaqueredirect') return null;
      if (checkRedirectHost && resp.url) {
        validateFinalTargetUrl(resp.url);
      }
      if (resp.headers && typeof resp.headers.get === 'function') {
        const proxyFinalUrl = resp.headers.get('x-final-url') || resp.headers.get('x-redirected-url');
        if (proxyFinalUrl && /^https?:\/\//i.test(proxyFinalUrl.trim())) {
          validateFinalTargetUrl(proxyFinalUrl.trim());
        }
      }
      const ctype = String((resp.headers && resp.headers.get && resp.headers.get('content-type')) || '').trim();
      if (ctype && REJECTED_NON_AUDIO_MIME_RE.test(ctype)) {
        sawNonAudioPayload = true;
        return null;
      }
      const clen = Number(resp.headers && resp.headers.get && resp.headers.get('content-length')) || 0;
      if (maxBytes && clen > maxBytes) throw new Error('too_large');
      emitNetworkPct(stageMinPct);
      const ab = await readResponseArrayBufferWithCap(
        resp,
        maxBytes,
        (loadedBytes) => {
          if (typeof onChunkHeartbeat === 'function') {
            try { onChunkHeartbeat(loadedBytes); } catch (_) {}
          }
          emitNetworkPct(calcStageBytePct(stageMinPct, stageMaxPct, loadedBytes, clen));
        },
        { idleTimeoutMs }
      );
      if (!ab || ab.byteLength < 128) return null;
      if (!looksLikeValidAudioArrayBuffer(ab)) {
        sawNonAudioPayload = true;
        return null;
      }
      emitNetworkPct(Math.max(stageMaxPct, 90));
      const cleanMime =
        (/^audio\//i.test(ctype) ? ctype.split(';')[0].trim() : '') ||
        `audio/${guessExtFromMimeOrName('', normUrl) === 'ogg' ? 'ogg' : 'mpeg'}`;
      return new Blob([ab], { type: cleanMime });
    };

    // Stage 1: 无凭证直连拉取
    let explicitNotFound = false;
    let sawHttpAuthOrForbidden = false;
    let sawNonAudioPayload = false;
    let sawNetworkTimeout = false;
    emitNetworkPct(3);
    try {
      const resp = await fetchWithTimeout(
        normUrl,
        { redirect: 'follow', referrerPolicy: 'no-referrer', credentials: 'omit' },
        24000
      );
      if (resp && (resp.status === 404 || resp.status === 410)) {
        explicitNotFound = true;
      } else {
        if (resp && (resp.status === 401 || resp.status === 403)) {
          sawHttpAuthOrForbidden = true;
        }
        const b1 = await extractValidatedBlob(resp, true, 8, 88, null, 24000);
        if (b1) {
          if (urlCacheManager) await urlCacheManager.writeCachedUrlAudioBlob(normUrl, b1, b1.type);
          return b1;
        }
      }
    } catch (e) {
      if (isFatalSecurityFetchError(e)) throw e;
      if (e && e.isTimeout) sawNetworkTimeout = true;
      if (e && e.message === 'too_large') {
        e.hardNonPlayable = true;
        throw e;
      }
    }
    if (explicitNotFound) {
      const nfErr = new Error('音频外链已失效 (404)');
      nfErr.hardNonPlayable = true;
      throw nfErr;
    }

    // Stage 1b: Archive.org / Freesound 官方第一方原生 CORS 镜像直连（无需经过第三方代理，支持 15MB+ 长录音无损满速下载）
    const officialMirrorUrl = buildOfficialFirstPartyCorsMirrorUrl(normUrl);
    if (officialMirrorUrl) {
      try {
        const mResp = await fetchWithTimeout(
          officialMirrorUrl,
          { redirect: 'follow', referrerPolicy: 'no-referrer', credentials: 'omit' },
          24000
        );
        if (mResp && (mResp.status === 404 || mResp.status === 410)) {
          explicitNotFound = true;
        } else {
          const bm = await extractValidatedBlob(mResp, true, 10, 88, null, 24000);
          if (bm) {
            if (urlCacheManager) await urlCacheManager.writeCachedUrlAudioBlob(normUrl, bm, bm.type);
            return bm;
          }
        }
      } catch (me) {
        if (isFatalSecurityFetchError(me)) throw me;
        if (me && me.message === 'too_large') {
          me.hardNonPlayable = true;
          throw me;
        }
      }
      if (explicitNotFound) {
        const nfErr2 = new Error('音频外链已失效 (404)');
        nfErr2.hardNonPlayable = true;
        throw nfErr2;
      }
    }

    // Stage 2: 酒馆本地同源 /proxy/
    emitNetworkPct(14);
    try {
      const pResp = await fetchWithTimeout(
        `/proxy/${encodeURIComponent(normUrl)}`,
        { redirect: 'follow', credentials: 'same-origin' },
        20000
      );
      const b2 = await extractValidatedBlob(pResp, false, 18, 88);
      if (b2) {
        if (urlCacheManager) await urlCacheManager.writeCachedUrlAudioBlob(normUrl, b2, b2.type);
        return b2;
      }
    } catch (pe) {
      if (isFatalSecurityFetchError(pe)) throw pe;
      if (pe && pe.message === 'too_large') {
        pe.hardNonPlayable = true;
        throw pe;
      }
    }

    // Stage 3 前置隐私硬锁：私有签名/Token URL 严禁发送给任何第三方公共 CORS 代理！
    if (hasSensitiveUrlCredentialsOrSignature(normUrl)) {
      const sigErr = new Error('该私有签名链接未开启跨域访问，为保护私有签名不泄露已禁止发往第三方公共代理（请在存储桶开启 CORS 或启用酒馆本地 enableCorsProxy）');
      sigErr.corsBlocked = true;
      throw sigErr;
    }

    // 内部自动按需兜底（无需用户手动开开关）：仅当调用方显式注入禁用钩子时才跳过 Stage 3；私有签名 URL 已在上方硬锁隔离
    const allowPublicRelay = isThirdPartyCorsRelayAllowedFn ? Boolean(isThirdPartyCorsRelayAllowedFn()) : true;
    if (!allowPublicRelay) {
      const relayErr = new Error('该外链源站限制跨域直连');
      relayErr.corsBlocked = true;
      throw relayErr;
    }

    // 随卡分享模式下，仅显式标记 allowCorsRelayFallback 的公开音乐流平台允许回退公共中继
    if (requireTrustedCardHost && (!initCardCls || !initCardCls.allowCorsRelayFallback)) {
      const cardHostErr = new Error('外链源站开启了防盗链或返回了非有效音频数据');
      cardHostErr.hardNonPlayable = true;
      throw cardHostErr;
    }

    const relayUrls = [];
    const neIdMatch = normUrl.match(/music\.163\.com\/song\/media\/outer\/url\?id=(\d+)/i);
    if (neIdMatch && neIdMatch[1]) {
      relayUrls.push(`https://api.injahow.cn/meting/?type=url&id=${neIdMatch[1]}`);
      relayUrls.push(`https://meting.qjqq.cn/?type=url&id=${neIdMatch[1]}`);
    }
    relayUrls.push(`https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(normUrl)}`);
    relayUrls.push(`https://corsproxy.io/?url=${encodeURIComponent(normUrl)}`);
    relayUrls.push(`https://api.allorigins.win/raw?url=${encodeURIComponent(normUrl)}`);

    const AbortCtor = typeof globalThis.AbortController === 'function' ? globalThis.AbortController : null;
    const stage3Controllers = new Set();
    const stage3Timers = new Set();
    const RELAY_CONNECT_HEADER_TIMEOUT_MS = cfgRelayHeaderTimeoutMs;
    const RELAY_STREAM_IDLE_TIMEOUT_MS = cfgRelayIdleTimeoutMs;
    const RELAY_MAX_HARD_TIMEOUT_MS = cfgRelayHardTimeoutMs;

    const tryOneRelay = async (rUrl) => {
      if (!fetchFn) throw new Error('no_fetch');
      const legCtrl = AbortCtor ? new AbortCtor() : null;
      if (legCtrl) {
        activeControllers.add(legCtrl);
        stage3Controllers.add(legCtrl);
      }
      let legHeaderTimer = null;
      let legIdleTimer = null;
      let legIdleRejectFn = null;
      let legHardTimer = null;

      const refreshLegIdleTimer = () => {
        if (legIdleTimer) {
          clearTimeout(legIdleTimer);
          stage3Timers.delete(legIdleTimer);
        }
        legIdleTimer = setTimeout(() => {
          if (legCtrl) {
            try { legCtrl.abort(); } catch (_) {}
          }
          if (legIdleRejectFn) {
            const te = new Error('relay_stream_idle_timeout');
            te.isTimeout = true;
            legIdleRejectFn(te);
          }
        }, RELAY_STREAM_IDLE_TIMEOUT_MS);
        stage3Timers.add(legIdleTimer);
      };

      try {
        const fullLegTask = (async () => {
          legHeaderTimer = setTimeout(() => {
            if (legCtrl) {
              try { legCtrl.abort(); } catch (_) {}
            }
          }, RELAY_CONNECT_HEADER_TIMEOUT_MS);
          stage3Timers.add(legHeaderTimer);

          let rResp;
          try {
            rResp = await fetchFn(rUrl, {
              redirect: 'follow',
              referrerPolicy: 'no-referrer',
              credentials: 'omit',
              ...(legCtrl ? { signal: legCtrl.signal } : {})
            });
          } finally {
            if (legHeaderTimer) {
              clearTimeout(legHeaderTimer);
              stage3Timers.delete(legHeaderTimer);
              legHeaderTimer = null;
            }
          }
          if (legCtrl && legCtrl.signal && legCtrl.signal.aborted) {
            throw new Error('relay_aborted');
          }
          refreshLegIdleTimer();
          // 必须完整通过 HTTP 2xx + 音频二进制魔数校验；每收到新数据块即滑动续期空闲超时（彻底修复 15MB+ 长音频在下载到 76% 时被固定 18s 掐断的问题）
          const rb = await extractValidatedBlob(
            rResp,
            false,
            28,
            88,
            () => refreshLegIdleTimer(),
            RELAY_STREAM_IDLE_TIMEOUT_MS
          );
          if (!rb) throw new Error('relay_invalid_audio');
          return rb;
        })();

        const legTimeoutTask = new Promise((_, reject) => {
          legIdleRejectFn = reject;
          refreshLegIdleTimer();

          legHardTimer = setTimeout(() => {
            if (legCtrl) {
              try { legCtrl.abort(); } catch (_) {}
            }
            const te = new Error('relay_stream_hard_timeout');
            te.isTimeout = true;
            reject(te);
          }, RELAY_MAX_HARD_TIMEOUT_MS);
          stage3Timers.add(legHardTimer);
        });

        const validBlob = await Promise.race([fullLegTask, legTimeoutTask]);
        // 一旦本分支率先拿到合法音频，立即主动 abort 所有其他仍在下载中的慢分支，避免移动端浪费双倍流量与连接池
        stage3Controllers.forEach((c) => {
          if (c !== legCtrl) {
            try { c.abort(); } catch (_) {}
          }
        });
        return validBlob;
      } finally {
        if (legHeaderTimer) {
          clearTimeout(legHeaderTimer);
          stage3Timers.delete(legHeaderTimer);
        }
        legIdleRejectFn = null;
        if (legIdleTimer) {
          clearTimeout(legIdleTimer);
          stage3Timers.delete(legIdleTimer);
        }
        if (legHardTimer) {
          clearTimeout(legHardTimer);
          stage3Timers.delete(legHardTimer);
        }
        if (legCtrl) {
          activeControllers.delete(legCtrl);
          stage3Controllers.delete(legCtrl);
        }
      }
    };

    emitNetworkPct(24);
    try {
      let relayBlob = null;
      if (typeof Promise.any === 'function') {
        relayBlob = await Promise.any(relayUrls.map(tryOneRelay));
      } else {
        for (let ri = 0; ri < relayUrls.length; ri++) {
          try {
            relayBlob = await tryOneRelay(relayUrls[ri]);
            if (relayBlob) break;
          } catch (_) {}
        }
      }
      if (relayBlob) {
        if (urlCacheManager) await urlCacheManager.writeCachedUrlAudioBlob(normUrl, relayBlob, relayBlob.type);
        return relayBlob;
      }
    } catch (_) {
    } finally {
      stage3Timers.forEach((t) => clearTimeout(t));
      stage3Timers.clear();
      stage3Controllers.forEach((c) => {
        try { c.abort(); } catch (_) {}
        activeControllers.delete(c);
      });
      stage3Controllers.clear();
    }

    const isNeteaseUrl = /(?:^|\.)music\.163\.com|(?:^|\.)music\.126\.net/i.test(normUrl);
    const finalMsg = isNeteaseUrl
      ? '网易云VIP/无版权受限或受海外VPN节点拦截'
      : sawNonAudioPayload
      ? '该链接返回了网页而非音频流（可能已失效跳转至 404/登录页）'
      : sawNetworkTimeout
      ? '连接音频源站超时（请检查网络或代理节点）'
      : sawHttpAuthOrForbidden
      ? '源站开启了防盗链或拒绝访问 (HTTP 403)'
      : '外链源站开启了防盗链或跨域限制';
    const finalCorsErr = new Error(finalMsg);
    finalCorsErr.userReason = finalMsg;
    finalCorsErr.corsBlocked = true;
    finalCorsErr.sawNonAudioPayload = sawNonAudioPayload;
    finalCorsErr.sawHttpAuthOrForbidden = sawHttpAuthOrForbidden;
    finalCorsErr.sawNetworkTimeout = sawNetworkTimeout;
    throw finalCorsErr;
    };

    flightEntry.promise = runNetworkFetchStages().finally(() => {
      if (inFlightUrlFetches.get(dedupKey) === flightEntry) {
        inFlightUrlFetches.delete(dedupKey);
      }
      flightEntry.listeners.clear();
    });
    inFlightUrlFetches.set(dedupKey, flightEntry);
    return flightEntry.promise;
  }

  /**
   * 作者打包预检：对白名单平台或合规第三方公网域名上的 http:// 链接发起真实 HTTPS 音频头探测，只有实测返回合法音频且未降级重定向才无损升级为 https://
   */
  async function verifyUpgradedHttpsAudioReachable(httpsUrl, opts = {}) {
    const allowCustomPublic = Boolean(opts && opts.allowCustomPublic);
    const cls = classifyCardShareAudioUrl(httpsUrl);
    let targetHttpsUrl = cls.normalizedUrl;

    if (!allowCustomPublic) {
      if (cls.tier !== 'trusted_platform' || !cls.allowedNow) {
        return { ok: false, reason: cls.reason || '升级后的 HTTPS 地址未通过白名单校验' };
      }
    } else {
      const customSec = inspectPublicHttpUrlSecurity(targetHttpsUrl, {
        requireHttps443: true,
        rejectWebpages: true
      });
      if (!customSec.ok || customSec.hasPrivateSignature) {
        return {
          ok: false,
          reason: customSec.reason || cls.reason || '升级后的 HTTPS 地址未通过公网安全校验'
        };
      }
    }

    if (urlCacheManager) {
      try {
        const cached = await urlCacheManager.readCachedUrlAudioBlob(targetHttpsUrl);
        if (cached && cached.size >= 128) {
          return { ok: true, httpsUrl: targetHttpsUrl };
        }
      } catch (_) {}
    }

    const checkRespIsAudio = async (resp, verifyFinalRedirect) => {
      if (!resp || !resp.ok) return { ok: false, status: resp ? resp.status : 0 };
      if (resp.type === 'opaque' || resp.type === 'opaqueredirect') return { ok: false };
      const checkOneRedirectUrl = (fUrl) => {
        if (!fUrl) return true;
        if (allowCustomPublic) {
          const fCustomSec = inspectPublicHttpUrlSecurity(fUrl, {
            requireHttps443: true,
            rejectWebpages: true
          });
          return Boolean(fCustomSec.ok && !fCustomSec.hasPrivateSignature);
        }
        let allowAuditedHttp = false;
        if (cls.allowAuditedHttpRedirectHosts) {
          const bSec = inspectPublicHttpUrlSecurity(fUrl, { requireHttps443: false, rejectWebpages: true });
          if (
            bSec.ok &&
            bSec.parsed &&
            bSec.parsed.protocol === 'http:' &&
            (!bSec.parsed.port || bSec.parsed.port === '80') &&
            cls.allowAuditedHttpRedirectHosts.test(bSec.host)
          ) {
            allowAuditedHttp = true;
          }
        }
        const fSec = inspectPublicHttpUrlSecurity(fUrl, { requireHttps443: !allowAuditedHttp, rejectWebpages: true });
        if (!fSec.ok) return false;
        if (!allowAuditedHttp && !isTrustedPublicCardAudioUrl(fUrl)) return false;
        return true;
      };
      if (verifyFinalRedirect && resp.url && !checkOneRedirectUrl(resp.url)) {
        return { ok: false, unsafeRedirect: true };
      }
      if (resp.headers && typeof resp.headers.get === 'function') {
        const pFinal = resp.headers.get('x-final-url') || resp.headers.get('x-redirected-url');
        if (pFinal && /^https?:\/\//i.test(pFinal.trim()) && !checkOneRedirectUrl(pFinal.trim())) {
          return { ok: false, unsafeRedirect: true };
        }
      }
      const ctype = String((resp.headers && resp.headers.get && resp.headers.get('content-type')) || '').trim();
      if (ctype && REJECTED_NON_AUDIO_MIME_RE.test(ctype)) {
        return { ok: false, nonAudioMime: true };
      }
      const ab = await readResponseArrayBufferWithCap(resp, Math.min(262144, MAX_IMPORT_AUDIO_BYTES));
      if (!ab || ab.byteLength < 128) return { ok: false };
      if (!looksLikeValidAudioArrayBuffer(ab)) return { ok: false, invalidMagic: true };
      return { ok: true };
    };

    try {
      const r1 = await fetchWithTimeout(
        cls.normalizedUrl,
        {
          method: 'GET',
          headers: { Range: 'bytes=0-65535' },
          redirect: 'follow',
          referrerPolicy: 'no-referrer',
          credentials: 'omit'
        },
        9000
      );
      if (r1 && (r1.status === 404 || r1.status === 410)) {
        return { ok: false, reason: `升级 HTTPS 后目标资源不存在（HTTP ${r1.status}）` };
      }
      const c1 = await checkRespIsAudio(r1, true);
      if (c1.unsafeRedirect) {
        return { ok: false, reason: '升级 HTTPS 后发生了不安全或非白名单重定向，已拦截' };
      }
      if (c1.ok) return { ok: true, httpsUrl: cls.normalizedUrl };
    } catch (_) {}

    try {
      const r2 = await fetchWithTimeout(
        `/proxy/${encodeURIComponent(cls.normalizedUrl)}`,
        {
          method: 'GET',
          headers: { Range: 'bytes=0-65535' },
          redirect: 'follow',
          credentials: 'same-origin'
        },
        8000
      );
      const c2 = await checkRespIsAudio(r2, false);
      if (c2.unsafeRedirect) {
        return { ok: false, reason: '升级 HTTPS 后发生了不安全或非白名单重定向，已拦截' };
      }
      if (c2.ok) return { ok: true, httpsUrl: cls.normalizedUrl };
    } catch (_) {}

    if (cls.allowCorsRelayFallback) {
      try {
        const b3 = await fetchExternalAudioBlobWithFallback(cls.normalizedUrl, '', MAX_IMPORT_AUDIO_BYTES, true);
        if (b3 && b3.size >= 128) {
          return { ok: true, httpsUrl: cls.normalizedUrl };
        }
      } catch (e3) {
        if (isFatalSecurityFetchError(e3)) {
          return { ok: false, reason: e3.message || '升级 HTTPS 后触发安全拦截' };
        }
      }
    }

    return {
      ok: false,
      reason: '尝试将该 HTTP 链接自动升级为 HTTPS 后无法访问有效音频资源（未放行明文 HTTP，请确认该歌曲为公开可播直链）'
    };
  }

  function abortAllActiveFetches() {
    activeControllers.forEach((c) => {
      try { c.abort(); } catch (_) {}
    });
    activeControllers.clear();
    inFlightUrlFetches.clear();
  }

  return {
    setUrlCacheManager,
    fetchWithTimeout,
    fetchExternalAudioBlobWithFallback,
    verifyUpgradedHttpsAudioReachable,
    abortAllActiveFetches,
    activeFetchCount: () => activeControllers.size
  };
}
