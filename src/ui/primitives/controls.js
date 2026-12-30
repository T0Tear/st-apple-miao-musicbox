/**
 * @module src/ui/primitives/controls
 * @layer UI Presentation (Layer 5)
 * @responsibility 统一 Design System 可复用控件库（黑胶唱片微组件、实时三柱音波频谱动效、跨浏览器无偏移自定义滑块、胶囊开关、磨砂分类标签、内联二次确认按钮对、三场景 URL 规则指南、随卡配乐授权条、兼容 iOS Safari/Firefox/Android WebView 的文件选择器、防连点异步锁）
 * @dependencies ../../core/utils.js, ../../security/platform-whitelist.js, ./dom.js
 * @publicExports createSoundWaveIcon, createCustomSlider, updateCustomSliderDom, bindCustomSlidersIn, createToggleSwitch,
 *   createConfirmBtn, createColorDot, createCategoryBadge, createSupportedUrlGuideNode,
 *   createCardAnomalyItemsListNode, hasActivePendingCardConsent, createCardPackConsentBanner, triggerFilePicker,
 *   triggerLocalAudioOrPackPicker, withAsyncActionLock
 */

import { safeCssColor, formatBytes } from '../../core/utils.js?v=1.3.1';
import {
  CARD_TRUSTED_AUDIO_PLATFORMS,
  AUTHOR_RECOMMENDED_CARD_PLATFORMS,
  getTrustedPlatformGuideGroups
} from '../../security/platform-whitelist.js?v=1.3.1';
import { el } from './dom.js?v=1.3.1';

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
            win.removeEventListener('pointermove', onWinMove, true);
            win.removeEventListener('pointerup', onWinUp, true);
            win.removeEventListener('pointercancel', onWinUp, true);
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
            win.addEventListener('pointermove', onWinMove, true);
            win.addEventListener('pointerup', onWinUp, true);
            win.addEventListener('pointercancel', onWinUp, true);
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

  const thStyle = {
    textAlign: 'left',
    padding: '5px 6px',
    borderBottom: '1px solid var(--border)',
    color: 'var(--fg)',
    fontWeight: '700',
    fontSize: '10.8px',
    background: 'var(--card-bg)'
  };
  const tdBaseStyle = {
    padding: '5px 6px',
    borderBottom: '1px dashed var(--border)',
    verticalAlign: 'top',
    fontSize: '10.8px',
    lineHeight: '1.45',
    wordBreak: 'break-word'
  };

  const recommendTableWrap = el(
    'div',
    {
      dataset: { role: 'author-whitelist-recommend-table' },
      style: {
        border: '1px solid var(--border)',
        borderRadius: '8px',
        overflowX: 'auto',
        marginTop: '2px',
        marginBottom: '3px'
      }
    },
    [
      el(
        'table',
        {
          style: {
            width: '100%',
            borderCollapse: 'collapse',
            tableLayout: 'fixed'
          }
        },
        [
          el('thead', null, [
            el('tr', null, [
              el('th', { style: Object.assign({}, thStyle, { width: '28%' }) }, '推荐白名单平台'),
              el('th', { style: Object.assign({}, thStyle, { width: '36%' }) }, '直链格式示例'),
              el('th', { style: Object.assign({}, thStyle, { width: '36%' }) }, '打包注意事项')
            ])
          ]),
          el(
            'tbody',
            null,
            AUTHOR_RECOMMENDED_CARD_PLATFORMS.map((row) =>
              el('tr', null, [
                el('td', { style: Object.assign({}, tdBaseStyle, { color: 'var(--fg)', fontWeight: '600' }) }, row.name),
                el('td', { style: tdBaseStyle }, [el('code', { style: { wordBreak: 'break-all' } }, row.format)]),
                el('td', { style: Object.assign({}, tdBaseStyle, { color: 'var(--muted)' }) }, row.note)
              ])
            )
          )
        ]
      )
    ]
  );

  return el(
    'div',
    {
      className: 'sec-fold-body',
      style: { fontSize: '11.1px', lineHeight: '1.52', color: 'var(--muted)', gap: '5px' }
    },
    [
      el('div', null, [
        el('b', { style: { color: 'var(--accent-fg)' } }, '⭐ 作者随卡打包推荐平台速查表（玩家载入后免额外风险弹窗直接听歌）：')
      ]),
      recommendTableWrap,
      el('div', null, [
        '• ',
        el('b', { style: { color: 'var(--fg)' } }, `完整 ${platformCount} 类随卡白名单覆盖范围`),
        '（填写公网 ',
        el('code', null, 'http://'),
        ' 打包时会自动实测无损升级为 ',
        el('code', null, 'https://'),
        '）：'
      ]),
      ...groups.map((grp) =>
        el('div', { style: { paddingLeft: '8px' } }, [
          el('b', { style: { color: 'var(--fg)' } }, `▸ ${grp.category}：`),
          (grp.items || []).map((it) => it.label).join('、')
        ])
      ),
      el('div', { style: { marginTop: '2px' } }, [
        '• ',
        el('b', { style: { color: 'var(--fg)' } }, '随卡打包两级规则（免提示直通 + 第三方公网外链可打包）'),
        `：上述 ${platformCount} 类白名单平台随卡导出后，接收玩家开卡免额外风险提示即可听歌；白名单以外的其他正规第三方网站、自建图床/CDN 或 `,
        el('code', null, 'api.php'),
        ' 动态音频接口，只要通过公网安全检查，同样可在打包弹窗一键确认写入导出（玩家首次开卡点一次温和知情确认即可播放）。'
      ]),
      el('div', { style: { marginTop: '2px' } }, [
        '• ',
        el('b', { style: { color: 'var(--fg)' } }, '个人导入与分享文案自动提取'),
        '：支持任意公开可播的 ',
        el('code', null, 'https://'),
        ' / ',
        el('code', null, 'http://'),
        ' 音频外链与动态接口，支持直接整段粘贴带中文的音乐 App 分享话术（自动提取《歌名》与链接，并自动转换 GitHub / HuggingFace / Google Drive / Dropbox / 网易云等分享链）。'
      ]),
      el('div', { style: { marginTop: '2px' } }, [
        el('b', { style: { color: '#ef4444' } }, '❌ 永久拦截的高危或非音频链接（避坑说明）：')
      ]),
      el('div', null, [
        '• 普通视频/音乐网页与网盘分享网页（如 B 站视频或音频页、YouTube、百度/阿里/夸克网盘分享页、网易云歌单页）返回的是网页而非音频流，请确保拥有合法授权或使用无版权音源，以 ',
        el('code', null, '.mp3 / .ogg'),
        ' 音频文件上传至托管平台或本地导入内嵌；严禁 ',
        el('code', null, 'file://'),
        '、',
        el('code', null, '127.0.0.1 / 192.168.x.x'),
        ' 等内网地址及带私有 ',
        el('code', null, 'Signature / token'),
        ' 密钥签名的临时链接随卡导出。'
      ])
    ]
  );
}

