/**
 * @module src/integrations/qr-helper-bridge
 * @layer Host Integrations (Layer 4)
 * @responsibility 纯内存/运行态 QR助手 与原生酒馆 `#qr--bar` 快捷按钮组挂载同步（零持久化脚本写入、自动防 QR助手 双重重复显示、卸载刷新零残留）
 * @dependencies ../core/constants.js, ../core/utils.js, ./st-context.js
 * @publicExports QR_GROUP_DOM_ID, QR_BTN_DOM_ID, TH_QR_BRIDGE_SCRIPT_ID, LEGACY_TH_QR_BRIDGE_IDS, isOurThBridgeItem, purgeTavernHelperQrBridgeScriptStatic, primeTavernHelperButtonShimEarly, createQrHelperBridge
 */

import {
  EXT_DISPLAY_NAME,
  QR_MAIN_OPEN_BUTTON,
  QR_CUSTOM_ACTION_CATALOG,
  ALL_QR_POSSIBLE_BUTTONS
} from '../core/constants.js?v=1.2.18';
import { sanitizeQrCustomActions } from '../core/utils.js?v=1.2.18';
import { getSTContext } from './st-context.js?v=1.2.18';

export const QR_GROUP_DOM_ID = 'st_apple_miao_qr_buttons';
export const QR_BTN_DOM_ID = 'st_apple_miao_qr_btn';
export const TH_QR_BRIDGE_SCRIPT_ID = 'st-apple-miao-qr-bridge-v6';
export const LEGACY_TH_QR_BRIDGE_IDS = Object.freeze([
  'st-apple-miao-qr-bridge-v1',
  'st-apple-miao-qr-bridge-v2',
  'st-apple-miao-qr-bridge-v3',
  'st-apple-miao-qr-bridge-v4',
  'st-apple-miao-qr-bridge-v5'
]);

let externalQrConsumerDetected = false;
let activeShimDelegate = null;

function getTavernHelperApi() {
  try {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    return win && win.TavernHelper ? win.TavernHelper : null;
  } catch (_) {
    return null;
  }
}

function hideMountedDomQrGroupForAggregator() {
  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  if (!doc || typeof doc.getElementById !== 'function') return;
  const grp = doc.getElementById(QR_GROUP_DOM_ID);
  if (grp) {
    grp.style.display = 'none';
    grp.setAttribute('data-am-qr-folded', '1');
  }
}

export function primeTavernHelperButtonShimEarly() {
  const th = getTavernHelperApi();
  if (!th || typeof th.getAllEnabledScriptButtons !== 'function') return false;
  if (th.getAllEnabledScriptButtons.__appleMiaoWrapped) return true;

  const origGetBtns = th.getAllEnabledScriptButtons.bind(th);
  const wrapped = () => {
    externalQrConsumerDetected = true;
    hideMountedDomQrGroupForAggregator();
    const rawBase = origGetBtns();
    const base = rawBase && typeof rawBase === 'object' ? Object.assign({}, rawBase) : {};
    if (typeof activeShimDelegate === 'function') {
      activeShimDelegate(base);
    }
    return base;
  };
  wrapped.__appleMiaoWrapped = true;
  wrapped.__appleMiaoOrig = origGetBtns;
  try {
    th.getAllEnabledScriptButtons = wrapped;
    return true;
  } catch (_) {
    return false;
  }
}

export function isOurThBridgeItem(it) {
  return Boolean(
    it &&
      it.type === 'script' &&
      (it.id === TH_QR_BRIDGE_SCRIPT_ID ||
        it.id === QR_GROUP_DOM_ID ||
        LEGACY_TH_QR_BRIDGE_IDS.includes(it.id) ||
        (it.data && it.data.__appleMiaoQrBridge))
  );
}

