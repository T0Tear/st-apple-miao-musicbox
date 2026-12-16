/**
 * @module src/ui/primitives/controls
 * @layer UI Presentation (Layer 5)
 * @responsibility 统一 Design System 可复用控件库（黑胶唱片微组件、实时三柱音波频谱动效、跨浏览器无偏移自定义滑块、胶囊开关、磨砂分类标签、内联二次确认按钮对、三场景 URL 规则指南、随卡配乐授权条、兼容 iOS Safari/Firefox/Android WebView 的文件选择器、防连点异步锁）
 * @dependencies ../../core/utils.js, ../../security/platform-whitelist.js, ./dom.js
 * @publicExports createSoundWaveIcon, createCustomSlider, updateCustomSliderDom, bindCustomSlidersIn, createToggleSwitch,
 *   createConfirmBtn, createColorDot, createCategoryBadge, createSupportedUrlGuideNode,
 *   hasActivePendingCardConsent, createCardPackConsentBanner, triggerFilePicker,
 *   triggerLocalAudioOrPackPicker, withAsyncActionLock
 */

import { safeCssColor, formatBytes } from '../../core/utils.js?v=8.0.14';
import {
  CARD_TRUSTED_AUDIO_PLATFORMS,
  getTrustedPlatformGuideGroups
} from '../../security/platform-whitelist.js?v=8.0.14';
import { el } from './dom.js?v=8.0.14';

export function createSoundWaveIcon(isPlaying, extraClass = '') {
  const cls = `am-eq-bars${isPlaying ? ' playing' : ''}${extraClass ? ` ${extraClass}` : ''}`;
  return el(
    'span',
    {
      className: cls,
      'aria-hidden': 'true'
    },
    [el('span'), el('span'), el('span')]
  );
}

export function createColorDot(colorHex) {
  const c = safeCssColor(colorHex, '#94a3b8');
  return el('span', {
    className: 'fdot',
    style: {
      width: '8.5px',
      height: '8.5px',
      flexShrink: '0',
      background: c,
      boxShadow: `0 0 5px ${c}88`
    }
  });
}

export function createCategoryBadge(label, colorHex) {
  return el(
    'span',
    {
      className: 'tag-pill'
    },
    [createColorDot(colorHex), el('span', null, String(label || '默认 / 日常'))]
  );
}

export function createToggleSwitch(settingKey, isOn) {
  return el(
    'button',
    {
      type: 'button',
      className: `cswitch${isOn ? ' on' : ''}`,
      dataset: { cswitch: settingKey },
      'aria-pressed': isOn ? 'true' : 'false'
    },
    [el('span', { className: 'cswitch-dot' })]
  );
}

