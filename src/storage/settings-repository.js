/**
 * @module src/storage/settings-repository
 * @layer Storage (Layer 2B)
 * @responsibility 播放器设置字段严格清洗、IndexedDB 读写、酒馆 extensionSettings 双键名无损合并同步、恢复出厂快照与撤回
 * @dependencies ../core/constants.js, ../core/utils.js
 * @publicExports sanitizePlayerSettings, createSettingsRepository
 */

import {
  EXT_MODULE_NAME,
  LEGACY_EXT_MODULE_NAME,
  SETTING_KEYS,
  VALID_PALETTE_IDS,
  VALID_ICON_IDS,
  LOOP_META,
  CHAR_SORT_MODES,
  GLOBAL_SORT_MODES,
  buildFactoryDefaultSettings
} from '../core/constants.js?v=1.2.19';
import {
  clampSettingNumber,
  sanitizePosSetting,
  sanitizeQrCustomActions,
  sanitizeCustomFolderForExport
} from '../core/utils.js?v=1.2.19';

const BOOLEAN_SETTING_KEYS = [
  'overrideAutoAccent', 'muted', 'autoPlayOnStartup', 'autoPlayOnCharSwitch', 'requireFirstCardUrlConfirm', 'showDetailedHints', 'onboardingDone',
  'fallbackToGlobal', 'includeGlobalFoldersInChar', 'enableKeywordSwitch', 'pauseOnBackground',
  'enableSceneMvuSync', 'enableAiTagInject', 'enableTtsDucking',
  'enableFloorRollback', 'showSwitchToast', 'showFloatingOrb', 'showLibraryScopeCount',
  'showQrQuickBtn', 'showWandQuickBtn', 'isFullscreen', 'preferMiniMode', 'toolbarCollapsed',
  'playerCollapsed', 'enableAutoPurgeUrlCache', 'enableUrlCacheCap'
];

export function sanitizePlayerSettings(raw, fromImportedBackup = false) {
  const out = buildFactoryDefaultSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;

  for (let i = 0; i < BOOLEAN_SETTING_KEYS.length; i++) {
    const bk = BOOLEAN_SETTING_KEYS[i];
    if (raw[bk] !== undefined) out[bk] = Boolean(raw[bk]);
  }

  out.autoCheckExtUpdate = raw.autoCheckExtUpdate !== undefined ? Boolean(raw.autoCheckExtUpdate) : true;
  out.volume = clampSettingNumber(raw.volume, 0, 1, out.volume, false);
  out.keywordThreshold = clampSettingNumber(raw.keywordThreshold, 1, 10, out.keywordThreshold, true);
  out.autoPurgeUrlCacheDays = clampSettingNumber(raw.autoPurgeUrlCacheDays, 1, 3650, out.autoPurgeUrlCacheDays, true);
  out.maxUrlBrowserCacheMb = clampSettingNumber(raw.maxUrlBrowserCacheMb, 20, 4096, out.maxUrlBrowserCacheMb, true);
  out.duckingPct = clampSettingNumber(raw.duckingPct, 5, 90, out.duckingPct, true);
  out.crossfadeSec = clampSettingNumber(raw.crossfadeSec, 0, 5, out.crossfadeSec, false);
  out.uiScalePct = clampSettingNumber(raw.uiScalePct, 70, 140, out.uiScalePct, true);
  out.customWidthPx = clampSettingNumber(raw.customWidthPx, 0, 4096, out.customWidthPx, true);
  out.customHeightPx = clampSettingNumber(raw.customHeightPx, 0, 4096, out.customHeightPx, true);

  out.orbPos = sanitizePosSetting(raw.orbPos, 16, 130);
  out.miniPos = sanitizePosSetting(raw.miniPos, 12, 86);

  out.theme = ['auto', 'light', 'dark'].includes(raw.theme) ? raw.theme : 'auto';
  out.colorPalette = VALID_PALETTE_IDS.includes(raw.colorPalette)
    ? raw.colorPalette
    : (raw.colorPalette === 'netease' ? 'crimson' : 'purple');
  out.iconId = VALID_ICON_IDS.includes(raw.iconId) ? raw.iconId : 'apple';
  out.orbIconColor = raw.orbIconColor === 'white' ? 'white' : 'accent';
  out.uiAnimationMode = ['auto', 'on', 'off'].includes(raw.uiAnimationMode) ? raw.uiAnimationMode : 'auto';
  out.tagDisplayMode = ['card', 'hide', 'raw'].includes(raw.tagDisplayMode) ? raw.tagDisplayMode : 'hide';
  out.loopMode = LOOP_META[raw.loopMode] ? raw.loopMode : 'list';
  out.sizePreset = ['compact', 'normal', 'large', 'custom'].includes(raw.sizePreset) ? raw.sizePreset : 'normal';
  out.playFailBehavior = raw.playFailBehavior === 'prev' ? 'prev' : 'skip_next';
  out.quickBtnLocation = ['both', 'qr', 'wand'].includes(raw.quickBtnLocation) ? raw.quickBtnLocation : 'qr';
  out.qrCustomActions = sanitizeQrCustomActions(raw.qrCustomActions);
  out.defaultCardExportFormat = ['ask', 'png', 'json'].includes(raw.defaultCardExportFormat)
    ? raw.defaultCardExportFormat
    : 'ask';
  out.charSortMode = CHAR_SORT_MODES.some((m) => m.id === raw.charSortMode) ? raw.charSortMode : 'default';
  out.globalSortMode = GLOBAL_SORT_MODES.some((m) => m.id === raw.globalSortMode) ? raw.globalSortMode : 'default';
  if (fromImportedBackup && raw.onboardingDone === undefined) {
    out.onboardingDone = true;
  }

  return out;
}