function stripOurBridgeFromScriptTrees(trees) {
  if (!Array.isArray(trees)) return { cleaned: [], removedCount: 0 };
  let removedCount = 0;
  const cleaned = [];
  for (let i = 0; i < trees.length; i++) {
    const it = trees[i];
    if (isOurThBridgeItem(it)) {
      removedCount++;
      continue;
    }
    if (it && it.type === 'folder' && Array.isArray(it.scripts)) {
      const sub = it.scripts.filter((child) => !isOurThBridgeItem(child));
      if (sub.length !== it.scripts.length) {
        removedCount += it.scripts.length - sub.length;
        cleaned.push(Object.assign({}, it, { scripts: sub }));
        continue;
      }
    }
    cleaned.push(it);
  }
  return { cleaned, removedCount };
}

export function purgeTavernHelperQrBridgeScriptStatic() {
  const th = getTavernHelperApi();
  if (!th) return false;
  let purgedAny = false;
  const scopes = ['global', 'preset', 'character'];
  for (let s = 0; s < scopes.length; s++) {
    const scopeType = scopes[s];
    try {
      if (typeof th.getScriptTrees === 'function') {
        const trees = th.getScriptTrees({ type: scopeType });
        if (!Array.isArray(trees)) continue;
        const { cleaned, removedCount } = stripOurBridgeFromScriptTrees(trees);
        if (removedCount === 0) continue;
        if (typeof th.updateScriptTreesWith === 'function') {
          th.updateScriptTreesWith((cur) => stripOurBridgeFromScriptTrees(cur).cleaned, { type: scopeType });
          purgedAny = true;
        } else if (typeof th.replaceScriptTrees === 'function') {
          th.replaceScriptTrees(cleaned, { type: scopeType });
          purgedAny = true;
        }
      } else if (scopeType === 'global' && typeof th.updateScriptTreesWith === 'function') {
        th.updateScriptTreesWith((cur) => stripOurBridgeFromScriptTrees(cur).cleaned, { type: 'global' });
      }
    } catch (_) {}
  }
  return purgedAny;
}

function areSiblingQrGroupsFoldedByHelper(qrBar) {
  if (!qrBar || !qrBar.children) return false;
  const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
  const getCS = win && typeof win.getComputedStyle === 'function' ? win.getComputedStyle.bind(win) : null;
  let qrBarComputedHidden = false;
  if (getCS) {
    try {
      qrBarComputedHidden = getCS(qrBar).display === 'none';
    } catch (_) {}
  }
  let nonEmptySibCount = 0;
  let hiddenSibCount = 0;
  for (let i = 0; i < qrBar.children.length; i++) {
    const sib = qrBar.children[i];
    if (!sib || sib.id === QR_GROUP_DOM_ID) continue;
    if (!sib.classList || !sib.classList.contains('qr--buttons')) continue;
    const hasChildBtn = Boolean(
      (sib.querySelector && sib.querySelector('.qr--button')) || (sib.children && sib.children.length > 0)
    );
    if (!hasChildBtn) continue;
    nonEmptySibCount++;
    let isHidden = Boolean((sib.style && sib.style.display === 'none') || sib.hidden);
    if (!isHidden && getCS && !qrBarComputedHidden) {
      try {
        isHidden = getCS(sib).display === 'none';
      } catch (_) {}
    }
    if (isHidden) hiddenSibCount++;
  }
  return nonEmptySibCount > 0 && hiddenSibCount === nonEmptySibCount;
}

