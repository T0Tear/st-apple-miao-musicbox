/**
 * @module src/ui/shell/floating-orb
 * @layer UI Presentation (Layer 5)
 * @responsibility 圆形悬浮音乐盒小窗与切歌歌名小气泡（Pill）的构建、精确圆内点击命中检测、跨浏览器（Pointer + Touch）拖拽边界限位与状态同步
 * @dependencies ../theme/palettes.js, ../primitives/dom.js, ../primitives/controls.js
 * @publicExports getViewportSize, getContainingBlockOffset, placeFixedElementByRightBottom,
 *   bindFloatingDrag, createFloatingOrbElements, syncFloatingOrbDom, showOrbSwitchPill
 */

import { getUserAppIconSvg } from '../theme/palettes.js?v=1.2.17';
import { el, svgEl, replaceChildrenSafe } from '../primitives/dom.js?v=1.2.17';
import { hasActivePendingCardConsent } from '../primitives/controls.js?v=1.2.17';

function dist2D(dx, dy) {
  return typeof Math.hypot === 'function' ? Math.hypot(dx, dy) : Math.sqrt(dx * dx + dy * dy);
}

export function getViewportSize() {
  const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  const vv = win && win.visualViewport;
  const vw = Math.max(
    280,
    Math.round((vv && vv.width) || (win && win.innerWidth) || (doc && doc.documentElement && doc.documentElement.clientWidth) || 360)
  );
  const vh = Math.max(
    320,
    Math.round((vv && vv.height) || (win && win.innerHeight) || (doc && doc.documentElement && doc.documentElement.clientHeight) || 640)
  );
  return { vw, vh };
}

export function getContainingBlockOffset(hostEl) {
  if (!hostEl) return { ox: 0, oy: 0 };
  try {
    const r = hostEl.getBoundingClientRect();
    return { ox: Math.round(r.left || 0), oy: Math.round(r.top || 0) };
  } catch (_) {
    return { ox: 0, oy: 0 };
  }
}

export function placeFixedElementByRightBottom(targetEl, hostEl, rightPx, bottomPx) {
  if (!targetEl) return;
  const vp = getViewportSize();
  const off = getContainingBlockOffset(hostEl);
  const rect = targetEl.getBoundingClientRect();
  const w = Math.max(40, Math.round(rect.width || targetEl.offsetWidth || 44));
  const h = Math.max(36, Math.round(rect.height || targetEl.offsetHeight || 44));
  const clampedR = Math.max(6, Math.min(vp.vw - w - 6, Number(rightPx) || 16));
  const clampedB = Math.max(6, Math.min(vp.vh - h - 6, Number(bottomPx) || 100));
  const targetLeft = vp.vw - w - clampedR - off.ox;
  const targetTop = vp.vh - h - clampedB - off.oy;
  targetEl.style.left = `${targetLeft}px`;
  targetEl.style.top = `${targetTop}px`;
  targetEl.style.right = 'auto';
  targetEl.style.bottom = 'auto';
}

