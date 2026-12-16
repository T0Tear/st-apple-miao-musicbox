/**
 * @module src/ui/shell/modal-chrome
 * @layer UI Presentation (Layer 5)
 * @responsibility 主窗口头部外壳（Topbar `苹果喵 8.0.0`、更新小红点、快捷缩放/窗口尺寸抽屉、
 *   参考包通栏无框底色播放栏：最左旋转黑胶唱片 + 完整歌名 + 精致紧凑圆形按键组，展开后仅显示角色名或全局音乐）
 * @dependencies ../../core/constants.js, ../../core/utils.js,
 *   ../theme/palettes.js, ../primitives/dom.js, ../primitives/controls.js, ./floating-orb.js
 * @publicExports shouldShowExtUpdateRedDot, computeModalDimensionsStyle, syncBackdropToViewport,
 *   bindCornerResizeGrip, renderModalChromeNode, updateModalProgressDom, syncNowTitleMarquee
 */

import {
  VERSION,
  EXT_TOPBAR_SHORT_NAME,
  LOOP_META
} from '../../core/constants.js?v=8.0.14';
import { formatTime } from '../../core/utils.js?v=8.0.14';
import { UI_ICONS, getUserAppIconSvg } from '../theme/palettes.js?v=8.0.14';
import { el, svgEl } from '../primitives/dom.js?v=8.0.14';
import {
  createSoundWaveIcon,
  createCustomSlider,
  updateCustomSliderDom
} from '../primitives/controls.js?v=8.0.14';
import { getViewportSize, getContainingBlockOffset } from './floating-orb.js?v=8.0.14';

export function shouldShowExtUpdateRedDot(state) {
  return Boolean(
    state &&
      state.settings &&
      state.settings.autoCheckExtUpdate &&
      state.extUpdateStatus &&
      state.extUpdateStatus.hasUpdate
  );
}

/**
 * 使用真实 CSS 像素 + `--am-scale` 比例放大替代非标准 CSS `zoom`，
 * 确保 Firefox / Safari / Android WebView 下滑块指针坐标 1:1 零偏移！
 */
export function computeModalDimensionsStyle(state) {
  const vp = getViewportSize();
  const settings = (state && state.settings) || {};
  const scalePct = Math.max(70, Math.min(140, Number(settings.uiScalePct) || 100));
  const scale = scalePct / 100;

  if (settings.isFullscreen) {
    return `width:${vp.vw}px;height:${vp.vh}px;max-width:${vp.vw}px;max-height:${vp.vh}px;`;
  }

  const maxAvailW = Math.max(270, vp.vw - 14);
  const maxAvailH = Math.max(260, vp.vh - 16);
  const preset = settings.sizePreset || 'normal';
  let targetW;
  let targetH;

  if (preset === 'custom' && Number(settings.customWidthPx) > 240 && Number(settings.customHeightPx) > 220) {
    targetW = Math.min(maxAvailW, Math.round(Number(settings.customWidthPx) * scale));
    targetH = Math.min(maxAvailH, Math.round(Number(settings.customHeightPx) * scale));
  } else if (preset === 'compact') {
    targetW = Math.min(maxAvailW, Math.round(430 * scale));
    targetH = Math.min(maxAvailH, Math.max(290, Math.floor(maxAvailH * 0.62)));
  } else if (preset === 'large') {
    targetW = Math.min(maxAvailW, Math.round(740 * scale));
    targetH = Math.min(maxAvailH, Math.floor(maxAvailH * 0.95));
  } else {
    targetW = Math.min(maxAvailW, Math.round(560 * scale));
    targetH = Math.min(maxAvailH, Math.floor(maxAvailH * 0.84));
  }

  return `width:${targetW}px;height:${targetH}px;max-width:${maxAvailW}px;max-height:${maxAvailH}px;`;
}

export function syncBackdropToViewport(backdropEl, hostEl) {
  if (!backdropEl) return;
  const vp = getViewportSize();
  const off = getContainingBlockOffset(hostEl);
  backdropEl.style.left = `${-off.ox}px`;
  backdropEl.style.top = `${-off.oy}px`;
  backdropEl.style.width = `${vp.vw}px`;
  backdropEl.style.height = `${vp.vh}px`;
}