export function createQrHelperBridge({ store, actions, onSyncWandMenu }) {
  let isDestroyed = false;
  let qrDomObserver = null;
  let qrResyncTimer = null;
  let qrRetryTimers = [];
  let unhookQrDelegatedClick = null;
  let unhookQrShimEvent = null;
  let lastDomAction = { act: '', at: 0 };
  let lastBusAction = { act: '', at: 0 };

  function getActiveQrSuiteButtons() {
    const selectedActs = sanitizeQrCustomActions(store.getState().settings.qrCustomActions);
    const customBtns = [];
    selectedActs.forEach((actId) => {
      const meta = QR_CUSTOM_ACTION_CATALOG.find((c) => c.act === actId);
      if (meta) customBtns.push(meta);
    });
    return [QR_MAIN_OPEN_BUTTON, ...customBtns];
  }

  function executeQrQuickAction(actName, ev, channel = 'direct') {
    if (ev) {
      try { ev.preventDefault(); } catch (_) {}
      try { ev.stopPropagation(); } catch (_) {}
    }
    if (isDestroyed || !actions) return;

    const now = Date.now();
    if (channel === 'dom') {
      if (lastBusAction.act === actName && now - lastBusAction.at < 60) return;
      lastDomAction = { act: actName, at: now };
    } else if (channel === 'bus') {
      if (lastDomAction.act === actName && now - lastDomAction.at < 60) return;
      lastBusAction = { act: actName, at: now };
    }

    if (actName !== 'play' && actions.unlockAudio) actions.unlockAudio();

    if (actName === 'play') actions.togglePlayPause();
    else if (actName === 'next') actions.playNextTrack(true);
    else if (actName === 'prev') actions.playPreviousTrack(true);
    else if (actName === 'float') actions.toggleFloatingOrbVisibility();
    else if (actName === 'mute') actions.toggleMute();
    else if (actName === 'loop') actions.cycleLoopMode();
    else if (actName === 'reset_pos') actions.resetFloatingPosition();
    else actions.openModal();
  }

  function detachTavernHelperButtonShim(resetDetectedFlag = false) {
    activeShimDelegate = null;
    if (resetDetectedFlag) {
      externalQrConsumerDetected = false;
    }
    if (unhookQrShimEvent) {
      try { unhookQrShimEvent(); } catch (_) {}
      unhookQrShimEvent = null;
    }
    const th = getTavernHelperApi();
    if (
      th &&
      typeof th.getAllEnabledScriptButtons === 'function' &&
      th.getAllEnabledScriptButtons.__appleMiaoWrapped &&
      typeof th.getAllEnabledScriptButtons.__appleMiaoOrig === 'function'
    ) {
      try {
        th.getAllEnabledScriptButtons = th.getAllEnabledScriptButtons.__appleMiaoOrig;
      } catch (_) {}
    }
  }

  function syncTavernHelperButtonShim(shouldEnable) {
    if (!shouldEnable) {
      detachTavernHelperButtonShim(false);
      return false;
    }
    if (!primeTavernHelperButtonShimEarly()) {
      activeShimDelegate = null;
      return false;
    }

    activeShimDelegate = (base) => {
      const wantQr = !isDestroyed && Boolean(store.getState().settings.showQrQuickBtn !== false);
      if (wantQr && !base[QR_GROUP_DOM_ID] && !base[TH_QR_BRIDGE_SCRIPT_ID]) {
        const liveBtns = getActiveQrSuiteButtons();
        base[QR_GROUP_DOM_ID] = liveBtns.map((sb) => ({ button_id: sb.domId, button_name: sb.name }));
      }
    };

    const th = getTavernHelperApi();
    if (!unhookQrShimEvent) {
      const offs = [];
      const ctx = getSTContext();
      const hasStEventSource = Boolean(ctx && ctx.eventSource && typeof ctx.eventSource.on === 'function');
      const hasThEventOn = Boolean(th && typeof th.eventOn === 'function');
      if (hasStEventSource || hasThEventOn) {
        ALL_QR_POSSIBLE_BUTTONS.forEach((sb) => {
          const fn = () => executeQrQuickAction(sb.act, null, 'bus');
          const eventIds = sb.domId && sb.domId !== sb.evtId ? [sb.domId, sb.evtId] : [sb.evtId];
          eventIds.forEach((eid) => {
            if (hasStEventSource) {
              ctx.eventSource.on(eid, fn);
              offs.push(() => {
                if (typeof ctx.eventSource.removeListener === 'function') {
                  ctx.eventSource.removeListener(eid, fn);
                }
              });
            }
            if (hasThEventOn) {
              try {
                const handle = th.eventOn(eid, fn);
                offs.push(() => {
                  if (handle && typeof handle.stop === 'function') handle.stop();
                  else if (typeof th.eventRemoveListener === 'function') th.eventRemoveListener(eid, fn);
                });
              } catch (_) {}
            }
          });
        });
        unhookQrShimEvent = () =>
          offs.forEach((f) => {
            try { f(); } catch (_) {}
          });
      }
    }
    return true;
  }

  function removeQrHelperQuickButtonFromDom() {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    if (!doc) return;
    try {
      const grp = doc.getElementById(QR_GROUP_DOM_ID);
      if (grp) grp.remove();
      const orphanBtns = doc.querySelectorAll(`[data-apple-miao-qr], #${QR_BTN_DOM_ID}`);
      for (let i = 0; i < orphanBtns.length; i++) {
        orphanBtns[i].remove();
      }
      const qrBar = doc.getElementById('qr--bar');
      if (
        qrBar &&
        qrBar.getAttribute('data-apple-miao-created-qrbar') === '1' &&
        qrBar.children &&
        qrBar.children.length === 0
      ) {
        qrBar.remove();
      }
    } catch (_) {}
  }

  function syncQrHelperQuickButton() {
    if (isDestroyed) return;
    if (onSyncWandMenu) onSyncWandMenu();

    purgeTavernHelperQrBridgeScriptStatic();

    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const shouldShow = Boolean(store.getState().settings.showQrQuickBtn !== false);

    if (win && win.__ST_APPLE_MIAO_BGM_EXT__) {
      win.__ST_APPLE_MIAO_BGM_EXT__.__wantQrBtn = shouldShow;
      win.__ST_APPLE_MIAO_BGM_EXT__.__getActiveQrButtons = getActiveQrSuiteButtons;
    }

    if (!shouldShow) {
      syncTavernHelperButtonShim(false);
      removeQrHelperQuickButtonFromDom();
      return;
    }

    syncTavernHelperButtonShim(true);
    if (!doc) return;

    let qrBar = doc.getElementById('qr--bar');
    if (!qrBar) {
      const sendForm = doc.getElementById('send_form');
      if (sendForm) {
        qrBar = doc.createElement('div');
        qrBar.id = 'qr--bar';
        qrBar.className = 'flex-container flexGap5';
        qrBar.setAttribute('data-apple-miao-created-qrbar', '1');
        sendForm.insertBefore(qrBar, sendForm.firstChild);
      }
    }
    if (!qrBar) return;

    const shouldHideRawDomForQrHelper =
      externalQrConsumerDetected || areSiblingQrGroupsFoldedByHelper(qrBar);

    const activeSuite = getActiveQrSuiteButtons();
    const desiredKey = activeSuite.map((b) => b.act).join(',');
    const existingGrp = doc.getElementById(QR_GROUP_DOM_ID);
    if (
      existingGrp &&
      existingGrp.getAttribute('data-qr-combo-sig') === desiredKey &&
      existingGrp.querySelectorAll('[data-apple-miao-qr]').length === activeSuite.length
    ) {
      // 严禁把已被 QR助手 折叠隐藏 (style.display === 'none') 的按钮组强行设回可见，防止输入框上方与 QR助手 抽屉双重显示
      if (shouldHideRawDomForQrHelper) {
        existingGrp.style.display = 'none';
        existingGrp.setAttribute('data-am-qr-folded', '1');
      }
      return;
    }

    const wasExternallyHidden = Boolean(
      existingGrp && existingGrp.style && existingGrp.style.display === 'none'
    );
    let grp = existingGrp;
    if (!grp) {
      grp = doc.createElement('div');
      grp.id = QR_GROUP_DOM_ID;
      grp.className = 'qr--buttons';
      grp.setAttribute('data-st-apple-miao-qr-wrap', '1');
      grp.setAttribute('data-script-name', EXT_DISPLAY_NAME);
      grp.setAttribute('aria-label', EXT_DISPLAY_NAME);
    }
    grp.setAttribute('data-qr-combo-sig', desiredKey);
    if (shouldHideRawDomForQrHelper || wasExternallyHidden) {
      grp.style.display = 'none';
      grp.setAttribute('data-am-qr-folded', '1');
    }
    grp.replaceChildren();

    activeSuite.forEach((sb) => {
      const btn = doc.createElement('div');
      btn.id = sb.domId;
      btn.className = 'qr--button menu_button interactable';
      btn.tabIndex = 0;
      btn.setAttribute('role', 'button');
      btn.setAttribute('data-apple-miao-qr', sb.act);
      btn.title = sb.name;
      const lbl = doc.createElement('div');
      lbl.className = 'qr--button-label';
      lbl.textContent = sb.name;
      btn.appendChild(lbl);
      btn.addEventListener('click', (ev) => executeQrQuickAction(sb.act, ev, 'dom'));
      if (win && typeof win.jQuery === 'function') {
        try {
          win.jQuery(btn).off('click.applemiao').on('click.applemiao', (e) => executeQrQuickAction(sb.act, e, 'dom'));
        } catch (_) {}
      }
      grp.appendChild(btn);
    });

    if (!grp.parentNode) {
      qrBar.appendChild(grp);
    }
  }

  function mount() {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    syncQrHelperQuickButton();

    qrRetryTimers = [650, 1800, 4200].map((ms) =>
      setTimeout(() => {
        if (!isDestroyed) syncQrHelperQuickButton();
      }, ms)
    );

    if (!doc || !win) return;
    const delegatedHandler = (ev) => {
      const hit = ev.target && ev.target.closest ? ev.target.closest('[data-apple-miao-qr]') : null;
      if (!hit) return;
      const qAct = hit.getAttribute('data-apple-miao-qr') || 'open';
      executeQrQuickAction(qAct, ev, 'dom');
    };
    doc.addEventListener('click', delegatedHandler, true);
    unhookQrDelegatedClick = () => doc.removeEventListener('click', delegatedHandler, true);

    if (typeof win.MutationObserver === 'function') {
      let currentObservedRoot = doc.getElementById('send_form') || doc.body || doc.documentElement;
      if (currentObservedRoot) {
        qrDomObserver = new win.MutationObserver(() => {
          if (isDestroyed) return;
          const sendFormEl = doc.getElementById('send_form');
          if (sendFormEl && currentObservedRoot !== sendFormEl && qrDomObserver) {
            try {
              qrDomObserver.disconnect();
              qrDomObserver.observe(sendFormEl, { childList: true, subtree: true });
              currentObservedRoot = sendFormEl;
            } catch (_) {}
          }
          if (store.getState().settings.showQrQuickBtn === false) return;
          if (doc.getElementById(QR_BTN_DOM_ID)) return;
          if (qrResyncTimer) clearTimeout(qrResyncTimer);
          qrResyncTimer = setTimeout(() => {
            qrResyncTimer = null;
            syncQrHelperQuickButton();
          }, 150);
        });
        try {
          qrDomObserver.observe(currentObservedRoot, { childList: true, subtree: true });
        } catch (_) {}
      }
    }
  }

  function destroy() {
    isDestroyed = true;
    qrRetryTimers.forEach((tid) => clearTimeout(tid));
    qrRetryTimers = [];
    if (qrResyncTimer) {
      clearTimeout(qrResyncTimer);
      qrResyncTimer = null;
    }
    if (qrDomObserver) {
      try { qrDomObserver.disconnect(); } catch (_) {}
      qrDomObserver = null;
    }
    if (unhookQrDelegatedClick) {
      unhookQrDelegatedClick();
      unhookQrDelegatedClick = null;
    }
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (win && win.__ST_APPLE_MIAO_BGM_EXT__) {
      win.__ST_APPLE_MIAO_BGM_EXT__.__wantQrBtn = false;
    }
    detachTavernHelperButtonShim(true);
    purgeTavernHelperQrBridgeScriptStatic();
    removeQrHelperQuickButtonFromDom();
  }

  return {
    mount,
    destroy,
    syncQrHelperQuickButton,
    getActiveQrSuiteButtons,
    executeQrQuickAction
  };
}
