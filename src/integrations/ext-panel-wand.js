/**
 * @module src/integrations/ext-panel-wand
 * @layer Host Integrations (Layer 4)
 * @responsibility 酒馆顶栏「扩展」抽屉面板 (`#extensions_settings`) 与输入框左侧魔法棒菜单 (`#extensionsMenu`) 挂载与同步
 * @dependencies ../core/constants.js, ./st-context.js
 * @publicExports EXT_SETTINGS_DOM_ID, WAND_BTN_DOM_ID, syncWandMenuButtonVisibility, mountExtensionPanelAndWandMenu
 */

import { VERSION, EXT_DISPLAY_NAME } from '../core/constants.js?v=1.2.17';
import { getExtensionConfig } from './st-context.js?v=1.2.17';

export const EXT_SETTINGS_DOM_ID = 'st_apple_candy_ext_settings';
export const WAND_BTN_DOM_ID = 'st_apple_candy_wand_btn';

export function syncWandMenuButtonVisibility(showWandQuickBtn) {
  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  if (!doc) return;
  const wandBtn = doc.getElementById(WAND_BTN_DOM_ID);
  if (!wandBtn) return;
  const cfg = getExtensionConfig();
  const wantWand = Boolean(cfg.enabled !== false && showWandQuickBtn === true);
  wandBtn.style.display = wantWand ? '' : 'none';
}