export function bindFloatingDrag({
  handleEl,
  positionTargetEl,
  hostEl,
  store,
  posKey,
  strictCircleHit = false,
  onSavePosition,
  onTapWithoutMove,
  onRecordTapTimestamp
}) {
  if (!handleEl || !positionTargetEl) return;
  const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
  const supportsPointer = Boolean(win && ('PointerEvent' in win || typeof globalThis.PointerEvent === 'function')) || !win;

  let dragging = false;
  let moved = false;
  let lastDraggedEndAt = 0;
  let startX = 0;
  let startY = 0;
  let downAt = 0;
  let activePid = null;
  let origRight = 16;
  let origBottom = 100;

  const isInsideExactTarget = (clientX, clientY) => {
    const rect = handleEl.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return false;
    if (strictCircleHit) {
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const radius = Math.min(rect.width, rect.height) / 2;
      return dist2D(clientX - cx, clientY - cy) <= radius;
    }
    return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  };

  const applyMove = (clientX, clientY) => {
    const dx = clientX - startX;
    const dy = clientY - startY;
    if (dist2D(dx, dy) > 5) moved = true;
    if (!moved) return;
    const vp = getViewportSize();
    const rect = positionTargetEl.getBoundingClientRect();
    const maxR = Math.max(8, vp.vw - Math.round(rect.width || 46) - 6);
    const maxB = Math.max(8, vp.vh - Math.round(rect.height || 46) - 6);
    const nextRight = Math.max(6, Math.min(maxR, origRight - dx));
    const nextBottom = Math.max(6, Math.min(maxB, origBottom - dy));
    store.updateSettings({ [posKey]: { right: Math.round(nextRight), bottom: Math.round(nextBottom) } }, 'ui:drag_move');
    placeFixedElementByRightBottom(positionTargetEl, hostEl, nextRight, nextBottom);
  };

  const finishDragOrTap = (clientX, clientY, rawEv) => {
    try { if (rawEv && rawEv.stopPropagation) rawEv.stopPropagation(); } catch (_) {}
    if (moved) {
      lastDraggedEndAt = Date.now();
      if (onSavePosition) onSavePosition();
    } else {
      const totalDist = dist2D(clientX - startX, clientY - startY);
      const elapsed = Date.now() - downAt;
      if (totalDist <= 5 && elapsed < 750 && isInsideExactTarget(clientX, clientY) && onTapWithoutMove) {
        try { if (rawEv && rawEv.preventDefault) rawEv.preventDefault(); } catch (_) {}
        if (onRecordTapTimestamp) onRecordTapTimestamp(Date.now());
        onTapWithoutMove();
      }
    }
  };

  if (supportsPointer) {
    handleEl.addEventListener('pointerdown', (ev) => {
      if (ev.button !== undefined && ev.button !== 0) return;
      if (ev.target && ev.target.closest && ev.target.closest('button')) return;
      if (!isInsideExactTarget(ev.clientX, ev.clientY)) return;
      ev.stopPropagation();
      dragging = true;
      moved = false;
      startX = ev.clientX;
      startY = ev.clientY;
      downAt = Date.now();
      activePid = ev.pointerId;
      const st = store.getState();
      const posObj = (st.settings && st.settings[posKey]) || { right: 16, bottom: 100 };
      origRight = Number(posObj.right) || 16;
      origBottom = Number(posObj.bottom) || 100;
      try { handleEl.setPointerCapture(ev.pointerId); } catch (_) {}
    });

    handleEl.addEventListener('pointermove', (ev) => {
      if (!dragging || (activePid !== null && ev.pointerId !== activePid)) return;
      ev.stopPropagation();
      applyMove(ev.clientX, ev.clientY);
    });

    handleEl.addEventListener('pointerup', (ev) => {
      if (!dragging || (activePid !== null && ev.pointerId !== activePid)) return;
      ev.stopPropagation();
      dragging = false;
      activePid = null;
      try { handleEl.releasePointerCapture(ev.pointerId); } catch (_) {}
      finishDragOrTap(ev.clientX, ev.clientY, ev);
    });

    handleEl.addEventListener('pointercancel', (ev) => {
      if (dragging) {
        try { if (ev && ev.stopPropagation) ev.stopPropagation(); } catch (_) {}
      }
      dragging = false;
      activePid = null;
    });

    // 关键隔离：移动端/桌面端在触发 PointerEvent 的同时仍会派发并发的 touchstart/touchmove/touchend/mousedown/mouseup/click；
    // 若不阻断冒泡，事件会穿透 Shadow Host 冒到 <html>，触发酒馆底层 $('html').on('touchstart mousedown') 误关用户正在编辑的抽屉！
    const stopCompanionTouchOrMouse = (ev) => {
      let cx = ev && ev.clientX;
      let cy = ev && ev.clientY;
      const t = (ev && ev.touches && ev.touches[0]) || (ev && ev.changedTouches && ev.changedTouches[0]);
      if (t) {
        cx = t.clientX;
        cy = t.clientY;
      }
      if (dragging || Date.now() - lastDraggedEndAt < 260 || (!strictCircleHit || isInsideExactTarget(cx || 0, cy || 0))) {
        try { ev.stopPropagation(); } catch (_) {}
      }
    };
    handleEl.addEventListener('touchstart', stopCompanionTouchOrMouse, { passive: true });
    handleEl.addEventListener('touchmove', stopCompanionTouchOrMouse, { passive: true });
    handleEl.addEventListener('touchend', stopCompanionTouchOrMouse);
    handleEl.addEventListener('touchcancel', stopCompanionTouchOrMouse);
    handleEl.addEventListener('mousedown', stopCompanionTouchOrMouse);
    handleEl.addEventListener('mouseup', stopCompanionTouchOrMouse);
  } else {
    let lastX = 0;
    let lastY = 0;
    handleEl.addEventListener('touchstart', (ev) => {
      const t = ev.touches && ev.touches[0];
      if (!t) return;
      if (ev.target && ev.target.closest && ev.target.closest('button')) return;
      if (!isInsideExactTarget(t.clientX, t.clientY)) return;
      ev.stopPropagation();
      dragging = true;
      moved = false;
      startX = lastX = t.clientX;
      startY = lastY = t.clientY;
      downAt = Date.now();
      const st = store.getState();
      const posObj = (st.settings && st.settings[posKey]) || { right: 16, bottom: 100 };
      origRight = Number(posObj.right) || 16;
      origBottom = Number(posObj.bottom) || 100;
    }, { passive: true });
    handleEl.addEventListener('touchmove', (ev) => {
      if (!dragging) return;
      ev.stopPropagation();
      const t = ev.touches && ev.touches[0];
      if (!t) return;
      lastX = t.clientX;
      lastY = t.clientY;
      applyMove(lastX, lastY);
    }, { passive: true });
    handleEl.addEventListener('touchend', (ev) => {
      if (!dragging) return;
      ev.stopPropagation();
      dragging = false;
      finishDragOrTap(lastX, lastY, ev);
    });
    handleEl.addEventListener('touchcancel', (ev) => {
      if (dragging) ev.stopPropagation();
      dragging = false;
    });
  }

  handleEl.addEventListener('click', (ev) => {
    if (Date.now() - lastDraggedEndAt < 260) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  });
}