export function createCardAnomalyItemsListNode(riskyUrlItems = [], hardBlockedItems = []) {
  const risky = Array.isArray(riskyUrlItems) ? riskyUrlItems : [];
  const blocked = Array.isArray(hardBlockedItems) ? hardBlockedItems : [];
  if (risky.length === 0 && blocked.length === 0) return null;

  const renderRow = (it, idx, isRiskyChoice) =>
    el(
      'div',
      {
        dataset: { role: isRiskyChoice ? 'card-anomaly-risky-item' : 'card-anomaly-blocked-item' },
        style: {
          padding: '6px 8px',
          borderRadius: '7px',
          border: '1px solid var(--border)',
          background: 'var(--inp-bg)',
          display: 'flex',
          flexDirection: 'column',
          gap: '3px'
        }
      },
      [
        el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px', flexWrap: 'wrap' } }, [
          el(
            'span',
            { style: { fontWeight: '650', fontSize: '11.4px', color: 'var(--fg)', wordBreak: 'break-word' } },
            `${idx}. 《${it.title || '未命名曲目'}》`
          ),
          el(
            'span',
            {
              className: 'tag',
              style: isRiskyChoice
                ? { background: 'rgba(245,158,11,0.14)', color: '#d97706', border: '1px solid rgba(245,158,11,0.32)', fontSize: '10.3px' }
                : { background: 'rgba(148,163,184,0.16)', color: 'var(--muted)', border: '1px solid var(--border)', fontSize: '10.3px' }
            },
            isRiskyChoice ? '非白名单外链 · 可自选' : '无法作为音频导入'
          )
        ]),
        it.host
          ? el('div', { style: { fontSize: '10.6px', color: 'var(--muted)', wordBreak: 'break-all' } }, [
              '来源：',
              el('code', null, it.host)
            ])
          : null,
        el(
          'div',
          { style: { fontSize: '10.9px', lineHeight: '1.45', color: 'var(--fg)', opacity: '0.9' } },
          `说明：${it.reason || '链接不在随卡支持平台范围内'}`
        )
      ]
    );

  const rows = [];
  let seq = 1;
  risky.forEach((it) => rows.push(renderRow(it, seq++, true)));
  blocked.forEach((it) => rows.push(renderRow(it, seq++, false)));

  return el(
    'div',
    {
      dataset: { role: 'card-anomaly-items-list' },
      style: {
        maxHeight: '185px',
        overflowY: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: '5px',
        padding: '1px 0'
      }
    },
    rows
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
        state.pendingCardPackConsent.status === 'risky_confirm' ||
        state.pendingCardPackConsent.status === 'blocked_notice' ||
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
    return el('div', { className: 'sec', style: { borderStyle: 'dashed', padding: '8px 10px' } }, [
      el('div', { className: 'row', style: { flexWrap: 'wrap', gap: '6px' } }, [
        el('span', { style: { fontSize: '11.4px', color: 'var(--muted)' } }, `已拒绝随卡配乐「${pc.charName || '当前角色'}」`),
        el(
          'button',
          { type: 'button', className: 'btn primary', style: { height: '25px' }, dataset: { act: 'approve-card-pack' } },
          '载入'
        )
      ])
    ]);
  }

  if (pc.status === 'risky_confirm' || pc.status === 'blocked_notice' || pc.status === 'all_blocked') {
    const riskyList = Array.isArray(pc.riskyUrlItems) ? pc.riskyUrlItems : [];
    const hardList = Array.isArray(pc.hardBlockedItems) ? pc.hardBlockedItems : [];
    const hasRisky = pc.status === 'risky_confirm' && riskyList.length > 0;
    const loadedOkCnt = Math.max(0, Number(pc.importedCompliantCount) || 0);

    return el('div', { className: 'consent-card', dataset: { role: 'card-consent-banner' } }, [
      el('div', { className: 'sec-hd' }, [
        el(
          'span',
          null,
          hasRisky
            ? `💡 「${pc.charName || '当前角色'}」随卡配乐链接提示`
            : `💡 「${pc.charName || '当前角色'}」部分随卡配乐未能导入`
        )
      ]),
      el('div', { style: { fontSize: '11.3px', lineHeight: '1.5', color: 'var(--fg)' } }, [
        loadedOkCnt > 0
          ? `已自动载入 ${loadedOkCnt} 首合规配乐。检测到以下曲目存在非白名单链接或格式异常：`
          : '检测到该角色卡携带的以下配乐存在非白名单链接或格式异常：'
      ]),
      createCardAnomalyItemsListNode(riskyList, hardList),
      hasRisky
        ? el(
            'div',
            { style: { fontSize: '10.8px', lineHeight: '1.45', color: 'var(--muted)' } },
            '提示：非白名单公网外链本身通过了基础音频格式检查，但加载时对方网站可见你的访问网络 IP，可自行选择跳过或继续导入。'
          )
        : null,
      el('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '6px', flexWrap: 'wrap' } }, [
        el(
          'button',
          {
            type: 'button',
            className: hasRisky && loadedOkCnt > 0 ? 'btn primary' : 'btn',
            style: { height: '27px' },
            dataset: { act: 'dismiss-card-anomaly' }
          },
          hasRisky ? (loadedOkCnt > 0 ? '跳过风险曲目' : '暂不导入') : '我知道了'
        ),
        hasRisky
          ? el(
              'button',
              {
                type: 'button',
                className: loadedOkCnt > 0 ? 'btn' : 'btn primary',
                style: { height: '27px' },
                dataset: { act: 'approve-card-risky-urls' }
              },
              `已知晓风险，继续导入 (${riskyList.length}首)`
            )
          : null
      ])
    ]);
  }

  const urlCnt =
    Math.max(0, Number(pc.trustedUrlCount || 0)) +
    (Array.isArray(pc.riskyUrlItems) ? pc.riskyUrlItems.length : 0);
  const locCnt = Math.max(0, Number(pc.localCount || 0));
  const locSizeTxt =
    locCnt > 0 && Number(pc.approxLocalBytes) > 0
      ? `（${formatBytes(pc.approxLocalBytes).replace(/\s+/g, '')}）`
      : '';
  let conciseBodyTxt = '';
  if (urlCnt > 0 && locCnt > 0) {
    conciseBodyTxt = `含 ${urlCnt} 首外链 + ${locCnt} 首本地${locSizeTxt}`;
  } else if (urlCnt > 0) {
    conciseBodyTxt = `含 ${urlCnt} 首外链`;
  } else {
    conciseBodyTxt = `含 ${locCnt} 首本地${locSizeTxt}`;
  }
  const dontAskChecked = Boolean(state && state.cardConfirmDontAskAgain);

  return el('div', { className: 'consent-card', dataset: { role: 'card-consent-banner' } }, [
    el('div', { className: 'sec-hd' }, [
      el('span', null, `发现随卡配乐「${pc.charName || '当前角色'}」`)
    ]),
    el('div', { style: { fontSize: '11.6px', lineHeight: '1.45', color: 'var(--fg)' } }, conciseBodyTxt),
    el('div', { style: { display: 'flex', gap: '8px', marginTop: '2px' } }, [
      el(
        'button',
        { type: 'button', className: 'btn', style: { height: '29px', flex: '1' }, dataset: { act: 'reject-card-pack' } },
        '拒绝'
      ),
      el(
        'button',
        { type: 'button', className: 'btn primary', style: { height: '29px', flex: '1' }, dataset: { act: 'approve-card-pack' } },
        '载入'
      )
    ]),
    el(
      'button',
      {
        type: 'button',
        className: `btn${dontAskChecked ? ' active' : ''}`,
        style: {
          height: '26px',
          width: '100%',
          fontSize: '11px',
          justifyContent: 'center',
          opacity: dontAskChecked ? '1' : '0.86'
        },
        dataset: { act: 'toggle-card-confirm-never-ask' },
        'aria-pressed': dontAskChecked ? 'true' : 'false'
      },
      `${dontAskChecked ? '☑' : '☐'} 以后新卡不再提示（可在设置恢复）`
    )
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