export function createConfirmBtn({
  cfmKey,
  confirmingKey,
  normalAct,
  extraDataset = null,
  normalLabel,
  confirmLabel,
  btnClass = 'btn danger',
  style = null,
  confirmStyle = null,
  cancelStyle = null
}) {
  if (confirmingKey === cfmKey) {
    const yesDataset = Object.assign({}, extraDataset || {}, {
      act: normalAct,
      cfmExec: cfmKey
    });
    const rawStyle = style && typeof style === 'object' ? style : {};
    const isExpandRow = Boolean(rawStyle.flex || rawStyle.width === '100%');
    const pairStyle = {};
    if (rawStyle.flex) pairStyle.flex = rawStyle.flex;
    if (rawStyle.width) pairStyle.width = rawStyle.width;
    if (isExpandRow && !pairStyle.width) pairStyle.width = '100%';

    const innerBase = Object.assign({}, rawStyle);
    delete innerBase.flex;
    delete innerBase.width;

    const yesBtnStyle = Object.assign(
      {
        padding: isExpandRow ? '6px 14px' : '0 10px',
        minHeight: isExpandRow ? '34px' : (innerBase.height || '28px'),
        height: isExpandRow ? 'auto' : (innerBase.height || undefined),
        whiteSpace: isExpandRow ? 'normal' : 'nowrap',
        lineHeight: '1.28',
        textAlign: 'center'
      },
      innerBase,
      isExpandRow ? { flex: '1.85 1 0', height: 'auto' } : {},
      confirmStyle || {}
    );

    const noBtnStyle = Object.assign(
      {
        padding: isExpandRow ? '6px 12px' : '0 9px',
        minHeight: isExpandRow ? '34px' : (innerBase.height || '28px'),
        height: isExpandRow ? 'auto' : (innerBase.height || undefined),
        lineHeight: '1.28'
      },
      innerBase,
      isExpandRow ? { flex: '0.85 1 0', height: 'auto' } : {},
      cancelStyle || {}
    );

    return el('span', { className: 'cfm-pair', style: Object.keys(pairStyle).length ? pairStyle : null }, [
      el(
        'button',
        {
          type: 'button',
          className: 'btn cfm-yes',
          style: yesBtnStyle,
          dataset: yesDataset
        },
        confirmLabel
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn',
          style: noBtnStyle,
          dataset: { act: 'cancel-confirm' }
        },
        '取消'
      )
    ]);
  }
  return el(
    'button',
    {
      type: 'button',
      className: btnClass,
      style,
      dataset: { act: 'ask-confirm', cfmKey }
    },
    normalLabel
  );
}

export function createCustomSlider({ role, valuePct, showStepBtns = false, widthStyle = null }) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(valuePct) || 0)));
  const step = role === 'crossfade' ? 2 : 5;

  const fillEl = el('div', { className: 'cslider-fill', style: { width: `${clamped}%` } });
  const thumbEl = el('div', { className: 'cslider-thumb', style: { left: `${clamped}%` } });
  const barEl = el('div', { className: 'cslider-bar', dataset: { cbar: '1' } }, [
    el('div', { className: 'cslider-rail' }, [fillEl]),
    thumbEl
  ]);

  const children = [];
  if (showStepBtns) {
    children.push(
      el(
        'button',
        {
          type: 'button',
          className: 'cslider-step',
          dataset: { cstep: String(-step) },
          title: '减小'
        },
        '−'
      )
    );
  }
  children.push(barEl);
  if (showStepBtns) {
    children.push(
      el(
        'button',
        {
          type: 'button',
          className: 'cslider-step',
          dataset: { cstep: String(step) },
          title: '增大'
        },
        '+'
      )
    );
  }

  return el(
    'div',
    {
      className: 'cslider-wrap',
      style: widthStyle || null,
      dataset: { cslider: role, val: String(clamped) }
    },
    children
  );
}

export function updateCustomSliderDom(wrapEl, pct) {
  if (!wrapEl || wrapEl.getAttribute('data-dragging')) return;
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  wrapEl.setAttribute('data-val', String(clamped));
  const fill = wrapEl.querySelector('.cslider-fill');
  const thumb = wrapEl.querySelector('.cslider-thumb');
  if (fill) fill.style.width = `${clamped}%`;
  if (thumb) thumb.style.left = `${clamped}%`;
}