export function bindCornerResizeGrip({ gripEl, modalEl, store, onSaveSettings, onResized }) {
  if (!gripEl || !modalEl) return;
  let resizing = false;
  let startX = 0;
  let startY = 0;
  let startUnscaledW = 0;
  let startUnscaledH = 0;

  gripEl.addEventListener('pointerdown', (ev) => {
    const st = store.getState();
    if (st.settings && st.settings.isFullscreen) return;
    ev.preventDefault();
    ev.stopPropagation();
    resizing = true;
    const scale = Math.max(0.7, Math.min(1.4, (Number(st.settings.uiScalePct) || 100) / 100));
    const rect = modalEl.getBoundingClientRect();
    startX = ev.clientX;
    startY = ev.clientY;
    startUnscaledW = Math.round(rect.width / scale);
    startUnscaledH = Math.round(rect.height / scale);
    try { gripEl.setPointerCapture(ev.pointerId); } catch (_) {}
  });

  gripEl.addEventListener('pointermove', (ev) => {
    if (!resizing) return;
    const st = store.getState();
    const scale = Math.max(0.7, Math.min(1.4, (Number(st.settings.uiScalePct) || 100) / 100));
    const vp = getViewportSize();
    const maxUnscaledW = Math.max(270, Math.floor((vp.vw - 14) / scale));
    const maxUnscaledH = Math.max(260, Math.floor((vp.vh - 16) / scale));
    const dx = (ev.clientX - startX) / scale;
    const dy = (ev.clientY - startY) / scale;
    const nextW = Math.max(270, Math.min(maxUnscaledW, Math.round(startUnscaledW + dx * 1.5)));
    const nextH = Math.max(260, Math.min(maxUnscaledH, Math.round(startUnscaledH + dy * 1.3)));
    store.updateSettings({
      sizePreset: 'custom',
      customWidthPx: nextW,
      customHeightPx: nextH
    }, 'ui:resize_grip');
    modalEl.setAttribute('style', computeModalDimensionsStyle(store.getState()));
    if (typeof onResized === 'function') onResized();
  });

  gripEl.addEventListener('pointerup', (ev) => {
    if (!resizing) return;
    resizing = false;
    try { gripEl.releasePointerCapture(ev.pointerId); } catch (_) {}
    if (onSaveSettings) onSaveSettings();
  });

  gripEl.addEventListener('pointercancel', () => {
    resizing = false;
  });
}

function getLoopSvgByMode(loopMode) {
  if (loopMode === 'single') return UI_ICONS.loopSingle || UI_ICONS.loopList;
  if (loopMode === 'shuffle') return UI_ICONS.loopShuffle || UI_ICONS.loopList;
  if (loopMode === 'folder') return UI_ICONS.loopFolder || UI_ICONS.loopList;
  return UI_ICONS.loopList;
}

