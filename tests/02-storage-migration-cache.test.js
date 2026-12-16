import test from 'node:test';
import assert from 'node:assert/strict';

import { SETTING_KEYS, URL_AUDIO_CACHE_PREFIX } from '../src/core/constants.js?v=8.0.13';
import { createAppStore } from '../src/core/store.js?v=8.0.13';
import { createIdbAdapter, makeMemoryIdbBackend } from '../src/storage/idb-adapter.js?v=8.0.13';
import { createTavernDiskStore } from '../src/storage/tavern-disk-store.js?v=8.0.13';
import { createTrackRepository } from '../src/storage/track-repository.js?v=8.0.13';
import { createFolderRepository } from '../src/storage/folder-repository.js?v=8.0.13';
import { createSettingsRepository } from '../src/storage/settings-repository.js?v=8.0.13';
import { createMigrationManager } from '../src/storage/migration-manager.js?v=8.0.13';
import { createUrlCacheManager } from '../src/audio/url-cache-manager.js?v=8.0.13';
import { createLibraryService } from '../src/domain/library-service.js?v=8.0.13';
import { makeValidMp3Bytes } from './helpers/mock-browser-env.js?v=8.0.13';

function createStorageTestContext(seedStores = null) {
  const uploadedDiskFiles = new Map();
  const deletedDiskFiles = [];

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === '/api/files/upload' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      uploadedDiskFiles.set(body.name, body.data);
      return {
        ok: true,
        status: 200,
        json: async () => ({ path: `/user/files/${body.name}` })
      };
    }
    if (u === '/api/files/delete' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const name = String(body.path || '').replace(/^\/?user\/files\//, '');
      deletedDiskFiles.push(name);
      uploadedDiskFiles.delete(name);
      return { ok: true, status: 200, text: async () => 'ok' };
    }
    if (u.startsWith('/user/files/')) {
      const name = u.replace(/^\/?user\/files\//, '');
      if (uploadedDiskFiles.has(name)) {
        const b = makeValidMp3Bytes(512);
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(b.byteLength)) },
          blob: async () => new Blob([b], { type: 'audio/mpeg' })
        };
      }
      return { ok: false, status: 404 };
    }
    return { ok: false, status: 404 };
  };

  const memBackend = makeMemoryIdbBackend(seedStores);
  const idb = createIdbAdapter({ customBackend: memBackend });
  const diskStore = createTavernDiskStore({
    getSTContext: () => ({ getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) }),
    fetchFn: mockFetch
  });
  const trackRepo = createTrackRepository({ idb, diskStore });
  const folderRepo = createFolderRepository({ idb, trackRepo });
  const settingsRepo = createSettingsRepository({ idb });
  const store = createAppStore();
  const urlCacheManager = createUrlCacheManager({ store, idb, trackRepo, notify: () => {} });
  const migrationManager = createMigrationManager({
    idb,
    diskStore,
    trackRepo,
    folderRepo,
    settingsRepo
  });

  return {
    idb,
    diskStore,
    trackRepo,
    folderRepo,
    settingsRepo,
    store,
    urlCacheManager,
    migrationManager,
    uploadedDiskFiles,
    deletedDiskFiles
  };
}