export function bindCustomSlidersIn(container, handlers) {
  if (!container || !handlers) return;
  const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
  const supportsPointer = Boolean(win && ('PointerEvent' in win || typeof globalThis.PointerEvent === 'function')) || !win;
  const wraps = container.querySelectorAll('[data-cslider]');

  for (let i = 0; i < wraps.length; i++) {
    const wrap = wraps[i];
    if (wrap.__amBoundSlider) continue;
    wrap.__amBoundSlider = true;

    const role = wrap.getAttribute('data-cslider');
    const cb = handlers[role];
    if (typeof cb !== 'function') continue;

    const bar = wrap.querySelector('[data-cbar]');
    const fill = wrap.querySelector('.cslider-fill');
    const thumb = wrap.querySelector('.cslider-thumb');

    const setPct = (nextPct, commit) => {
      const p = Math.max(0, Math.min(100, Math.round(nextPct)));
      wrap.setAttribute('data-val', String(p));
      if (fill) fill.style.width = `${p}%`;
      if (thumb) thumb.style.left = `${p}%`;
      cb(p, commit);
    };

    const stepBtns = wrap.querySelectorAll('[data-cstep]');
    for (let s = 0; s < stepBtns.length; s++) {
      const btn = stepBtns[s];
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const cur = Number(wrap.getAttribute('data-val')) || 0;
        const delta = Number(btn.getAttribute('data-cstep')) || 0;
        setPct(cur + delta, true);
      });
    }

    if (bar) {
      let dragging = false;
      const calcFromClientX = (clientX) => {
        const rect = bar.getBoundingClientRect();
        if (!rect || !rect.width) return 0;
        return ((clientX - rect.left) / rect.width) * 100;
      };

      if (supportsPointer) {
        let captured = false;
        const onWinMove = (ev) => {
          if (!dragging) return;
          setPct(calcFromClientX(ev.clientX), false);
        };
        const onWinUp = (ev) => {
          if (!dragging) return;
          dragging = false;
          wrap.removeAttribute('data-dragging');
          if (win && !captured) {
            win.removeEventListener('pointermove', onWinMove);
            win.removeEventListener('pointerup', onWinUp);
            win.removeEventListener('pointercancel', onWinUp);
          }
          setPct(calcFromClientX(ev.clientX), true);
        };

        bar.addEventListener('pointerdown', (ev) => {
          ev.stopPropagation();
          dragging = true;
          captured = false;
          wrap.setAttribute('data-dragging', '1');
          try {
            if (typeof bar.setPointerCapture === 'function' && ev.pointerId !== undefined) {
              bar.setPointerCapture(ev.pointerId);
              captured = true;
            }
          } catch (_) {
            captured = false;
          }
          if (win && !captured) {
            win.addEventListener('pointermove', onWinMove);
            win.addEventListener('pointerup', onWinUp);
            win.addEventListener('pointercancel', onWinUp);
          }
          setPct(calcFromClientX(ev.clientX), false);
        });
        bar.addEventListener('pointermove', (ev) => {
          if (!dragging || !captured) return;
          setPct(calcFromClientX(ev.clientX), false);
        });
        bar.addEventListener('pointerup', (ev) => {
          if (!dragging || !captured) return;
          dragging = false;
          captured = false;
          wrap.removeAttribute('data-dragging');
          try { bar.releasePointerCapture(ev.pointerId); } catch (_) {}
          setPct(calcFromClientX(ev.clientX), true);
        });
        bar.addEventListener('pointercancel', () => {
          if (!dragging) return;
          dragging = false;
          captured = false;
          wrap.removeAttribute('data-dragging');
        });
      } else if (win) {
        // 旧版移动端 WebView / 早期 Touch-only 内核兜底支持
        let lastTouchX = 0;
        bar.addEventListener('touchstart', (ev) => {
          const t = ev.touches && ev.touches[0];
          if (!t) return;
          ev.stopPropagation();
          dragging = true;
          lastTouchX = t.clientX;
          wrap.setAttribute('data-dragging', '1');
          setPct(calcFromClientX(lastTouchX), false);
        }, { passive: true });
        bar.addEventListener('touchmove', (ev) => {
          if (!dragging) return;
          const t = ev.touches && ev.touches[0];
          if (!t) return;
          lastTouchX = t.clientX;
          setPct(calcFromClientX(lastTouchX), false);
        }, { passive: true });
        bar.addEventListener('touchend', () => {
          if (!dragging) return;
          dragging = false;
          wrap.removeAttribute('data-dragging');
          setPct(calcFromClientX(lastTouchX), true);
        });
      }
    }
  }
}