export function renderModalChromeNode(state, currentTimeSec = 0, durationSec = 0) {
  const settings = state.settings || {};
  const themeMode = settings.theme || 'auto';
  const themeBtnMeta =
    themeMode === 'auto'
      ? { icon: UI_ICONS.palette, label: ' 随酒馆', tip: '当前：自动跟随酒馆美化配色（点击切换为日间浅色 / 夜间深色）' }
      : themeMode === 'light'
      ? { icon: UI_ICONS.sun, label: ' 日间', tip: '当前：日间浅色（点击切换为夜间深色 / 随酒馆美化）' }
      : { icon: UI_ICONS.moon, label: ' 夜间', tip: '当前：夜间深色（点击切换为自动跟随酒馆美化）' };

  const loopMode = settings.loopMode || 'list';
  const loopInfo = LOOP_META[loopMode] || LOOP_META.list;
  const curTrack = state.currentTrack;
  const isPlaying = Boolean(state.isPlaying);
  const collapsed = Boolean(settings.playerCollapsed);

  const nowTitle = curTrack
    ? curTrack.title || '未命名曲目'
    : '尚未播放曲目';

  // 展开后歌名下方仅简洁显示角色名字（全局则仅显示「全局音乐」），不再附加音源类型与循环模式后缀
  let scopeSubText = '';
  if (curTrack) {
    scopeSubText =
      !curTrack.charKey || curTrack.charKey === '__GLOBAL__'
        ? '全局音乐'
        : (curTrack.charName || (state.currentChar && state.currentChar.isCharacter && state.currentChar.name) || '角色音乐');
  } else {
    scopeSubText = state.currentChar && state.currentChar.isCharacter ? state.currentChar.name : '全局音乐';
  }

  const volPct = settings.muted ? 0 : Math.round((Number(settings.volume) || 0) * 100);
  const seekPct =
    durationSec > 0 ? Math.max(0, Math.min(100, Math.round((currentTimeSec / durationSec) * 100))) : 0;
  const scalePct = Math.max(70, Math.min(140, Number(settings.uiScalePct) || 100));
  const preset = settings.sizePreset || 'normal';
  const iconId = settings.iconId || 'apple';

  const topbarNode = el('div', { className: 'topbar' }, [
    el('div', { className: 'top-left' }, [
      el('button', { type: 'button', className: 'back-btn', dataset: { act: 'close-modal' } }, [
        svgEl(UI_ICONS.back),
        ' 返回'
      ]),
      el('span', { className: 'title-txt', style: { display: 'inline-flex', alignItems: 'center', gap: '5px' } }, [
        el('span', { className: 'candy-ic' }, [svgEl(getUserAppIconSvg(iconId, 18))]),
        el('span', null, EXT_TOPBAR_SHORT_NAME),
        el('span', { className: 'ver-wrap' }, [
          el('span', { className: 'ver-num' }, VERSION),
          shouldShowExtUpdateRedDot(state)
            ? el('span', {
                className: 'upd-dot',
                dataset: { role: 'topbar-upd-dot' },
                title: '检测到插件新版本，前往「设置 -> 检测插件更新与说明书」查看'
              })
            : null
        ])
      ])
    ]),
    el('div', { className: 'top-right' }, [
      el(
        'button',
        {
          type: 'button',
          className: `btn${settings.preferMiniMode ? ' active' : ''}`,
          dataset: { act: 'toggle-mini-mode' },
          title: settings.preferMiniMode
            ? '当前已开启迷你条常驻模式（点击可取消，恢复打开关闭均为主页）'
            : '开启迷你条常驻模式（默认打开关闭均为悬浮小条条）'
        },
        [svgEl(UI_ICONS.mini), ' 迷你条']
      ),
      el(
        'button',
        {
          type: 'button',
          className: `btn${!settings.toolbarCollapsed ? ' active' : ''}`,
          dataset: { act: 'toggle-toolbar' },
          title: '展开/收纳配色、缩放、窗口尺寸与全屏工具栏'
        },
        [svgEl(UI_ICONS.drawer)]
      )
    ])
  ]);

  const drawerNode = settings.toolbarCollapsed
    ? null
    : el('div', { className: 'tool-drawer' }, [
        el(
          'button',
          {
            type: 'button',
            className: `btn td-btn${themeMode === 'auto' ? ' active' : ''}`,
            dataset: { act: 'toggle-theme' },
            title: themeBtnMeta.tip
          },
          [svgEl(themeBtnMeta.icon), themeBtnMeta.label]
        ),
        el('span', { className: 'td-sep' }),
        el('button', { type: 'button', className: 'btn td-btn', dataset: { act: 'zoom-out' }, title: '缩小界面字号' }, 'A-'),
        el('button', { type: 'button', className: 'btn td-btn', dataset: { act: 'zoom-reset' }, title: '恢复 100% 比例' }, `${scalePct}%`),
        el('button', { type: 'button', className: 'btn td-btn', dataset: { act: 'zoom-in' }, title: '放大界面字号' }, 'A+'),
        el('span', { className: 'td-sep' }),
        el(
          'button',
          {
            type: 'button',
            className: `btn td-btn${!settings.isFullscreen && preset === 'compact' ? ' active' : ''}`,
            dataset: { act: 'size-preset', preset: 'compact' }
          },
          '小窗'
        ),
        el(
          'button',
          {
            type: 'button',
            className: `btn td-btn${!settings.isFullscreen && preset === 'normal' ? ' active' : ''}`,
            dataset: { act: 'size-preset', preset: 'normal' }
          },
          '标准'
        ),
        el(
          'button',
          {
            type: 'button',
            className: `btn td-btn${!settings.isFullscreen && preset === 'large' ? ' active' : ''}`,
            dataset: { act: 'size-preset', preset: 'large' }
          },
          '大窗'
        ),
        el(
          'button',
          {
            type: 'button',
            className: `btn td-btn${settings.isFullscreen ? ' active' : ''}`,
            dataset: { act: 'toggle-fs' },
            title: '全屏 / 退出全屏'
          },
          [svgEl(settings.isFullscreen ? UI_ICONS.exitFs : UI_ICONS.fullscreen), settings.isFullscreen ? ' 退全屏' : ' 全屏']
        )
      ]);

  const playerExpandedRows = collapsed
    ? null
    : el('div', { className: 'player-drop-body' }, [
        el('div', { className: 'seek-row' }, [
          el('span', { className: 'time-lbl', dataset: { role: 'cur-time' } }, formatTime(currentTimeSec)),
          createCustomSlider({ role: 'seek', valuePct: seekPct, showStepBtns: false }),
          el('span', { className: 'time-lbl', dataset: { role: 'dur-time' } }, formatTime(durationSec))
        ]),
        el('div', { className: 'vol-row' }, [
          el(
            'button',
            {
              type: 'button',
              className: `ctrl-btn sm${settings.muted || volPct === 0 ? ' danger-mute' : ''}`,
              dataset: { act: 'toggle-mute' },
              title: settings.muted ? '取消静音' : '静音 / 恢复'
            },
            [svgEl(settings.muted || volPct === 0 ? UI_ICONS.volOff : UI_ICONS.volOn)]
          ),
          createCustomSlider({ role: 'volume', valuePct: volPct, showStepBtns: false }),
          el('span', { className: 'time-lbl', dataset: { role: 'vol-pct-lbl' } }, `${volPct}%`)
        ])
      ]);

  const playerStripWrap = el('div', { className: 'player-strip-wrap' }, [
    el('div', { className: `player-strip${collapsed ? ' collapsed' : ''}` }, [
      el('div', { className: 'player-row1' }, [
        el('div', { className: 'deck-disc-and-meta' }, [
          createSoundWaveIcon(isPlaying && Boolean(curTrack), 'deck-eq'),
          el('div', { className: 'deck-track-info' }, [
            el('div', { className: 'deck-title-line', title: nowTitle }, [
              el('div', { className: 'now-title', dataset: { role: 'now-title-viewport' } }, [
                el('span', { className: 'now-title-track', dataset: { role: 'now-title-track' } }, nowTitle)
              ]),
              collapsed && state.isTtsSpeaking
                ? el('span', { className: 'duck-badge' }, '闪避中')
                : null
            ]),
            !collapsed
              ? el('div', { className: 'deck-sub-line' }, [
                  el('span', null, scopeSubText),
                  state.isTtsSpeaking
                    ? el('span', { className: 'duck-badge' }, `闪避中 ${Math.round(Number(settings.duckingPct) || 22)}%`)
                    : null
                ])
              : null
          ])
        ]),
        el('div', { className: 'deck-transport' }, [
          el(
            'button',
            {
              type: 'button',
              className: `ctrl-btn${loopMode !== 'list' ? ' active' : ''}`,
              dataset: { act: 'cycle-loop' },
              title: loopInfo.tip
            },
            [svgEl(getLoopSvgByMode(loopMode))]
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'ctrl-btn',
              dataset: { act: 'prev-track' },
              title: '上一首'
            },
            [svgEl(UI_ICONS.prev)]
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'ctrl-btn play-hero',
              dataset: { act: 'toggle-play' },
              title: isPlaying ? '暂停' : '播放'
            },
            [svgEl(isPlaying ? UI_ICONS.pause : UI_ICONS.play)]
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'ctrl-btn',
              dataset: { act: 'next-track' },
              title: '下一首'
            },
            [svgEl(UI_ICONS.next)]
          ),
          el(
            'button',
            {
              type: 'button',
              className: `ctrl-btn${!collapsed ? ' active' : ''}`,
              dataset: { act: 'toggle-player-strip' },
              title: collapsed ? '展开进度与音量滑块' : '收起进度与音量滑块'
            },
            [svgEl(collapsed ? UI_ICONS.chevDown : UI_ICONS.chevUp)]
          )
        ])
      ]),
      playerExpandedRows
    ])
  ]);

  const tabsNode = el('div', { className: 'tabs', role: 'tablist' }, [
    el(
      'button',
      { type: 'button', className: `tab${state.activeTab === 'library' ? ' active' : ''}`, dataset: { act: 'switch-tab', tab: 'library' } },
      [el('span', null, '🎧 曲库')]
    ),
    el(
      'button',
      { type: 'button', className: `tab${state.activeTab === 'plot' ? ' active' : ''}`, dataset: { act: 'switch-tab', tab: 'plot' } },
      [el('span', null, '⚙️ 设置')]
    ),
    el(
      'button',
      { type: 'button', className: `tab${state.activeTab === 'cache' ? ' active' : ''}`, dataset: { act: 'switch-tab', tab: 'cache' } },
      [el('span', null, '🧹 缓存')]
    ),
    el(
      'button',
      { type: 'button', className: `tab${state.activeTab === 'pack' ? ' active' : ''}`, dataset: { act: 'switch-tab', tab: 'pack' } },
      [el('span', null, '📦 打包导出')]
    )
  ]);

  return [topbarNode, drawerNode, playerStripWrap, tabsNode];
}

