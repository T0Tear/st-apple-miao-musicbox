/**
 * @module src/integrations/qr-helper-bridge
 * @layer Host Integrations (Layer 4)
 * @responsibility TavernHelper 脚本树桥接 (`st-apple-miao-qr-bridge-v6`, 兼容清理 v1~v5) 与原生酒馆 `#qr--bar` 自定义快捷按钮组同步
 * @dependencies ../core/constants.js, ../core/utils.js, ./st-context.js
 * @publicExports TH_QR_BRIDGE_SCRIPT_ID, LEGACY_TH_QR_BRIDGE_IDS, purgeTavernHelperQrBridgeScriptStatic, createQrHelperBridge
 */

import {
  VERSION,
  EXT_DISPLAY_NAME,
  QR_MAIN_OPEN_BUTTON,
  QR_CUSTOM_ACTION_CATALOG,
  ALL_QR_POSSIBLE_BUTTONS
} from '../core/constants.js?v=8.0.14';
import { sanitizeQrCustomActions } from '../core/utils.js?v=8.0.14';
import { getSTContext } from './st-context.js?v=8.0.14';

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

function getTavernHelperApi() {
  try {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    return win && win.TavernHelper ? win.TavernHelper : null;
  } catch (_) {
    return null;
  }
}

export function isOurThBridgeItem(it) {
  return Boolean(
    it &&
      it.type === 'script' &&
      (it.id === TH_QR_BRIDGE_SCRIPT_ID ||
        LEGACY_TH_QR_BRIDGE_IDS.includes(it.id) ||
        (it.data && it.data.__appleMiaoQrBridge))
  );
}

export function purgeTavernHelperQrBridgeScriptStatic() {
  const th = getTavernHelperApi();
  if (!th) return;
  try {
    if (typeof th.updateScriptTreesWith === 'function') {
      th.updateScriptTreesWith(
        (scripts) => (Array.isArray(scripts) ? scripts : []).filter((it) => !isOurThBridgeItem(it)),
        { type: 'global' }
      );
    } else if (typeof th.getScriptTrees === 'function' && typeof th.replaceScriptTrees === 'function') {
      const trees = th.getScriptTrees({ type: 'global' });
      if (Array.isArray(trees)) {
        th.replaceScriptTrees(trees.filter((it) => !isOurThBridgeItem(it)), { type: 'global' });
      }
    }
  } catch (_) {}
}

function buildTavernHelperBridgeScriptContent() {
  return [
    '(function () {',
    '  var callExt = function (method, arg) {',
    '    var topW = (typeof window.parent !== "undefined" && window.parent) ? window.parent : window;',
    '    var ext = topW.__ST_APPLE_MIAO_BGM_EXT__ || window.__ST_APPLE_MIAO_BGM_EXT__;',
    '    if (ext && typeof ext[method] === "function") ext[method](arg);',
    '  };',
    '  var onBtn = function (name, fn) {',
    '    if (typeof eventOnButton === "function") { eventOnButton(name, fn); return; }',
    '    if (typeof eventOn === "function" && typeof getButtonEvent === "function") { eventOn(getButtonEvent(name), fn); }',
    '  };',
    '  onBtn("🍎 苹果喵音乐盒", function () { callExt("openModal"); });',
    '  onBtn("播放/暂停", function () { callExt("togglePlayPause"); });',
    '  onBtn("下一首", function () { callExt("playNextTrack", true); });',
    '  onBtn("上一首", function () { callExt("playPreviousTrack", true); });',
    '  onBtn("悬浮球", function () { callExt("toggleFloatingOrbVisibility"); });',
    '  onBtn("静音", function () { callExt("toggleMute"); });',
    '  onBtn("切换循环模式", function () { callExt("cycleLoopMode"); });',
    '  onBtn("重置悬浮窗位置", function () { callExt("resetFloatingPosition"); });',
    '})();'
  ].join('\n');
}

