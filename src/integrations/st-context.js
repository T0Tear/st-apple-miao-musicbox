/**
 * @module src/integrations/st-context
 * @layer Host Integrations (Layer 4)
 * @responsibility SillyTavern 原生运行时上下文 (`SillyTavern.getContext()`) 安全读取、当前角色/群聊标识解析、扩展启用配置读写
 * @dependencies ../core/constants.js
 * @publicExports getSTContext, getCurrentCharacterInfo, resolveLiveCharCardDisplayName,
 *   collectAliveCharKeySet, collectExactAliveAvatarCharKeySet, getExtensionConfig, saveExtensionConfig,
 *   detectExtensionFolderFromMetaUrl, isDisabledByHostExtensionsManager, isExtensionEffectivelyEnabled
 */

import {
  EXT_MODULE_NAME,
  LEGACY_EXT_MODULE_NAME,
  DEFAULT_EXT_FOLDER
} from '../core/constants.js?v=1.2.19';

export function getSTContext() {
  try {
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : globalThis;
    if (win && win.SillyTavern && typeof win.SillyTavern.getContext === 'function') {
      return win.SillyTavern.getContext();
    }
    if (typeof globalThis.SillyTavern !== 'undefined' && typeof globalThis.SillyTavern.getContext === 'function') {
      return globalThis.SillyTavern.getContext();
    }
  } catch (_) {}
  return null;
}

export function getCurrentCharacterInfo() {
  const ctx = getSTContext();
  const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
  if (!ctx) {
    return { key: '__GLOBAL__', name: '未选择角色 (全局通用库)', avatar: '', isCharacter: false };
  }

  const liveGroupId = ctx.groupId || (win && win.selected_group ? win.selected_group : null);
  if (liveGroupId && ctx.groups) {
    const grp = Array.isArray(ctx.groups)
      ? ctx.groups.find((g) => String(g.id) === String(liveGroupId))
      : null;
    return {
      key: `group::${liveGroupId}`,
      name: grp && grp.name ? `群聊: ${grp.name}` : `群聊 #${liveGroupId}`,
      avatar: '',
      isCharacter: true
    };
  }

  const chIdx =
    ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== ''
      ? ctx.characterId
      : win && win.this_chid !== undefined && win.this_chid !== null && win.this_chid !== ''
      ? win.this_chid
      : null;

  if (chIdx !== null && chIdx !== undefined && ctx.characters && ctx.characters[chIdx]) {
    const ch = ctx.characters[chIdx];
    const avatar = ch.avatar || ch.name || `char_${chIdx}`;
    return {
      key: `char::${avatar}`,
      name: ch.name || ctx.name2 || avatar,
      avatar,
      isCharacter: true
    };
  }

  return { key: '__GLOBAL__', name: '酒馆大厅 (全局通用库)', avatar: '', isCharacter: false };
}

export function resolveLiveCharCardDisplayName(charKey, fallbackName = '') {
  if (!charKey || charKey === '__GLOBAL__') return '全局音乐：通用';
  const ctx = getSTContext();
  if (ctx) {
    if (charKey.startsWith('char::') && Array.isArray(ctx.characters)) {
      const targetAvatar = charKey.slice(6);
      const hit = ctx.characters.find((c) => c && (c.avatar === targetAvatar || c.name === targetAvatar));
      if (hit && hit.name) return hit.name;
    } else if (charKey.startsWith('group::') && Array.isArray(ctx.groups)) {
      const gid = charKey.slice(7);
      const gHit = ctx.groups.find((g) => g && String(g.id) === String(gid));
      if (gHit && gHit.name) return `群聊: ${gHit.name}`;
    }
  }
  if (fallbackName && fallbackName !== '全局音乐：通用') return fallbackName;
  return charKey.replace(/^(?:char|group)::/, '') || '未命名角色卡';
}

export function collectExactAliveAvatarCharKeySet() {
  const exact = new Set();
  try {
    const ctx = getSTContext();
    if (ctx && Array.isArray(ctx.characters)) {
      for (let i = 0; i < ctx.characters.length; i++) {
        const ch = ctx.characters[i];
        if (!ch) continue;
        const avatar = ch.avatar || ch.name || `char_${i}`;
        if (avatar) exact.add(`char::${avatar}`);
      }
    }
  } catch (_) {}
  return exact;
}