/**
 * 顶部播放栏超长歌名智能无缝滚动同步：
 * 仅当歌名真实宽度超出可用容器宽度时才挂载 .is-marquee 与 CSS ::after 镜像跑马灯；
 * 短歌名保持完全静止且 DOM 仅单份文本（不影响 textContent 读取）。
 */
export function syncNowTitleMarquee(uiRoot) {
  if (!uiRoot || typeof uiRoot.querySelector !== 'function') return false;
  const viewportEl = uiRoot.querySelector('[data-role="now-title-viewport"]') || uiRoot.querySelector('.now-title');
  const trackEl = viewportEl && typeof viewportEl.querySelector === 'function'
    ? viewportEl.querySelector('[data-role="now-title-track"]')
    : null;
  if (!viewportEl || !trackEl) return false;

  if (viewportEl.classList) viewportEl.classList.remove('is-marquee');
  if (typeof trackEl.removeAttribute === 'function') trackEl.removeAttribute('data-marquee-text');

  const boxW = Number(viewportEl.clientWidth) || 0;
  const textW = Number(trackEl.scrollWidth) || 0;
  if (!(boxW > 8) || !(textW > boxW + 1)) {
    return false;
  }

  const titleText = String(trackEl.textContent || '');
  if (!titleText) return false;

  const gapPx = 36;
  const shiftPx = Math.ceil(textW + gapPx);
  const durSec = Math.max(5.5, Math.min(22, shiftPx / 32));
  if (typeof trackEl.setAttribute === 'function') {
    trackEl.setAttribute('data-marquee-text', titleText);
  }
  if (viewportEl.style && typeof viewportEl.style.setProperty === 'function') {
    viewportEl.style.setProperty('--am-marquee-shift', `-${shiftPx}px`);
    viewportEl.style.setProperty('--am-marquee-dur', `${durSec.toFixed(2)}s`);
  }
  if (viewportEl.classList) viewportEl.classList.add('is-marquee');
  return true;
}

export function updateModalProgressDom(uiRoot, currentTimeSec, durationSec) {
  if (!uiRoot) return;
  const curEl = uiRoot.querySelector('[data-role="cur-time"]');
  const durEl = uiRoot.querySelector('[data-role="dur-time"]');
  const seekWrap = uiRoot.querySelector('[data-cslider="seek"]');
  if (curEl) {
    const nextCur = formatTime(currentTimeSec);
    if (curEl.textContent !== nextCur) curEl.textContent = nextCur;
  }
  if (durEl) {
    const nextDur = formatTime(durationSec);
    if (durEl.textContent !== nextDur) durEl.textContent = nextDur;
  }
  if (seekWrap && Number.isFinite(durationSec) && durationSec > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((currentTimeSec / durationSec) * 100)));
    if (seekWrap.__amLastPct !== pct) {
      seekWrap.__amLastPct = pct;
      updateCustomSliderDom(seekWrap, pct);
    }
  }
}