export function mountExtensionPanelAndWandMenu({
  getActiveController,
  onSetExtensionEnabled,
  notify
}) {
  const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
  if (!doc) return;
  const cfg = getExtensionConfig();

  const resolveLiveController = () => {
    const direct = typeof getActiveController === 'function' ? getActiveController() : null;
    if (direct) return direct;
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    return (win && (win.__ST_APPLE_MIAO_BGM_EXT__ || win.__ST_APPLE_CANDY_BGM_EXT__)) || null;
  };

  // 1. 挂载酒馆原生「扩展」设置抽屉面板（支持重装插件后自动替换旧闭包残留节点，使用纯 DOM API 构建，零 innerHTML）
  const settingsRoot = doc.getElementById('extensions_settings2') || doc.getElementById('extensions_settings');
  const existingSettingsWrap = doc.getElementById(EXT_SETTINGS_DOM_ID);
  if (existingSettingsWrap && existingSettingsWrap.__amBoundGetter !== getActiveController) {
    try { existingSettingsWrap.remove(); } catch (_) {}
  }
  if (settingsRoot && !doc.getElementById(EXT_SETTINGS_DOM_ID)) {
    const wrap = doc.createElement('div');
    wrap.id = EXT_SETTINGS_DOM_ID;
    wrap.className = 'apple-candy-ext-settings';
    wrap.__amBoundGetter = getActiveController;

    const drawer = doc.createElement('div');
    drawer.className = 'inline-drawer';

    const header = doc.createElement('div');
    header.className = 'inline-drawer-toggle inline-drawer-header';
    const titleBold = doc.createElement('b');
    titleBold.textContent = `🍎 ${EXT_DISPLAY_NAME} `;
    const verSmall = doc.createElement('small');
    verSmall.style.opacity = '0.72';
    verSmall.style.fontWeight = 'normal';
    verSmall.textContent = `v${VERSION}`;
    titleBold.appendChild(verSmall);
    const chevron = doc.createElement('div');
    chevron.className = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
    header.appendChild(titleBold);
    header.appendChild(chevron);

    const content = doc.createElement('div');
    content.className = 'inline-drawer-content';

    const cbLabel = doc.createElement('label');
    cbLabel.className = 'checkbox_label';
    cbLabel.setAttribute('for', 'st_apple_candy_enabled_cb');
    const cb = doc.createElement('input');
    cb.id = 'st_apple_candy_enabled_cb';
    cb.type = 'checkbox';
    cb.checked = cfg.enabled !== false;
    const cbSpan = doc.createElement('span');
    cbSpan.textContent = '启用苹果喵音乐盒';
    cbLabel.appendChild(cb);
    cbLabel.appendChild(cbSpan);

    const actionsGrid = doc.createElement('div');
    actionsGrid.className = 'apple-candy-ext-actions';
    const actionDefs = [
      { act: 'open', icon: 'fa-music', text: '打开苹果喵音乐盒' },
      { act: 'play', icon: 'fa-play', text: '播放 / 暂停' },
      { act: 'next', icon: 'fa-forward-step', text: '下一首' },
      { act: 'loop', icon: 'fa-repeat', text: '切换循环模式' },
      { act: 'mute', icon: 'fa-volume-xmark', text: '静音 / 恢复' },
      { act: 'reset-pos', icon: 'fa-crosshairs', text: '重置悬浮窗位置' }
    ];
    actionDefs.forEach((def) => {
      const btn = doc.createElement('div');
      btn.className = 'menu_button menu_button_icon';
      btn.setAttribute('data-candy-ext-act', def.act);
      const ic = doc.createElement('i');
      ic.className = `fa-solid ${def.icon}`;
      const sp = doc.createElement('span');
      sp.textContent = def.text;
      btn.appendChild(ic);
      btn.appendChild(sp);
      actionsGrid.appendChild(btn);
    });

    content.appendChild(cbLabel);
    content.appendChild(actionsGrid);
    drawer.appendChild(header);
    drawer.appendChild(content);
    wrap.appendChild(drawer);
    settingsRoot.appendChild(wrap);

    cb.addEventListener('change', () => {
      onSetExtensionEnabled(cb.checked);
    });

    wrap.addEventListener('click', async (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-candy-ext-act]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-candy-ext-act');
      let ctrl = resolveLiveController();
      if (!ctrl) {
        if (act === 'open') {
          if (!cb.checked) {
            cb.checked = true;
            await onSetExtensionEnabled(true);
            ctrl = resolveLiveController();
          }
        } else {
          if (notify) notify('请先勾选「启用苹果喵音乐盒」', 'warning');
          return;
        }
      }
      if (!ctrl) return;
      if (act === 'open') ctrl.openModal();
      else if (act === 'play') ctrl.togglePlayPause();
      else if (act === 'next') ctrl.playNextTrack(true);
      else if (act === 'loop') ctrl.cycleLoopMode();
      else if (act === 'mute') ctrl.toggleMute();
      else if (act === 'reset-pos') ctrl.resetFloatingPosition();
    });
  }

  // 2. 挂载酒馆魔法棒菜单入口（重装插件时同样自动替换旧实例残留节点）
  const wandMenu = doc.getElementById('extensionsMenu');
  const existingWandItem = doc.getElementById(WAND_BTN_DOM_ID);
  if (existingWandItem && existingWandItem.__amBoundGetter !== getActiveController) {
    try { existingWandItem.remove(); } catch (_) {}
  }
  if (wandMenu && !doc.getElementById(WAND_BTN_DOM_ID)) {
    const item = doc.createElement('div');
    item.id = WAND_BTN_DOM_ID;
    item.className = 'list-group-item flex-container flexGap5 interactable';
    item.tabIndex = 0;
    item.__amBoundGetter = getActiveController;

    const ctrl = resolveLiveController();
    const shouldShow = Boolean(
      cfg.enabled !== false &&
        ctrl &&
        typeof ctrl.isWandQuickBtnEnabled === 'function' &&
        ctrl.isWandQuickBtnEnabled()
    );
    item.style.display = shouldShow ? '' : 'none';

    const iconDiv = doc.createElement('div');
    iconDiv.className = 'fa-solid fa-music extensionsMenuExtensionButton';
    const labelSpan = doc.createElement('span');
    labelSpan.textContent = EXT_DISPLAY_NAME;
    item.appendChild(iconDiv);
    item.appendChild(labelSpan);

    item.addEventListener('click', () => {
      const curCtrl = resolveLiveController();
      if (curCtrl) curCtrl.openModal();
      else if (notify) notify('请先在「扩展 -> 苹果喵音乐盒」中启用扩展', 'info');
    });
    wandMenu.appendChild(item);

    if (ctrl && typeof ctrl.syncWandMenuQuickButton === 'function') {
      ctrl.syncWandMenuQuickButton();
    }
  }
}