export function createQrHelperBridge({ store, actions, onSyncWandMenu }) {
  let isDestroyed = false;
  let qrDomObserver = null;
  let qrResyncTimer = null;
  let qrRetryTimers = [];
  let unhookQrDelegatedClick = null;
  let unhookQrShimEvent = null;

  function getActiveQrSuiteButtons() {
    const selectedActs = sanitizeQrCustomActions(store.getState().settings.qrCustomActions);
    const customBtns = [];
    selectedActs.forEach((actId) => {
      const meta = QR_CUSTOM_ACTION_CATALOG.find((c) => c.act === actId);
      if (meta) customBtns.push(meta);
    });
    return [QR_MAIN_OPEN_BUTTON, ...customBtns];
  }

  function executeQrQuickAction(actName, ev) {
    if (ev) {
      try { ev.preventDefault(); } catch (_) {}
      try { ev.stopPropagation(); } catch (_) {}
    }
    if (isDestroyed || !actions) return;
    if (actions.unlockAudio) actions.unlockAudio();

    if (actName === 'play') actions.togglePlayPause();
    else if (actName === 'next') actions.playNextTrack(true);
    else if (actName === 'prev') actions.playPreviousTrack(true);
    else if (actName === 'float') actions.toggleFloatingOrbVisibility();
    else if (actName === 'mute') actions.toggleMute();
    else if (actName === 'loop') actions.cycleLoopMode();
    else if (actName === 'reset_pos') actions.resetFloatingPosition();
    else actions.openModal();
  }

  function syncTavernHelperQrBridgeScript(shouldEnable) {
    const th = getTavernHelperApi();
    if (!th || typeof th.getScriptTrees !== 'function') return false;
    const hasUpdater = typeof th.updateScriptTreesWith === 'function';
    const hasReplacer = typeof th.replaceScriptTrees === 'function';
    if (!hasUpdater && !hasReplacer) return false;

    try {
      const trees = th.getScriptTrees({ type: 'global' });
      if (!Array.isArray(trees)) return false;

      const existingMatches = trees.filter(isOurThBridgeItem);
      const existing = existingMatches[0] || null;

      if (!shouldEnable) {
        if (existingMatches.length === 0) return true;
        const removeFn = (scripts) => (Array.isArray(scripts) ? scripts : []).filter((it) => !isOurThBridgeItem(it));
        if (hasUpdater) th.updateScriptTreesWith(removeFn, { type: 'global' });
        else th.replaceScriptTrees(removeFn(trees), { type: 'global' });
        return true;
      }

      const activeSuite = getActiveQrSuiteButtons();
      const bridgeContent = buildTavernHelperBridgeScriptContent();
      const isExactMatch = Boolean(
        existing &&
          existingMatches.length === 1 &&
          existing.id === TH_QR_BRIDGE_SCRIPT_ID &&
          existing.enabled === true &&
          existing.data &&
          existing.data.__appleMiaoQrBridge === 6 &&
          existing.button &&
          existing.button.enabled === true &&
          Array.isArray(existing.button.buttons) &&
          existing.button.buttons.length === activeSuite.length &&
          activeSuite.every((sb, idx) => {
            const eb = existing.button.buttons[idx];
            return eb && eb.name === sb.name && eb.visible !== false;
          }) &&
          existing.content === bridgeContent
      );
      if (isExactMatch) return true;

      const buildBridgeEntry = () => ({
        type: 'script',
        id: TH_QR_BRIDGE_SCRIPT_ID,
        name: EXT_DISPLAY_NAME,
        enabled: true,
        info: '《苹果喵音乐盒》输入框上方 QR助手 快捷按钮桥接（可在音乐盒设置中自定义最多 3 个功能按钮组合与顺序）',
        content: bridgeContent,
        button: {
          enabled: true,
          buttons: activeSuite.map((sb) => ({ name: sb.name, visible: true }))
        },
        data: { __appleMiaoQrBridge: 6, version: VERSION },
        export_with: { data: false, button: false }
      });

      const upsertFn = (scripts) => {
        const arr = Array.isArray(scripts) ? scripts : [];
        let inserted = false;
        const out = [];
        for (let i = 0; i < arr.length; i++) {
          if (isOurThBridgeItem(arr[i])) {
            if (!inserted) {
              out.push(buildBridgeEntry());
              inserted = true;
            }
          } else {
            out.push(arr[i]);
          }
        }
        if (!inserted) out.push(buildBridgeEntry());
        return out;
      };

      if (hasUpdater) th.updateScriptTreesWith(upsertFn, { type: 'global' });
      else th.replaceScriptTrees(upsertFn(trees), { type: 'global' });
      return true;
    } catch (_) {
      return false;
    }
  }

  function syncTavernHelperButtonShim(shouldEnable) {
    const th = getTavernHelperApi();
    if (!th || typeof th.getAllEnabledScriptButtons !== 'function') return false;
    if (typeof th.updateScriptTreesWith === 'function' || typeof th.replaceScriptTrees === 'function') return false;

    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (!th.getAllEnabledScriptButtons.__appleMiaoWrapped) {
      const origGetBtns = th.getAllEnabledScriptButtons.bind(th);
      const wrapped = () => {
        const base = origGetBtns() || {};
        const ext = win && win.__ST_APPLE_MIAO_BGM_EXT__;
        if (ext && ext.__wantQrBtn && !base[TH_QR_BRIDGE_SCRIPT_ID]) {
          const liveBtns =
            typeof ext.__getActiveQrButtons === 'function' ? ext.__getActiveQrButtons() : [QR_MAIN_OPEN_BUTTON];
          base[TH_QR_BRIDGE_SCRIPT_ID] = liveBtns.map((sb) => ({ button_id: sb.evtId, button_name: sb.name }));
        }
        return base;
      };
      wrapped.__appleMiaoWrapped = true;
      try {
        th.getAllEnabledScriptButtons = wrapped;
      } catch (_) {
        return false;
      }
    }

    if (shouldEnable && !unhookQrShimEvent) {
      const ctx = getSTContext();
      if (ctx && ctx.eventSource && typeof ctx.eventSource.on === 'function') {
        const offs = [];
        ALL_QR_POSSIBLE_BUTTONS.forEach((sb) => {
          const fn = () => executeQrQuickAction(sb.act, null);
          ctx.eventSource.on(sb.evtId, fn);
          offs.push(() => {
            if (typeof ctx.eventSource.removeListener === 'function') {
              ctx.eventSource.removeListener(sb.evtId, fn);
            }
          });
        });
        unhookQrShimEvent = () => offs.forEach((f) => f());
      }
    }
    return Boolean(shouldEnable);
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
    } catch (_) {}
  }

  function syncQrHelperQuickButton() {
    if (isDestroyed) return;
    if (onSyncWandMenu) onSyncWandMenu();

    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const shouldShow = Boolean(store.getState().settings.showQrQuickBtn !== false);

    if (win && win.__ST_APPLE_MIAO_BGM_EXT__) {
      win.__ST_APPLE_MIAO_BGM_EXT__.__wantQrBtn = shouldShow;
      win.__ST_APPLE_MIAO_BGM_EXT__.__getActiveQrButtons = getActiveQrSuiteButtons;
    }

    if (!shouldShow) {
      syncTavernHelperQrBridgeScript(false);
      removeQrHelperQuickButtonFromDom();
      return;
    }

    const handledByThTree = syncTavernHelperQrBridgeScript(true);
    if (handledByThTree) {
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
        sendForm.insertBefore(qrBar, sendForm.firstChild);
      }
    }
    if (!qrBar) return;

    const activeSuite = getActiveQrSuiteButtons();
    const desiredKey = activeSuite.map((b) => b.act).join(',');
    const existingGrp = doc.getElementById(QR_GROUP_DOM_ID);
    if (
      existingGrp &&
      existingGrp.getAttribute('data-qr-combo-sig') === desiredKey &&
      existingGrp.querySelectorAll('[data-apple-miao-qr]').length === activeSuite.length
    ) {
      existingGrp.style.display = '';
      return;
    }

    let grp = existingGrp;
    if (!grp) {
      grp = doc.createElement('div');
      grp.id = QR_GROUP_DOM_ID;
      grp.className = 'qr--buttons';
      grp.setAttribute('data-st-apple-miao-qr-wrap', '1');
    }
    grp.setAttribute('data-qr-combo-sig', desiredKey);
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
      btn.addEventListener('click', (ev) => executeQrQuickAction(sb.act, ev));
      if (win && typeof win.jQuery === 'function') {
        try {
          win.jQuery(btn).off('click.applemiao').on('click.applemiao', (e) => executeQrQuickAction(sb.act, e));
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
      executeQrQuickAction(qAct, ev);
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
          const th = getTavernHelperApi();
          if (th && typeof th.getScriptTrees === 'function') return;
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
    if (unhookQrShimEvent) {
      unhookQrShimEvent();
      unhookQrShimEvent = null;
    }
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