export function createSupportedUrlGuideNode() {
  const groups = getTrustedPlatformGuideGroups();
  const platformCount = CARD_TRUSTED_AUDIO_PLATFORMS.length;

  return el(
    'div',
    {
      className: 'sec-fold-body',
      style: { fontSize: '11.1px', lineHeight: '1.52', color: 'var(--muted)', gap: '5px' }
    },
    [
      el('div', null, [
        el('b', { style: { color: 'var(--accent-fg)' } }, '✅ 支持的 URL 链接（明确区分个人自用与作者随卡两套规则）：')
      ]),
      el('div', null, [
        '• ',
        el('b', null, '个人自用导入（广泛兼容公网直链，不受作者白名单限制）'),
        '：支持任意公开可播放的 ',
        el('code', null, 'https://'),
        ' 或 ',
        el('code', null, 'http://'),
        ' 音频直链（.mp3 / .ogg / .wav / .flac / .m4a / .aac / .webm / .opus），自动转换 GitHub / GitLab / Codeberg / Gitee / HuggingFace 文件页、Dropbox 分享链、Vocaroo 与网易云公开单曲链接。'
      ]),
      el('div', null, [
        '• ',
        el('b', null, `作者随卡打包分享（${platformCount} 类公共平台白名单保护，全程零授权弹窗）`),
        '：'
      ]),
      ...groups.map((grp) =>
        el('div', { style: { paddingLeft: '8px' } }, [
          el('b', { style: { color: 'var(--fg)' } }, `▸ ${grp.category}：`),
          (grp.items || []).map((it) => it.label).join('、')
        ])
      ),
      el('div', { style: { paddingLeft: '8px' } }, [
        '若可信白名单平台填写了 ',
        el('code', null, 'http://'),
        '，打包时将自动尝试升级并实测验证 ',
        el('code', null, 'https://'),
        ' 音频可用性。'
      ]),
      el('div', { style: { marginTop: '2px' } }, [
        el('b', { style: { color: '#ef4444' } }, '❌ 明确禁止的 URL 链接：')
      ]),
      el('div', null, [
        '• 普通视频/音乐网页播放页（如 B 站、YouTube、QQ音乐/酷狗网页页、网易云歌单/专辑页、百度/阿里/夸克网盘分享页）；非音频文件（HTML / JS / JSON / 图片 / 压缩包）；',
        el('code', null, 'file://'),
        ' 等非 HTTP(S) 协议、',
        el('code', null, 'localhost / 127.0.0.1 / 192.168.x.x'),
        ' 等本地内网 IP、DNS 重绑定域名或含账号密码的私有地址。'
      ])
    ]
  );
}

export function hasActivePendingCardConsent(state) {
  return Boolean(
    state &&
      state.pendingCardPackConsent &&
      state.currentChar &&
      state.currentChar.isCharacter &&
      state.pendingCardPackConsent.charKey === state.currentChar.key &&
      (state.pendingCardPackConsent.status === 'pending' ||
        state.pendingCardPackConsent.status === 'all_blocked')
  );
}

