/**
 * @module src/ui/shell/mini-bar
 * @layer UI Presentation (Layer 5)
 * @responsibility 胶囊型迷你播放条构建（含最右侧一键关闭按钮）、音波频谱状态同步与点击外部空白处自动收起回悬浮球机制
 * @dependencies ../../core/constants.js, ../theme/palettes.js, ../primitives/dom.js, ../primitives/controls.js, ./floating-orb.js
 * @publicExports createMiniBarElements, syncMiniBarDom, bindMiniBarOutsideTapCollapse
 */

import { LOOP_META } from '../../core/constants.js?v=1.2.18';
import { UI_ICONS, getUserAppIconSvg } from '../theme/palettes.js?v=1.2.18';
import { el, svgEl, replaceChildrenSafe } from '../primitives/dom.js?v=1.2.18';
import { createSoundWaveIcon, hasActivePendingCardConsent } from '../primitives/controls.js?v=1.2.18';
import { placeFixedElementByRightBottom } from './floating-orb.js?v=1.2.18';

export function createMiniBarElements(iconId = 'apple') {
  const dragIconEl = el(
    'span',
    { className: 'mini-drag candy-ic', title: '按住拖动位置，轻点非按键区域展开主页' },
    [svgEl(getUserAppIconSvg(iconId, 18))]
  );
  const eqEl = createSoundWaveIcon(false, 'mini-eq');
  eqEl.style.display = 'none';
  const titleEl = el(
    'div',
    {
      className: 'mini-title',
      dataset: { role: 'mini-title' },
      title: '轻点展开主页（也可点最右侧关闭按钮或空白处收起）'
    },
    '苹果喵音乐盒 · 点此展开'
  );
  const prevBtn = el(
    'button',
    { type: 'button', className: 'btn', style: { height: '26px', minWidth: '26px', padding: '0 6px' }, dataset: { act: 'prev-track' }, title: '上一首' },
    [svgEl(UI_ICONS.prev)]
  );
  const playBtn = el(
    'button',
    { type: 'button', className: 'btn primary', style: { height: '26px', minWidth: '26px', padding: '0 6px' }, dataset: { act: 'toggle-play' }, title: '播放 / 暂停' },
    [svgEl(UI_ICONS.play)]
  );
  const nextBtn = el(
    'button',
    { type: 'button', className: 'btn', style: { height: '26px', minWidth: '26px', padding: '0 6px' }, dataset: { act: 'next-track' }, title: '下一首' },
    [svgEl(UI_ICONS.next)]
  );
  const loopBtn = el(
    'button',
    { type: 'button', className: 'btn', style: { height: '26px', minWidth: '26px', padding: '0 6px' }, dataset: { act: 'cycle-loop' }, title: '切换循环/随机模式' },
    '🔁'
  );
  const closeBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn mini-close-btn',
      style: { height: '26px', minWidth: '26px', padding: '0 6px' },
      dataset: { act: 'close-mini' },
      title: '关闭迷你条'
    },
    [svgEl(UI_ICONS.close)]
  );

  const miniBarEl = el('div', { className: 'minibar', style: { display: 'none' } }, [
    dragIconEl,
    eqEl,
    titleEl,
    prevBtn,
    playBtn,
    nextBtn,
    loopBtn,
    closeBtn
  ]);

  return { miniBarEl, dragIconEl, eqEl, titleEl, playBtn, loopBtn, closeBtn };
}