export function createFloatingOrbElements(iconId = 'apple') {
  const pillEl = el('div', { className: 'pill' });
  const orbIcEl = el('span', { className: 'orb-ic' }, [svgEl(getUserAppIconSvg(iconId, 23))]);
  const consentDotEl = el('span', { className: 'orb-consent-dot', title: '发现随卡配乐待确认' });
  const orbEl = el('div', { className: 'orb', title: '打开苹果喵音乐盒' }, [orbIcEl, consentDotEl]);
  const orbWrapEl = el('div', { className: 'orb-wrap', style: { display: 'none' } }, [pillEl, orbEl]);
  return { orbWrapEl, orbEl, orbIcEl, pillEl };
}

export function syncFloatingOrbDom({ orbWrapEl, orbEl, orbIcEl, hostEl, state }) {
  if (!orbWrapEl || !orbEl) return;
  const showMini = !state.modalOpen && Boolean(state.miniOpen);
  const showOrb = !state.modalOpen && !showMini && Boolean(state.settings && state.settings.showFloatingOrb);

  orbWrapEl.style.display = showOrb ? 'flex' : 'none';
  const curMode = (state.settings && state.settings.theme) || 'auto';
  orbEl.classList.toggle('playing', Boolean(state.isPlaying));
  orbEl.classList.toggle('ducking', Boolean(state.isTtsSpeaking));
  orbEl.classList.toggle('has-consent', hasActivePendingCardConsent(state));
  orbEl.classList.toggle('orb-light', curMode === 'light');
  orbEl.classList.toggle('orb-dark', curMode === 'dark');
  orbEl.classList.toggle('orb-auto', curMode === 'auto');
  orbEl.classList.toggle('ic-accent', curMode === 'dark' && state.settings && state.settings.orbIconColor !== 'white');

  const iconId = (state.settings && state.settings.iconId) || 'apple';
  if (orbIcEl && orbIcEl.__amRenderedIconId !== iconId) {
    orbIcEl.__amRenderedIconId = iconId;
    replaceChildrenSafe(orbIcEl, svgEl(getUserAppIconSvg(iconId, 23)));
  }

  if (showOrb) {
    const orbPos = (state.settings && state.settings.orbPos) || { right: 16, bottom: 130 };
    placeFixedElementByRightBottom(orbWrapEl, hostEl, orbPos.right || 16, orbPos.bottom || 130);
  }
}

export function showOrbSwitchPill(pillEl, state, text, timerRefObj) {
  if (!pillEl) return;
  const vp = getViewportSize();
  const rightPos = Number(state.settings && state.settings.orbPos && state.settings.orbPos.right) || 16;
  pillEl.classList.toggle('flip-right', rightPos > vp.vw * 0.55);
  pillEl.textContent = text;
  pillEl.classList.add('visible');
  if (timerRefObj.timer) clearTimeout(timerRefObj.timer);
  timerRefObj.timer = setTimeout(() => {
    timerRefObj.timer = null;
    pillEl.classList.remove('visible');
  }, 3200);
}
