/**
 * @module src/storage/migration-manager
 * @layer Storage (Layer 2B)
 * @responsibility 历史版本 (v1.x ~ v7.6.0 -> v8.0.6) 幂等无损数据迁移管线：默认图标迁移、旧版覆写单事务升级、12分类重映射、IDB 大文件转存酒馆磁盘
 * @dependencies ../core/constants.js, ../core/utils.js, ./tavern-disk-store.js
 * @publicExports createMigrationManager
 */

import {
  VERSION,
  SCHEMA_VERSION,
  SETTING_KEYS,
  LEGACY_BUILTIN_REMAP
} from '../core/constants.js?v=1.2.18';
import { sanitizeBuiltinOverridesMap } from '../core/utils.js?v=1.2.18';
import {
  getPackTavernDiskPath,
  isPackImportedTrack,
  isTrueLocalOriginalLinkTrack,
  getLocalRefKeyForTrack,
  getSharedBlobKeyForTrack
} from './tavern-disk-store.js?v=1.2.18';

export function createMigrationManager({ idb, diskStore, trackRepo, folderRepo, settingsRepo }) {
  async function runBootFastMigrations(loadedSettings, rawSavedSettings) {
    let settings = loadedSettings;
    try {
      // 单次 'settings' readwrite 原子事务完成迁移检查、PLAYER_SETTINGS 更新与迁移标记落盘，消除「先置完成标记、后写新配置」的崩溃反转窗口
      const txRes = await idb.runReadwriteTx(['settings'], ({ settings: settingsStore }, _tx, setResult) => {
        const reqApple = settingsStore.get(SETTING_KEYS.MIGRATED_DEFAULT_ICON_APPLE);
        const req15d = settingsStore.get(SETTING_KEYS.MIGRATED_DEFAULT_URL_CACHE_15D);
        const reqCardUrlSilky = settingsStore.get(SETTING_KEYS.MIGRATED_DEFAULT_CARD_URL_SILKY_V113);
        const reqCardUrlConfirmV115 = settingsStore.get(SETTING_KEYS.MIGRATED_DEFAULT_CARD_URL_CONFIRM_V115);
        const reqObV124 = settingsStore.get(SETTING_KEYS.MIGRATED_ONBOARDING_V124);
        const reqSchema = settingsStore.get(SETTING_KEYS.DATA_SCHEMA_META);

        reqSchema.onsuccess = () => {
          let nextSettings = settings;
          let settingsChanged = false;

          const migratedAppleDefault = Boolean(reqApple.result && reqApple.result.value);
          if (rawSavedSettings) {
            if (!migratedAppleDefault) {
              if (!rawSavedSettings.iconId || rawSavedSettings.iconId === 'candy') {
                nextSettings = Object.assign({}, nextSettings, { iconId: 'apple' });
                settingsChanged = true;
              }
              settingsStore.put({ key: SETTING_KEYS.MIGRATED_DEFAULT_ICON_APPLE, value: true });
            }
          } else if (!migratedAppleDefault) {
            settingsStore.put({ key: SETTING_KEYS.MIGRATED_DEFAULT_ICON_APPLE, value: true });
          }

          const migrated15d = Boolean(req15d.result && req15d.result.value);
          if (!migrated15d) {
            if (
              rawSavedSettings &&
              (rawSavedSettings.autoPurgeUrlCacheDays === undefined || Number(rawSavedSettings.autoPurgeUrlCacheDays) === 30)
            ) {
              nextSettings = Object.assign({}, nextSettings, { autoPurgeUrlCacheDays: 15 });
              settingsChanged = true;
            }
            settingsStore.put({ key: SETTING_KEYS.MIGRATED_DEFAULT_URL_CACHE_15D, value: true });
          }

          const migratedCardUrlSilky = Boolean(reqCardUrlSilky.result && reqCardUrlSilky.result.value);
          if (!migratedCardUrlSilky) {
            settingsStore.put({ key: SETTING_KEYS.MIGRATED_DEFAULT_CARD_URL_SILKY_V113, value: true });
          }
          const migratedCardUrlConfirmV115 = Boolean(reqCardUrlConfirmV115.result && reqCardUrlConfirmV115.result.value);
          if (!migratedCardUrlConfirmV115) {
            if (rawSavedSettings && rawSavedSettings.requireFirstCardUrlConfirm !== true) {
              nextSettings = Object.assign({}, nextSettings, { requireFirstCardUrlConfirm: true });
              settingsChanged = true;
            }
            settingsStore.put({ key: SETTING_KEYS.MIGRATED_DEFAULT_CARD_URL_CONFIRM_V115, value: true });
          }
          const prevSchemaMeta = (reqSchema.result && reqSchema.result.value) || null;
          const migratedObV124 = Boolean(reqObV124.result && reqObV124.result.value);
          if (!migratedObV124) {
            if (
              prevSchemaMeta &&
              ['1.2.0', '1.2.1', '1.2.2', '1.2.3'].includes(prevSchemaMeta.extVersion) &&
              rawSavedSettings &&
              rawSavedSettings.onboardingDone === true
            ) {
              nextSettings = Object.assign({}, nextSettings, { onboardingDone: false });
              settingsChanged = true;
            }
            settingsStore.put({ key: SETTING_KEYS.MIGRATED_ONBOARDING_V124, value: true });
          }

          if (settingsChanged) {
            settingsStore.put({ key: SETTING_KEYS.PLAYER_SETTINGS, value: nextSettings });
          }
          if (!prevSchemaMeta || prevSchemaMeta.schemaVersion !== SCHEMA_VERSION || prevSchemaMeta.extVersion !== VERSION) {
            settingsStore.put({
              key: SETTING_KEYS.DATA_SCHEMA_META,
              value: {
                schemaVersion: SCHEMA_VERSION,
                extVersion: VERSION,
                previousVersion: prevSchemaMeta && prevSchemaMeta.extVersion ? prevSchemaMeta.extVersion : '7.6.0',
                migratedAt: Date.now()
              }
            });
          }

          setResult({ nextSettings, settingsChanged });
        };
      });

      if (txRes && txRes.nextSettings) {
        settings = txRes.nextSettings;
        if (txRes.settingsChanged && settingsRepo) {
          if (typeof settingsRepo.mirrorPlayerSettingsToHost === 'function') {
            settingsRepo.mirrorPlayerSettingsToHost(settings);
          } else {
            await settingsRepo.savePlayerSettings(settings);
          }
        }
      }
    } catch (err) {
      console.warn('[苹果喵音乐盒] 启动快速元数据迁移提示:', err);
    }
    return settings;
  }

  async function runBackgroundStorageMigrations() {
    const stats = {
      migratedLegacyOverrides: false,
      remappedMoodCount: 0,
      migratedLocalBlobs: 0,
      migratedPackBlobs: 0,
      mergedFolders: 0
    };

    try {
      const legacyOv = await idb.getSettingRaw(SETTING_KEYS.LEGACY_BUILTIN_OVERRIDES, null);
      if (legacyOv && typeof legacyOv === 'object') {
        const remappedLegacyOv = Object.assign({}, legacyOv);
        Object.keys(LEGACY_BUILTIN_REMAP).forEach((oldKey) => {
          const targetKey = LEGACY_BUILTIN_REMAP[oldKey];
          if (
            Object.prototype.hasOwnProperty.call(remappedLegacyOv, oldKey) &&
            !Object.prototype.hasOwnProperty.call(remappedLegacyOv, targetKey)
          ) {
            remappedLegacyOv[targetKey] = remappedLegacyOv[oldKey];
          }
        });
        const cleanLegacy = sanitizeBuiltinOverridesMap(remappedLegacyOv);
        const hasClean = Object.keys(cleanLegacy).length > 0;
        // 同一个 'settings' 原子事务内写入新覆写、同步状态戳并删除废弃旧键 LEGACY_BUILTIN_OVERRIDES
        await folderRepo.mutateFolderStateAtomic(
          (draft) => {
            if (hasClean) {
              draft.scopedOverridesAll.__GLOBAL__ = Object.assign(
                {},
                cleanLegacy,
                draft.scopedOverridesAll.__GLOBAL__ || {}
              );
            }
          },
          {
            touchCustoms: false,
            touchOverrides: hasClean,
            touchDeletedBuiltins: false,
            touchCharBound: false,
            deleteSettingKeys: [SETTING_KEYS.LEGACY_BUILTIN_OVERRIDES]
          }
        );
        if (hasClean) stats.migratedLegacyOverrides = true;
      }

      const customs = await folderRepo.getCustomFoldersRaw();
      const customIdSet = new Set(customs.map((f) => f && f.id).filter(Boolean));
      const bgmTracks = await trackRepo.getAllTracks();

      // 批量单事务完成旧 12 分类退役 ID 重映射
      const moodRemapTargets = bgmTracks.filter(
        (trkObj) => trkObj && trkObj.mood && LEGACY_BUILTIN_REMAP[trkObj.mood] && !customIdSet.has(trkObj.mood)
      );
      if (moodRemapTargets.length > 0) {
        await trackRepo.mutateTracksAtomic(({ updateTrack }) => {
          for (let i = 0; i < moodRemapTargets.length; i++) {
            const t = moodRemapTargets[i];
            const mapped = LEGACY_BUILTIN_REMAP[t.mood];
            if (mapped) {
              updateTrack(t.id, (rec) => {
                rec.mood = mapped;
              });
              t.mood = mapped;
              stats.remappedMoodCount++;
            }
          }
        });
      }

      const handledLocalRefs = new Set();
      const handledPackKeys = new Set();

      for (let i = 0; i < bgmTracks.length; i++) {
        const trkObj = bgmTracks[i];
        if (!trkObj) continue;

        if (isTrueLocalOriginalLinkTrack(trkObj)) {
          const refKey = getLocalRefKeyForTrack(trkObj);
          if (!refKey || handledLocalRefs.has(refKey)) continue;
          handledLocalRefs.add(refKey);

          if (getPackTavernDiskPath(trkObj)) {
            await idb.deleteBlobRaw(refKey);
            if (diskStore) diskStore.setLocalTrackMissing(refKey, false);
          } else if (diskStore) {
            try {
              let oldLocalBlob = await idb.getBlobRaw(refKey);
              if (
                (!oldLocalBlob || !(Number(oldLocalBlob.size) > 0)) &&
                typeof diskStore.readStoredLocalBlobOrHandle === 'function'
              ) {
                oldLocalBlob = await diskStore.readStoredLocalBlobOrHandle(trkObj.id, false, trkObj);
              }
              if (oldLocalBlob && Number(oldLocalBlob.size) > 0) {
                const upLoc = await diskStore.uploadLocalAudio(
                  refKey,
                  oldLocalBlob,
                  trkObj.mime,
                  trkObj.localFileName || trkObj.title
                );
                if (upLoc.ok) {
                  const realBytes = Number(oldLocalBlob.size) || Number(trkObj.size) || 0;
                  // 外部上传确认成功后，在同一 ['tracks', 'blobs', 'settings'] 原子事务内更新全部兄弟曲目 serverPath 并删除旧兜底 Blob
                  await trackRepo.mutateTracksAtomic(
                    ({ allTracks, updateTrack, deleteBlob }) => {
                      for (let si = 0; si < allTracks.length; si++) {
                        const sib = allTracks[si];
                        if (sib && isTrueLocalOriginalLinkTrack(sib) && getLocalRefKeyForTrack(sib) === refKey) {
                          updateTrack(sib.id, (rec) => {
                            rec.serverFileName = upLoc.serverFileName;
                            rec.serverPath = upLoc.serverPath;
                            if (realBytes > 0) rec.size = realBytes;
                          });
                        }
                      }
                      deleteBlob(refKey);
                    },
                    { includeBlobs: true }
                  );
                  for (let si = 0; si < bgmTracks.length; si++) {
                    const sib = bgmTracks[si];
                    if (sib && isTrueLocalOriginalLinkTrack(sib) && getLocalRefKeyForTrack(sib) === refKey) {
                      sib.serverFileName = upLoc.serverFileName;
                      sib.serverPath = upLoc.serverPath;
                      sib.size = realBytes;
                    }
                  }
                  diskStore.setLocalTrackMissing(refKey, false);
                  stats.migratedLocalBlobs++;
                  await new Promise((r) => setTimeout(r, 0));
                }
              }
            } catch (_) {}
          }
        } else if (isPackImportedTrack(trkObj) && !getPackTavernDiskPath(trkObj) && diskStore) {
          try {
            const sbKey = getSharedBlobKeyForTrack(trkObj);
            if (!sbKey || handledPackKeys.has(sbKey)) continue;
            handledPackKeys.add(sbKey);

            const oldBlob = await idb.getBlobRaw(sbKey);
            if (oldBlob && Number(oldBlob.size) > 0) {
              const upRes = await diskStore.uploadPackAudio(
                sbKey,
                oldBlob,
                trkObj.mime,
                trkObj.localFileName || trkObj.title
              );
              if (upRes.ok) {
                const realBytes = Number(oldBlob.size) || Number(trkObj.size) || 0;
                await trackRepo.mutateTracksAtomic(
                  ({ allTracks, updateTrack, deleteBlob }) => {
                    for (let si = 0; si < allTracks.length; si++) {
                      const sib = allTracks[si];
                      if (sib && isPackImportedTrack(sib) && getSharedBlobKeyForTrack(sib) === sbKey) {
                        updateTrack(sib.id, (rec) => {
                          rec.serverFileName = upRes.serverFileName;
                          rec.serverPath = upRes.serverPath;
                          if (realBytes > 0) rec.size = realBytes;
                        });
                      }
                    }
                    deleteBlob(sbKey);
                  },
                  { includeBlobs: true }
                );
                for (let si = 0; si < bgmTracks.length; si++) {
                  const sib = bgmTracks[si];
                  if (sib && isPackImportedTrack(sib) && getSharedBlobKeyForTrack(sib) === sbKey) {
                    sib.serverFileName = upRes.serverFileName;
                    sib.serverPath = upRes.serverPath;
                    sib.size = realBytes;
                  }
                }
                stats.migratedPackBlobs++;
                await new Promise((r) => setTimeout(r, 0));
              }
            }
          } catch (_) {}
        }
      }

      const dedupeRes = await folderRepo.dedupeIdenticalFolders();
      stats.mergedFolders = dedupeRes.mergedCount;
    } catch (err) {
      console.warn('[苹果喵音乐盒] 后台存储迁移检查异常:', err);
    }

    return stats;
  }

  return {
    runBootFastMigrations,
    runBackgroundStorageMigrations
  };
}