export function collectAliveCharKeySet() {
  const alive = new Set();
  try {
    const ctx = getSTContext();
    if (ctx && Array.isArray(ctx.characters)) {
      for (let i = 0; i < ctx.characters.length; i++) {
        const ch = ctx.characters[i];
        if (!ch) continue;
        if (ch.avatar) alive.add(`char::${ch.avatar}`);
        if (ch.name) alive.add(`char::${ch.name}`);
        alive.add(`char::char_${i}`);
      }
    }
    if (ctx && Array.isArray(ctx.groups)) {
      for (let g = 0; g < ctx.groups.length; g++) {
        const grp = ctx.groups[g];
        if (grp && grp.id !== undefined) alive.add(`group::${grp.id}`);
      }
    }
  } catch (_) {}
  return alive;
}

export function getExtensionConfig() {
  const ctx = getSTContext();
  if (!ctx || !ctx.extensionSettings) return { enabled: true };
  if (!ctx.extensionSettings[EXT_MODULE_NAME] || typeof ctx.extensionSettings[EXT_MODULE_NAME] !== 'object') {
    const legacyCfg = ctx.extensionSettings[LEGACY_EXT_MODULE_NAME];
    ctx.extensionSettings[EXT_MODULE_NAME] =
      legacyCfg && typeof legacyCfg === 'object' ? Object.assign({ enabled: true }, legacyCfg) : { enabled: true };
  }
  if (ctx.extensionSettings[EXT_MODULE_NAME].enabled === undefined) {
    ctx.extensionSettings[EXT_MODULE_NAME].enabled = true;
  }
  return ctx.extensionSettings[EXT_MODULE_NAME];
}

export function saveExtensionConfig() {
  const ctx = getSTContext();
  if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
    ctx.saveSettingsDebounced();
  }
}

export function detectExtensionFolderFromMetaUrl(metaUrl = '') {
  const src = String(metaUrl || '');
  if (src) {
    const m = src.match(/\/extensions\/(?:third-party\/)?([^/?#]+)\//i);
    if (m && m[1]) {
      try {
        return decodeURIComponent(m[1]);
      } catch (_) {
        return m[1];
      }
    }
  }
  return DEFAULT_EXT_FOLDER;
}

export function isDisabledByHostExtensionsManager(metaUrl = '') {
  const ctx = getSTContext();
  const disabledList = ctx && ctx.extensionSettings && ctx.extensionSettings.disabledExtensions;
  if (!Array.isArray(disabledList) || disabledList.length === 0) return false;

  const folder = String(detectExtensionFolderFromMetaUrl(metaUrl) || DEFAULT_EXT_FOLDER).trim().toLowerCase();
  const defFolder = String(DEFAULT_EXT_FOLDER).trim().toLowerCase();
  const modLow = String(EXT_MODULE_NAME).trim().toLowerCase();
  const legModLow = String(LEGACY_EXT_MODULE_NAME).trim().toLowerCase();

  const matchCandidates = new Set([
    folder,
    `third-party/${folder}`,
    defFolder,
    `third-party/${defFolder}`,
    modLow,
    `third-party/${modLow}`,
    legModLow,
    `third-party/${legModLow}`,
    'st-apple-candy-musicbox',
    'third-party/st-apple-candy-musicbox'
  ]);

  for (let i = 0; i < disabledList.length; i++) {
    const raw = typeof disabledList[i] === 'string' ? disabledList[i].trim().toLowerCase().replace(/^\/+|\/+$/g, '') : '';
    if (!raw) continue;
    if (matchCandidates.has(raw)) return true;
  }
  return false;
}

export function isExtensionEffectivelyEnabled(metaUrl = '') {
  if (isDisabledByHostExtensionsManager(metaUrl)) return false;
  const cfg = getExtensionConfig();
  return cfg.enabled !== false;
}