export function createCardPackConsentBanner(state, inPackTab = false) {
  const pc = state && state.pendingCardPackConsent;
  if (!pc || !state.currentChar || !state.currentChar.isCharacter || pc.charKey !== state.currentChar.key) {
    return null;
  }

  if (pc.status === 'rejected') {
    if (!inPackTab && Array.isArray(state.tracks) && state.tracks.length > 0) return null;
    const totalExtCnt = Number(pc.trustedUrlCount || 0);
    const totalLocCnt = Number(pc.localCount || 0);
    const summaryRejectTxt =
      totalExtCnt > 0
        ? `🛡️ 已拒绝载入此卡自带的 ${totalExtCnt} 首外链${totalLocCnt > 0 ? `与 ${totalLocCnt} 首内嵌` : ''}配乐（未联网、未写盘）`
        : `🛡️ 已暂不载入此卡自带的 ${totalLocCnt} 首内嵌本地配乐（未写入 user/files/）`;
    return el('div', { className: 'sec', style: { borderStyle: 'dashed', padding: '8px 10px' } }, [
      el('div', { className: 'row', style: { flexWrap: 'wrap', gap: '6px' } }, [
        el('span', { style: { fontSize: '11.4px', color: 'var(--muted)' } }, summaryRejectTxt),
        el('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap' } }, [
          totalLocCnt > 0 && totalExtCnt > 0
            ? el(
                'button',
                { type: 'button', className: 'btn', style: { height: '25px' }, dataset: { act: 'approve-card-pack-local' } },
                '💾 仅载入本地音频'
              )
            : null,
          el(
            'button',
            { type: 'button', className: 'btn primary', style: { height: '25px' }, dataset: { act: 'approve-card-pack' } },
            totalExtCnt > 0 ? '✅ 允许并载入配乐' : '✅ 载入内嵌本地音频'
          )
        ])
      ])
    ]);
  }

  if (pc.status === 'all_blocked') {
    const blkTotal = Number(pc.blockedUrlCount || 0) + Number(pc.blockedB64Count || 0);
    const blkHostsStr =
      Array.isArray(pc.blockedHosts) && pc.blockedHosts.length > 0
        ? `（来源：${pc.blockedHosts.join('、')}）`
        : '';
    return el('div', { className: 'consent-card blocked', dataset: { role: 'card-consent-banner' } }, [
      el('div', { className: 'sec-hd', style: { color: '#ef4444' } }, [
        el('span', null, '🛡️ 已拦截不安全或伪造的随卡配乐数据（未发请求、未写磁盘）')
      ]),
      el('div', { style: { fontSize: '11.4px', lineHeight: '1.48', color: 'var(--fg)' } }, [
        '检测到「',
        el('b', null, pc.charName || '当前角色'),
        '」随卡携带了 ',
        el('b', null, String(blkTotal)),
        ` 首非合规外链（如非白名单/含私有签名）或非真实音频数据${blkHostsStr}，已自动阻断。`
      ]),
      el('div', { style: { display: 'flex', justifyContent: 'flex-end' } }, [
        el('button', { type: 'button', className: 'btn', style: { height: '26px' }, dataset: { act: 'reject-card-pack' } }, '我知道了')
      ])
    ]);
  }

  const hostBadges = Array.isArray(pc.hostEntries)
    ? pc.hostEntries.map((he) =>
        el('span', { className: 'tag disk' }, `${he.host} × ${Number(he.count || 0)}`)
      )
    : [];
  const hasUrls = Number(pc.trustedUrlCount || 0) > 0;
  const hasLocals = Number(pc.localCount || 0) > 0;
  const totalBlockedExtra = Number(pc.blockedUrlCount || 0) + Number(pc.blockedB64Count || 0);

  return el('div', { className: 'consent-card', dataset: { role: 'card-consent-banner' } }, [
    el('div', { className: 'sec-hd' }, [
      el('span', null, `🛡️ 发现「${pc.charName || '当前角色'}」随卡配乐包 · 待你确认`),
      el('span', { className: 'tag url' }, hasUrls ? '当前未联网' : '待确认写入')
    ]),
    el('div', { style: { fontSize: '11.4px', lineHeight: '1.48', color: 'var(--fg)' } },
      hasUrls
        ? [
            '包含 🔗 已验证公共 HTTPS 托管外链 ',
            el('b', null, String(Number(pc.trustedUrlCount || 0))),
            ' 首',
            hasLocals
              ? [
                  ' + 💾 本地内嵌音频 ',
                  el('b', null, String(Number(pc.localCount))),
                  ` 首（约 ${formatBytes(pc.approxLocalBytes)}）`
                ]
              : null,
            '。点允许后将载入配乐（外链启用 ',
            el('code', null, 'no-referrer'),
            ' 匿名请求，内嵌音频经魔数校验后存入 ',
            el('code', null, 'user/files/'),
            '）：'
          ]
        : [
            '包含 💾 本地内嵌音频 ',
            el('b', null, String(Number(pc.localCount || 0))),
            ` 首（约 ${formatBytes(pc.approxLocalBytes)}，无外部网络链接）。点允许后将写入当前酒馆 `,
            el('code', null, 'user/files/'),
            ' 目录并加入角色歌单。'
          ]
    ),
    hostBadges.length > 0
      ? el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '5px' } }, hostBadges)
      : null,
    totalBlockedExtra > 0
      ? el('div', { style: { fontSize: '11.2px', color: '#f59e0b', lineHeight: '1.42' } }, [
          '⚠️ 另有 ',
          el('b', null, String(totalBlockedExtra)),
          ` 首非合规外链或非真实音频数据${(pc.blockedHosts || []).length ? `（${(pc.blockedHosts || []).join('、')}）` : ''}已被自动剔除。`
        ])
      : null,
    el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', flexWrap: 'wrap' } }, [
      el(
        'button',
        { type: 'button', className: 'btn', style: { height: '27px' }, dataset: { act: 'reject-card-pack' } },
        hasUrls ? '🚫 拒绝外链 (不联网)' : '🚫 暂不载入'
      ),
      hasLocals && hasUrls
        ? el(
            'button',
            { type: 'button', className: 'btn', style: { height: '27px' }, dataset: { act: 'approve-card-pack-local' } },
            '💾 仅载入本地音频'
          )
        : null,
      el('button', { type: 'button', className: 'btn primary', style: { height: '27px' }, dataset: { act: 'approve-card-pack' } }, '✅ 允许并载入配乐')
    ])
  ]);
}