export function syncMiniBarDom({ miniBarEl, dragIconEl, titleEl, playBtn, loopBtn, hostEl, state }) {
  if (!miniBarEl) return;
  const showMini = !state.modalOpen && Boolean(state.miniOpen);
  miniBarEl.style.display = showMini ? 'flex' : 'none';
  miniBarEl.classList.toggle('playing', Boolean(state.isPlaying));
  if (!showMini) return;

  const iconId = (state.settings && state.settings.iconId) || 'apple';
  if (dragIconEl && dragIconEl.__amRenderedIconId !== iconId) {
    dragIconEl.__amRenderedIconId = iconId;
    replaceChildrenSafe(dragIconEl, svgEl(getUserAppIconSvg(iconId, 18)));
  }

  const eqNode = miniBarEl.querySelector('.am-eq-bars');
  if (eqNode) {
    eqNode.style.display = state.currentTrack ? 'inline-flex' : 'none';
    eqNode.classList.toggle('playing', Boolean(state.currentTrack && state.isPlaying));
  }

  if (titleEl) {
    const consentPrefix = hasActivePendingCardConsent(state) ? '🛡️待确认随卡配乐 · ' : '';
    titleEl.textContent =
      consentPrefix + (state.currentTrack ? state.currentTrack.title : '苹果喵音乐盒 · 点此展开');
  }

  if (playBtn) {
    const wantPauseIcon = Boolean(state.isPlaying);
    if (playBtn.__amIsPlaying !== wantPauseIcon) {
      playBtn.__amIsPlaying = wantPauseIcon;
      replaceChildrenSafe(playBtn, svgEl(wantPauseIcon ? UI_ICONS.pause : UI_ICONS.play));
    }
  }

  if (loopBtn) {
    const loopInfo = LOOP_META[(state.settings && state.settings.loopMode) || 'list'] || LOOP_META.list;
    loopBtn.textContent = loopInfo.mini;
    loopBtn.title = loopInfo.tip;
  }

  const miniPos = (state.settings && state.settings.miniPos) || { right: 12, bottom: 86 };
  placeFixedElementByRightBottom(miniBarEl, hostEl, miniPos.right || 12, miniPos.bottom || 86);
}

export function bindMiniBarOutsideTapCollapse({ miniBarEl, hostEl, store, getLastMiniOpenedAt, onCollapse }) {
  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  if (!doc || !miniBarEl) return () => {};

  let outsideTapArmed = false;
  let outStartX = 0;
  let outStartY = 0;

  const isEventInsideMiniBar = (ev) => {
    if (ev.target === hostEl) return true;
    if (typeof ev.composedPath === 'function') {
      const path = ev.composedPath();
      if (path && (path.includes(miniBarEl) || path.includes(hostEl))) return true;
    }
    return false;
  };

  const onDocPointerDown = (ev) => {
    const st = store.getState();
    if (!st.miniOpen || st.modalOpen) {
      outsideTapArmed = false;
      return;
    }
    if (Date.now() - getLastMiniOpenedAt() < 220) {
      outsideTapArmed = false;
      return;
    }
    if (isEventInsideMiniBar(ev)) {
      outsideTapArmed = false;
      return;
    }
    outsideTapArmed = true;
    outStartX = ev.clientX || 0;
    outStartY = ev.clientY || 0;
  };

  const onDocPointerUp = (ev) => {
    if (!outsideTapArmed) return;
    outsideTapArmed = false;
    const st = store.getState();
    if (!st.miniOpen || st.modalOpen) return;
    if (Date.now() - getLastMiniOpenedAt() < 220) return;
    if (isEventInsideMiniBar(ev)) return;
    const dx = Math.abs((ev.clientX || 0) - outStartX);
    const dy = Math.abs((ev.clientY || 0) - outStartY);
    if (dx <= 10 && dy <= 10) {
      onCollapse();
    }
  };

  const onDocPointerCancel = () => {
    outsideTapArmed = false;
  };

  doc.addEventListener('pointerdown', onDocPointerDown, true);
  doc.addEventListener('pointerup', onDocPointerUp, true);
  doc.addEventListener('pointercancel', onDocPointerCancel, true);

  return function unbind() {
    doc.removeEventListener('pointerdown', onDocPointerDown, true);
    doc.removeEventListener('pointerup', onDocPointerUp, true);
    doc.removeEventListener('pointercancel', onDocPointerCancel, true);
  };
}