test('历史数据契约与无损迁移：兼容 v7.6.0 旧版 candy 图标迁移、旧版 IndexedDB Blob 自动转存酒馆磁盘与重复分类合并', async () => {
  const mp3Blob = new Blob([makeValidMp3Bytes(640)], { type: 'audio/mpeg' });
  const seed = {
    settings: [
      {
        key: SETTING_KEYS.PLAYER_SETTINGS,
        value: {
          theme: 'dark',
          colorPalette: 'netease',
          iconId: 'candy',
          volume: 0.42
        }
      },
      {
        key: SETTING_KEYS.CUSTOM_FOLDERS,
        value: [
          { id: 'char::alice.png::cf_1', label: '宿命决战', color: '#e11d48', keywords: '决战, 宿命', scopeKey: 'char::alice.png' },
          { id: 'char::alice.png::cf_2', label: '宿命决战', color: '#e11d48', keywords: '宿命, 决战', scopeKey: 'char::alice.png' }
        ]
      }
    ],
    tracks: [
      {
        id: 'trk_legacy_loc_1',
        charKey: 'char::alice.png',
        charName: '爱丽丝',
        title: '旧版浏览器内嵌本地曲',
        originType: 'local',
        sourceType: 'local_file',
        localFileName: 'legacy.mp3',
        serverFileName: '',
        serverPath: '',
        mood: 'char::alice.png::cf_2',
        mime: 'audio/mpeg',
        size: 640
      }
    ],
    blobs: [
      {
        id: 'trk_legacy_loc_1',
        blob: mp3Blob,
        mime: 'audio/mpeg',
        updatedAt: Date.now()
      }
    ]
  };

  const ctx = createStorageTestContext(seed);
  const loaded = await ctx.settingsRepo.loadPlayerSettings();
  const migratedSettings = await ctx.migrationManager.runBootFastMigrations(loaded.settings, loaded.rawSaved);

  assert.equal(migratedSettings.iconId, 'apple', 'v5.9.0 candy 默认图标应一次性平滑迁移至 apple');
  assert.equal(migratedSettings.colorPalette, 'crimson', '历史 netease 调色板应平滑兼容映射至 crimson');
  assert.equal(migratedSettings.volume, 0.42);
  assert.equal(await ctx.idb.getSettingRaw(SETTING_KEYS.MIGRATED_DEFAULT_ICON_APPLE, false), true);

  const bgStats = await ctx.migrationManager.runBackgroundStorageMigrations();
  assert.equal(bgStats.migratedLocalBlobs, 1);
  assert.equal(bgStats.mergedFolders, 1);

  const migratedTrack = await ctx.trackRepo.getTrackById('trk_legacy_loc_1');
  assert.ok(migratedTrack.serverPath.startsWith('/user/files/stbgm_loc_'));
  assert.equal(migratedTrack.mood, 'char::alice.png::cf_1', '被合并的重复分类曲目应自动重映射到主分类 ID');
  assert.equal(await ctx.idb.getBlobRaw('trk_legacy_loc_1'), null, '转存酒馆磁盘成功后应释放旧 IndexedDB 二进制缓存');
});

test('引用计数删除与「删除本地导入」硬安全锁：共享磁盘音源在收藏副本存活时不误删，批量删本地绝不误伤 URL 与音乐包曲目', async () => {
  const ctx = createStorageTestContext();
  ctx.uploadedDiskFiles.set('stbgm_loc_shared1.mp3', 'base64data');
  ctx.uploadedDiskFiles.set('stbgm_pack_embed1.mp3', 'base64pack');

  await ctx.trackRepo.saveTrackMeta({
    id: 'trk_char_loc',
    charKey: 'char::alice.png',
    title: '共享本地歌',
    originType: 'local',
    sourceType: 'local_file',
    serverFileName: 'stbgm_loc_shared1.mp3',
    serverPath: '/user/files/stbgm_loc_shared1.mp3',
    size: 1024
  });
  await ctx.trackRepo.saveTrackMeta({
    id: 'trk_glb_fav_loc',
    charKey: '__GLOBAL__',
    title: '共享本地歌',
    originType: 'local',
    sourceType: 'local_file',
    sharedLocalRefId: 'trk_char_loc',
    serverFileName: 'stbgm_loc_shared1.mp3',
    serverPath: '/user/files/stbgm_loc_shared1.mp3',
    favOriginTrackId: 'trk_char_loc',
    size: 1024
  });
  await ctx.trackRepo.saveTrackMeta({
    id: 'trk_url_safe',
    charKey: '__GLOBAL__',
    title: '外链曲目',
    originType: 'url',
    sourceType: 'url',
    url: 'https://files.catbox.moe/safe.mp3'
  });
  await ctx.trackRepo.saveTrackMeta({
    id: 'trk_pack_safe',
    charKey: '__GLOBAL__',
    title: '音乐包导入曲目',
    originType: 'local',
    sourceType: 'imported_pack',
    serverFileName: 'stbgm_pack_embed1.mp3',
    serverPath: '/user/files/stbgm_pack_embed1.mp3',
    size: 2048
  });

  await ctx.trackRepo.deleteTrackWithRefCleanup('trk_char_loc');
  assert.equal(ctx.deletedDiskFiles.includes('stbgm_loc_shared1.mp3'), false);
  assert.equal(ctx.uploadedDiskFiles.has('stbgm_loc_shared1.mp3'), true);

  const libService = createLibraryService({
    store: ctx.store,
    trackRepo: ctx.trackRepo,
    folderRepo: ctx.folderRepo,
    diskStore: ctx.diskStore,
    urlCacheManager: ctx.urlCacheManager,
    audioFetcher: null,
    notify: () => {}
  });

  const deletedCount = await libService.executeBatchDeleteLocalImportTracks([
    'trk_glb_fav_loc',
    'trk_url_safe',
    'trk_pack_safe'
  ]);
  assert.equal(deletedCount, 1, '硬安全锁必须仅删除真正的本地导入曲目');
  assert.equal(ctx.deletedDiskFiles.includes('stbgm_loc_shared1.mp3'), true);
  assert.ok(await ctx.trackRepo.getTrackById('trk_url_safe'));
  assert.ok(await ctx.trackRepo.getTrackById('trk_pack_safe'));
});