export function createSettingsRepository(opts = {}) {
  const idb = opts.idb;
  const getExtensionSettingsObj = typeof opts.getExtensionSettings === 'function' ? opts.getExtensionSettings : () => null;
  const saveStSettingsDebounced = typeof opts.saveSettingsDebounced === 'function' ? opts.saveSettingsDebounced : null;

  function stripResidualTokensFromHostContainer(container) {
    if (!container || typeof container !== 'object') return false;
    let cleaned = false;
    if ('writeToken' in container) { delete container.writeToken; cleaned = true; }
    if ('recentWriteTokens' in container) { delete container.recentWriteTokens; cleaned = true; }
    const isEmergencyUnsyncedOnly = Boolean(
      container.librarySyncMeta &&
      typeof container.librarySyncMeta === 'object' &&
      container.librarySyncMeta.diskSynced === false
    );
    if (container.librarySyncMeta && typeof container.librarySyncMeta === 'object') {
      if ('writeToken' in container.librarySyncMeta) { delete container.librarySyncMeta.writeToken; cleaned = true; }
      if ('recentWriteTokens' in container.librarySyncMeta) { delete container.librarySyncMeta.recentWriteTokens; cleaned = true; }
      if ('catalogFile' in container.librarySyncMeta) { delete container.librarySyncMeta.catalogFile; cleaned = true; }
    }
    if (container.libraryMirror && typeof container.libraryMirror === 'object') {
      if ('writeToken' in container.libraryMirror) { delete container.libraryMirror.writeToken; cleaned = true; }
      if ('recentWriteTokens' in container.libraryMirror) { delete container.libraryMirror.recentWriteTokens; cleaned = true; }
      if ('folderItemStamps' in container.libraryMirror) { delete container.libraryMirror.folderItemStamps; cleaned = true; }
      if (!isEmergencyUnsyncedOnly) {
        for (const k of ['tracks', 'folders', 'deletedTracks', 'deletedFolders', 'truncated']) {
          if (k in container.libraryMirror) {
            delete container.libraryMirror[k];
            cleaned = true;
          }
        }
        if (container.libraryMirror.diskBacked !== true) {
          container.libraryMirror.diskBacked = true;
        }
      } else if (Array.isArray(container.libraryMirror.tracks)) {
        for (let i = 0; i < container.libraryMirror.tracks.length; i++) {
          const t = container.libraryMirror.tracks[i];
          if (t && typeof t === 'object') {
            if ('fieldStamps' in t) { delete t.fieldStamps; cleaned = true; }
            if ('playByClient' in t) { delete t.playByClient; cleaned = true; }
            if ('playBaseCount' in t) { delete t.playBaseCount; cleaned = true; }
          }
        }
      }
    }
    return cleaned;
  }

  function mirrorPlayerSettingsToHost(cleanSettings) {
    try {
      const extSettings = getExtensionSettingsObj();
      if (extSettings && typeof extSettings === 'object') {
        stripResidualTokensFromHostContainer(extSettings[LEGACY_EXT_MODULE_NAME]);
        const existingObj =
          extSettings[EXT_MODULE_NAME] && typeof extSettings[EXT_MODULE_NAME] === 'object'
            ? extSettings[EXT_MODULE_NAME]
            : {};
        stripResidualTokensFromHostContainer(existingObj);
        extSettings[EXT_MODULE_NAME] = Object.assign({}, existingObj, {
          updatedAt: Date.now(),
          playerSettings: cleanSettings
        });
        if (saveStSettingsDebounced) saveStSettingsDebounced();
      }
    } catch (_) {}
  }

  async function loadPlayerSettings() {
    let rawSaved = await idb.getSettingRaw(SETTING_KEYS.PLAYER_SETTINGS, null);
    let fromExtensionSettingsFallback = false;

    const extSettings = getExtensionSettingsObj();
    if (extSettings && typeof extSettings === 'object') {
      const c1 = stripResidualTokensFromHostContainer(extSettings[EXT_MODULE_NAME]);
      const c2 = stripResidualTokensFromHostContainer(extSettings[LEGACY_EXT_MODULE_NAME]);
      if ((c1 || c2) && saveStSettingsDebounced) {
        try { saveStSettingsDebounced(); } catch (_) {}
      }
    }
    const mirror =
      extSettings && typeof extSettings === 'object'
        ? extSettings[EXT_MODULE_NAME] || extSettings[LEGACY_EXT_MODULE_NAME]
        : null;

    if (!rawSaved || typeof rawSaved !== 'object') {
      if (mirror && typeof mirror === 'object' && mirror.playerSettings) {
        rawSaved = mirror.playerSettings;
        fromExtensionSettingsFallback = true;
      }
    }

    const sanitized = rawSaved && typeof rawSaved === 'object'
      ? sanitizePlayerSettings(rawSaved, false)
      : buildFactoryDefaultSettings();

    if (fromExtensionSettingsFallback) {
      await idb.setSettingRaw(SETTING_KEYS.PLAYER_SETTINGS, sanitized);
    }

    return {
      settings: sanitized,
      rawSaved: rawSaved && typeof rawSaved === 'object' ? rawSaved : null
    };
  }

  async function savePlayerSettings(settings) {
    const clean = sanitizePlayerSettings(settings, false);
    await idb.setSettingRaw(SETTING_KEYS.PLAYER_SETTINGS, clean);
    mirrorPlayerSettingsToHost(clean);
    return clean;
  }

  async function hasPreResetSnapshot() {
    const snap = await idb.getSettingRaw(SETTING_KEYS.LAST_PRE_RESET_SNAPSHOT, null);
    return Boolean(snap && snap.settings);
  }

  async function savePreResetSnapshot(currentSettings, folderRepo) {
    const rawCustoms = folderRepo ? await folderRepo.getCustomFoldersRaw() : [];
    const preResetSnapshot = {
      savedAt: Date.now(),
      settings: sanitizePlayerSettings(currentSettings || buildFactoryDefaultSettings(), false),
      deletedBuiltins: folderRepo ? await folderRepo.getDeletedBuiltinsAll() : {},
      builtinOverridesScoped: folderRepo ? await folderRepo.getScopedBuiltinOverridesAll() : {},
      charBoundFolders: folderRepo ? await folderRepo.getCharBoundFoldersAll() : {},
      customFolders: (Array.isArray(rawCustoms) ? rawCustoms : [])
        .map((cf) => sanitizeCustomFolderForExport(cf))
        .filter(Boolean)
    };
    await idb.setSettingRaw(SETTING_KEYS.LAST_PRE_RESET_SNAPSHOT, preResetSnapshot);
    return preResetSnapshot;
  }

  async function popPreResetSnapshot() {
    return idb.runReadwriteTx(['settings'], ({ settings }, _tx, setResult) => {
      const req = settings.get(SETTING_KEYS.LAST_PRE_RESET_SNAPSHOT);
      req.onsuccess = () => {
        const snap = req.result ? req.result.value : null;
        if (!snap || !snap.settings) {
          setResult(null);
          return;
        }
        settings.put({ key: SETTING_KEYS.LAST_PRE_RESET_SNAPSHOT, value: null });
        setResult(snap);
      };
    });
  }

  async function getLastPlayedTrackId() {
    return idb.getSettingRaw(SETTING_KEYS.LAST_PLAYED_TRACK_ID, '');
  }

  async function setLastPlayedTrackId(trackId) {
    await idb.setSettingRaw(SETTING_KEYS.LAST_PLAYED_TRACK_ID, String(trackId || ''));
  }

  async function getArbitrarySetting(key, fallback = null) {
    return idb.getSettingRaw(key, fallback);
  }

  async function setArbitrarySetting(key, value) {
    return idb.setSettingRaw(key, value);
  }

  async function deleteArbitrarySetting(key) {
    return idb.deleteSettingRaw(key);
  }

  async function getKnownSeenCharKeys() {
    const raw = await idb.getSettingRaw(SETTING_KEYS.KNOWN_SEEN_CHAR_KEYS, []);
    return Array.isArray(raw) ? raw.filter((k) => typeof k === 'string' && k.startsWith('char::')) : [];
  }

  async function saveKnownSeenCharKeys(keysList) {
    const clean = Array.from(
      new Set((Array.isArray(keysList) ? keysList : []).filter((k) => typeof k === 'string' && k.startsWith('char::')))
    ).slice(0, 2000);
    await idb.setSettingRaw(SETTING_KEYS.KNOWN_SEEN_CHAR_KEYS, clean);
    return clean;
  }

  /**
   * 当角色卡被删除或清空配乐时，原子清除该角色名下所有随卡解包印记（unpacked_*、card_url_consent_*、card_anomaly_ack_*）
   * 并同步从 KNOWN_SEEN_CHAR_KEYS 移除，彻底解决「删歌后再删卡重导同角色卡不显示角色音乐」的问题。
   */
  async function purgeCardPackSettingsForCharKeys(charKeysIterable) {
    const targets = Array.from(new Set(Array.from(charKeysIterable || []).filter((k) => typeof k === 'string' && k && k !== '__GLOBAL__')));
    if (targets.length === 0) return 0;
    const prefixes = [];
    targets.forEach((dk) => {
      prefixes.push(`unpacked_${dk}_`);
      prefixes.push(`card_url_consent_${dk}_`);
      prefixes.push(`card_anomaly_ack_${dk}_`);
    });
    const targetSet = new Set(targets);

    return idb.runReadwriteTx(['settings'], ({ settings }, _tx, setResult) => {
      const reqAll = settings.getAll();
      reqAll.onsuccess = () => {
        const rows = Array.isArray(reqAll.result) ? reqAll.result : [];
        let deletedCnt = 0;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const k = row && typeof row.key === 'string' ? row.key : '';
          if (!k) continue;
          if (k === SETTING_KEYS.KNOWN_SEEN_CHAR_KEYS && Array.isArray(row.value)) {
            const filtered = row.value.filter((ck) => !targetSet.has(ck));
            if (filtered.length !== row.value.length) {
              settings.put({ key: SETTING_KEYS.KNOWN_SEEN_CHAR_KEYS, value: filtered });
            }
            continue;
          }
          for (let p = 0; p < prefixes.length; p++) {
            if (k.startsWith(prefixes[p])) {
              settings.delete(k);
              deletedCnt++;
              break;
            }
          }
        }
        setResult(deletedCnt);
      };
    });
  }

  return {
    loadPlayerSettings,
    savePlayerSettings,
    mirrorPlayerSettingsToHost,
    hasPreResetSnapshot,
    savePreResetSnapshot,
    popPreResetSnapshot,
    getLastPlayedTrackId,
    setLastPlayedTrackId,
    getArbitrarySetting,
    setArbitrarySetting,
    deleteArbitrarySetting,
    getKnownSeenCharKeys,
    saveKnownSeenCharKeys,
    purgeCardPackSettingsForCharKeys
  };
}