/**
 * 兼容 iOS Safari / macOS Safari / Firefox / Chrome / Edge / Android WebView (Via/夸克/系统内核) 的安全文件选择器：
 * 采用视觉屏幕外定位代替 `display: none` 并延迟销毁节点，避免 iOS WebKit 忽略点击或提前回收 FileList 引用。
 */
export function triggerFilePicker(accept, multiple, onFiles) {
  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  if (!doc) return;
  const inp = doc.createElement('input');
  inp.type = 'file';
  if (accept) inp.accept = accept;
  inp.multiple = Boolean(multiple);
  inp.setAttribute(
    'style',
    'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-1;'
  );
  (doc.body || doc.documentElement).appendChild(inp);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { inp.remove(); } catch (_) {}
  };
  const autoCleanTimer = setTimeout(cleanup, 120000);

  inp.addEventListener('change', () => {
    clearTimeout(autoCleanTimer);
    const picked = inp.files && inp.files.length > 0 ? Array.from(inp.files) : [];
    if (picked.length > 0) {
      onFiles(picked);
    }
    setTimeout(cleanup, 1200);
  });
  inp.click();
}

export function triggerLocalAudioOrPackPicker(onEntries, singleAudioOnly = false) {
  const acceptStr = singleAudioOnly
    ? 'audio/*,application/ogg,.mp3,.wav,.ogg,.flac,.m4a,.aac,.webm,.opus,.mp4'
    : 'audio/*,application/ogg,application/json,.mp3,.wav,.ogg,.flac,.m4a,.aac,.webm,.opus,.mp4,.json';
  triggerFilePicker(acceptStr, !singleAudioOnly, (files) => {
    onEntries(files.map((f) => ({ handle: null, file: f })));
  });
}

export async function withAsyncActionLock(lockSet, lockKey, asyncFn) {
  if (!lockSet || !lockKey) return asyncFn();
  if (lockSet.has(lockKey)) return undefined;
  lockSet.add(lockKey);
  try {
    return await asyncFn();
  } finally {
    lockSet.delete(lockKey);
  }
}