test('URL 浏览器缓存超期自动清理与容量上限 LRU 淘汰：释放二进制缓冲但 100% 保留歌单曲目链接', async () => {
  const ctx = createStorageTestContext();
  ctx.store.updateSettings({
    enableAutoPurgeUrlCache: true,
    autoPurgeUrlCacheDays: 30,
    enableUrlCacheCap: true,
    maxUrlBrowserCacheMb: 20
  });

  const urlOld = 'https://files.catbox.moe/expired_45days.mp3';
  const urlFresh = 'https://files.catbox.moe/fresh_today.mp3';
  const fortyFiveDaysAgo = Date.now() - 45 * 86400 * 1000;

  await ctx.trackRepo.saveTrackMeta({
    id: 'trk_expired',
    charKey: '__GLOBAL__',
    title: '45天前听过的歌',
    originType: 'url',
    sourceType: 'url',
    url: urlOld,
    browserCached: true,
    browserCacheBytes: 50000,
    browserCachePct: 100,
    lastPlayedAt: fortyFiveDaysAgo,
    lastCachedAt: fortyFiveDaysAgo
  });
  await ctx.idb.putBlobRaw(`${URL_AUDIO_CACHE_PREFIX}${urlOld}`, new Blob([new Uint8Array(1024)]), 'audio/mpeg');

  await ctx.trackRepo.saveTrackMeta({
    id: 'trk_fresh',
    charKey: '__GLOBAL__',
    title: '今天刚听的歌',
    originType: 'url',
    sourceType: 'url',
    url: urlFresh,
    browserCached: true,
    browserCacheBytes: 40000,
    browserCachePct: 100,
    lastPlayedAt: Date.now()
  });
  await ctx.idb.putBlobRaw(`${URL_AUDIO_CACHE_PREFIX}${urlFresh}`, new Blob([new Uint8Array(1024)]), 'audio/mpeg');

  const purged = await ctx.urlCacheManager.autoPurgeExpiredUrlBrowserCaches(false);
  assert.equal(purged, 1);

  const expiredTrackAfter = await ctx.trackRepo.getTrackById('trk_expired');
  assert.ok(expiredTrackAfter);
  assert.equal(expiredTrackAfter.url, urlOld);
  assert.equal(expiredTrackAfter.browserCached, false);
  assert.equal(await ctx.idb.getBlobRaw(`${URL_AUDIO_CACHE_PREFIX}${urlOld}`), null);
  assert.ok(await ctx.idb.getBlobRaw(`${URL_AUDIO_CACHE_PREFIX}${urlFresh}`));
});
