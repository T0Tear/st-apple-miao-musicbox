import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  VERSION,
  ROOT_HOST_ID,
  SETTING_KEYS,
  GLOBAL_CHAR_FAV_FOLDER_ID,
  MAX_WEBAUDIO_CACHE_PCM_BYTES,
  MAX_LOCAL_DIRECT_UPLOAD_BYTES,
  buildFactoryDefaultSettings
} from '../src/core/constants.js?v=1.1.1';
import { createEventBus } from '../src/core/event-bus.js?v=1.1.1';
import { createAppStore } from '../src/core/store.js?v=1.1.1';
import {
  makeMemoryIdbBackend,
  createIdbAdapter
} from '../src/storage/idb-adapter.js?v=1.1.1';
import {
  createTavernDiskStore,
  fetchSameOriginAudioArrayBufferBounded
} from '../src/storage/tavern-disk-store.js?v=1.1.1';
import { createSettingsRepository } from '../src/storage/settings-repository.js?v=1.1.1';
import { createFolderRepository } from '../src/storage/folder-repository.js?v=1.1.1';
import { createTrackRepository } from '../src/storage/track-repository.js?v=1.1.1';
import { createMigrationManager } from '../src/storage/migration-manager.js?v=1.1.1';
import { createServerLibrarySync } from '../src/storage/server-library-sync.js?v=1.1.1';
import { createAudioFetcher } from '../src/audio/audio-fetcher.js?v=1.1.1';
import { createUrlCacheManager } from '../src/audio/url-cache-manager.js?v=1.1.1';
import {
  suppressBrowserMediaSession,
  restoreBrowserMediaSession,
  setExternalMediaActiveChecker
} from '../src/audio/audio-deck.js?v=1.1.1';
import { createTtsDuckingMonitor } from '../src/audio/tts-ducking.js?v=1.1.1';
import { createPlaybackEngine } from '../src/audio/playback-engine.js?v=1.1.1';
import { createFloorHistoryService } from '../src/domain/floor-history.js?v=1.1.1';
import { createPlotDirectorService } from '../src/domain/plot-director.js?v=1.1.1';
import { createLibraryService } from '../src/domain/library-service.js?v=1.1.1';
import { createCardBundleService } from '../src/domain/card-bundle-service.js?v=1.1.1';
import { createMusicPackService } from '../src/domain/music-pack-service.js?v=1.1.1';
import { createExtensionUpdater } from '../src/integrations/extension-updater.js?v=1.1.1';
import { CHAT_CHIP_STYLE_ID, createChatChipDecorator } from '../src/integrations/chat-chip-decorator.js?v=1.1.1';
import { syncNowTitleMarquee } from '../src/ui/shell/modal-chrome.js?v=1.1.1';
import { renderSettingsTabDom } from '../src/ui/views/settings-view.js?v=1.1.1';
import { renderPackTabDom } from '../src/ui/views/pack-view.js?v=1.1.1';
import { buildCacheManagerData } from '../src/ui/views/cache-view.js?v=1.1.1';
import { createHostController } from '../index.js?v=1.1.1';
import {
  installMockBrowserEnv,
  makeValidMp3Bytes
} from './helpers/mock-browser-env.js?v=1.1.1';

/**
 * 共享模拟酒馆服务端对象（无 CAS / 无 ETag 的真实 /api/files/upload 覆盖语义）
 */
function createSharedTavernServer() {
  const files = new Map();
  const extSettings = {};
  let uploadInterceptor = null;

  const makeFetch = () => async (url, init = {}) => {
    const u = String(url);
    const cleanPath = u.split('?')[0];

    if (cleanPath === '/csrf-token') {
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ token: 'csrf_v806_test' })
      };
    }

    if (cleanPath === '/api/files/upload' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      if (typeof uploadInterceptor === 'function') {
        const hookRes = await uploadInterceptor(body, files);
        if (hookRes) return hookRes;
      }
      const rawBuf = Buffer.from(body.data, 'base64');
      files.set(body.name, rawBuf);
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ path: `/user/files/${body.name}` })
      };
    }

    if (cleanPath === '/api/files/delete' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const name = String(body.path || '').replace(/^\/?user\/files\//, '');
      files.delete(name);
      return { ok: true, status: 200, text: async () => 'ok' };
    }

    if (cleanPath.startsWith('/user/files/')) {
      const fn = decodeURIComponent(cleanPath.replace('/user/files/', ''));
      if (!files.has(fn)) {
        return { ok: false, status: 404, headers: new Map([['content-type', 'text/plain']]) };
      }
      const buf = files.get(fn);
      const isJson = fn.endsWith('.json');
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', isJson ? 'application/json' : 'audio/mpeg']]),
        json: async () => JSON.parse(buf.toString('utf8')),
        text: async () => buf.toString('utf8'),
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      };
    }

    if (u.startsWith('https://files.catbox.moe/')) {
      const mp3 = makeValidMp3Bytes(512);
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mpeg']]),
        arrayBuffer: async () => mp3.buffer.slice(mp3.byteOffset, mp3.byteOffset + mp3.byteLength),
        blob: async () => new Blob([mp3], { type: 'audio/mpeg' })
      };
    }

    return { ok: false, status: 404, headers: new Map() };
  };

  return {
    files,
    extSettings,
    makeFetch,
    setUploadInterceptor(fn) {
      uploadInterceptor = fn;
    },
    readServerCatalog() {
      const buf = files.get('stbgm_server_library_v1.json');
      return buf ? JSON.parse(buf.toString('utf8')) : null;
    }
  };
}

function createClientNode(server, charInfo = { key: 'char::alice.png', name: '爱丽丝', isCharacter: true }) {
  const memBackend = makeMemoryIdbBackend();
  const idb = createIdbAdapter({ customBackend: memBackend, silentMemFallback: true });
  const store = createAppStore(charInfo);
  const fetchFn = server.makeFetch();
  const diskStore = createTavernDiskStore({
    idb,
    getSTContext: () => ({}),
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf_v806_test' }),
    fetchFn
  });
  const trackRepo = createTrackRepository({ idb, diskStore });
  const folderRepo = createFolderRepository({ idb, trackRepo });
  const settingsRepo = createSettingsRepository({
    idb,
    getExtensionSettings: () => server.extSettings,
    saveSettingsDebounced: () => {}
  });
  const urlCacheManager = createUrlCacheManager({ store, idb, trackRepo, notify: () => {} });
  const libService = createLibraryService({
    store,
    trackRepo,
    folderRepo,
    diskStore,
    urlCacheManager,
    audioFetcher: null,
    notify: () => {}
  });
  const syncService = createServerLibrarySync({
    idb,
    diskStore,
    trackRepo,
    folderRepo,
    getExtensionSettings: () => server.extSettings,
    saveSettingsDebounced: () => {},
    onRemoteLibraryPulled: async () => {
      await libService.reloadViewTracks();
    }
  });

  return {
    memBackend,
    idb,
    store,
    fetchFn,
    diskStore,
    settingsRepo,
    folderRepo,
    trackRepo,
    urlCacheManager,
    libService,
    syncService
  };
}

// ============================================================================
// T07-01: 群聊 (group::) 与跨角色检视态下的随卡打包/卸载边界保护
// ============================================================================
test('T07-01: 群聊模式与跨角色检视边界保护：禁止读写残留 this_chid 角色卡，卸载失败禁止假成功，切入打包页清除 inspectCharOverride', async () => {
  let mergeAttrCalls = 0;
  let shouldFailMergeAttr = false;

  const mockFetch01 = async (url) => {
    if (String(url).includes('/api/characters/merge-attributes')) {
      mergeAttrCalls++;
      return { ok: !shouldFailMergeAttr, status: shouldFailMergeAttr ? 500 : 200 };
    }
    return { ok: true, status: 200, json: async () => ({ token: 't' }) };
  };
  const env = installMockBrowserEnv({
    groupId: 'grp_knights',
    characterId: 0,
    characters: [
      {
        name: '爱丽丝',
        avatar: 'alice.png',
        data: {
          extensions: {
            __st_bgm_embedded_pack__: { packId: 'pk_alice_1', tracks: [] }
          }
        }
      }
    ],
    chat: []
  });
  env.window.fetch = mockFetch01;

  try {
    env.window.selected_group = 'grp_knights';
    env.window.this_chid = 0;

    const toasts = [];
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend(), silentMemFallback: true });
    const store = createAppStore({ key: 'group::grp_knights', name: '群聊：圆桌骑士团', isCharacter: true });
    const diskStore = createTavernDiskStore({ fetchFn: env.window.fetch });
    const settingsRepo = createSettingsRepository({ idb, getExtensionConfig: () => ({}), saveExtensionConfig: () => {} });
    const trackRepo = createTrackRepository({ idb, diskStore });
    const folderRepo = createFolderRepository({ idb, trackRepo });

    await trackRepo.saveTrackMeta({
      id: 'trk_grp_1',
      charKey: 'group::grp_knights',
      charName: '群聊：圆桌骑士团',
      title: '圆桌序曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/roundtable.mp3'
    });

    const cardBundle = createCardBundleService({
      store,
      trackRepo,
      folderRepo,
      settingsRepo,
      diskStore,
      audioFetcher: null,
      notify: (msg, type) => toasts.push({ msg, type }),
      getSTContext: () => env.window.SillyTavern.getContext(),
      getCurrentCharacterInfo: () => store.getState().currentChar,
      reloadViewTracks: async () => {},
      fetchFn: env.window.fetch
    });

    assert.equal(cardBundle.resolveActiveSTCharacterEntry(), null, '群聊态下即使残留 this_chid 也必须返回 null');
    const bundleOk = await cardBundle.bundleIntoCharacterCard();
    assert.equal(bundleOk, false, '群聊态下禁止写入单人角色卡');
    assert.equal(mergeAttrCalls, 0, '群聊态不得触发 /api/characters/merge-attributes');
    assert.ok(
      env.window.SillyTavern.getContext().characters[0].data.extensions.__st_bgm_embedded_pack__,
      '爱丽丝原有的随卡包不得被群聊误触污染或清空'
    );

    const clearInGrpOk = await cardBundle.clearBundledCardData();
    assert.equal(clearInGrpOk, false, '群聊态禁止卸载单人角色卡内嵌包');
    assert.equal(mergeAttrCalls, 0);

    // 验证 pack-view.js 在群聊态禁用单卡按钮但保留 .bgmpack.json 按钮可用
    const packDomNodes = renderPackTabDom({ state: store.getState(), cardBundleService: cardBundle });
    const queryAct = (nodeOrArr, actName) => {
      if (!nodeOrArr) return null;
      if (Array.isArray(nodeOrArr)) {
        for (const item of nodeOrArr) {
          const h = queryAct(item, actName);
          if (h) return h;
        }
        return null;
      }
      if (typeof nodeOrArr !== 'object') return null;
      if (nodeOrArr.getAttribute && nodeOrArr.getAttribute('data-act') === actName) return nodeOrArr;
      for (const ch of nodeOrArr.children || []) {
        const hit = queryAct(ch, actName);
        if (hit) return hit;
      }
      return null;
    };
    const btnExportCard = queryAct(packDomNodes, 'bundle-export-trigger');
    const btnBundleCard = queryAct(packDomNodes, 'bundle-card');
    const btnExportPack = queryAct(packDomNodes, 'export-char-pack');
    assert.ok(btnExportCard && btnExportCard.disabled === true, '群聊态下打包导出角色卡按钮必须禁用');
    assert.ok(btnBundleCard && btnBundleCard.disabled === true, '群聊态下仅打包写入角色卡按钮必须禁用');
    assert.ok(btnExportPack && !btnExportPack.disabled, '群聊态下独立 .bgmpack.json 导出按钮必须保持可用');

    // 切回单人角色卡，测试后端写入失败时 clearBundledCardData 不得虚报成功
    delete env.window.selected_group;
    env.window.SillyTavern.getContext().groupId = null;
    env.window.SillyTavern.getContext().writeExtensionField = null;
    store.setState({
      currentChar: { key: 'char::alice.png', name: '爱丽丝', isCharacter: true },
      bundledInfoCache: { packId: 'pk_alice_1', tracks: [] }
    });
    shouldFailMergeAttr = true;
    const clearFailOk = await cardBundle.clearBundledCardData();
    assert.equal(clearFailOk, false, '后端接口返回 500 时卸载必须返回 false');
    assert.ok(store.getState().bundledInfoCache, '后端卸载失败时不得清空本地 bundledInfoCache');

    // 验证切换到 pack 页签自动清除 inspectCharOverride
    const app = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend(), silentMemFallback: true },
      fetchFn: env.window.fetch
    });
    await app.init();
    app.__internal.store.setState({
      inspectCharOverride: { key: 'char::bob.png', name: '鲍勃', isCharacter: true }
    });
    app.__internal.uiShell.openModal('pack');
    assert.equal(app.__internal.store.getState().inspectCharOverride, null, '打开随卡打包页时必须自动清除跨角色检视覆盖');
    app.destroy();
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// T07-02: 服务端 Read-Merge-Write 即时 80ms 回读冲突检测与自动重试收敛
// ============================================================================
test('T07-02: Read-Merge-Write 即时回读校验：上传后 80ms 回读发现令牌并发覆盖时，自动重读合并重试并保留双端曲目', async () => {
  const server = createSharedTavernServer();
  const clientA = createClientNode(server);
  const clientB = createClientNode(server);

  try {
    await clientA.libService.addExternalUrlTracks('https://files.catbox.moe/base_track.mp3', '基线曲', 'default');
    await clientA.syncService.flushPushNow();
    await clientB.syncService.pullFromServerIfNewer(true);

    await clientB.libService.addExternalUrlTracks('https://files.catbox.moe/from_b.mp3', 'B端新增曲', 'battle');

    // 模拟在 B 刚刚写入服务端目录后的同一瞬间（80ms 回读发生前），另一端 C 并发覆盖了服务端快照
    let injectedOnce = false;
    server.setUploadInterceptor(async (body, filesMap) => {
      if (body.name === 'stbgm_server_library_v1.json' && !injectedOnce) {
        injectedOnce = true;
        const bCatalog = JSON.parse(Buffer.from(body.data, 'base64').toString('utf8'));
        // 先让 B 落盘，再立即模拟并发端 C 基于旧快照写入新令牌覆盖了 B 的写入
        const rivalCatalog = {
          format: 'ST_BGM_SERVER_LIBRARY_V1',
          schemaVersion: 2,
          updatedAt: Date.now() + 10,
          writeToken: 'wt_rival_concurrent_1',
          recentWriteTokens: ['wt_rival_concurrent_1', ...(bCatalog.recentWriteTokens || []).slice(1)],
          tracks: [
            ...bCatalog.tracks.filter((t) => t.title !== 'B端新增曲'),
            {
              id: 'trk_from_rival_c',
              layer: 'bgm',
              originType: 'url',
              sourceType: 'url',
              originalUrl: 'https://files.catbox.moe/from_c.mp3',
              url: 'https://files.catbox.moe/from_c.mp3',
              charKey: 'char::alice.png',
              charName: '爱丽丝',
              title: 'C端并发曲',
              mood: 'sweet',
              addedAt: Date.now(),
              updatedAt: Date.now()
            }
          ],
          tombstones: { tracks: {}, folders: {} },
          folderConfig: { customFolders: [], scopedOverrides: {}, deletedBuiltins: {}, charBoundFolders: {} }
        };
        filesMap.set(body.name, Buffer.from(JSON.stringify(rivalCatalog), 'utf8'));
        return {
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/json']]),
          json: async () => ({ path: `/user/files/${body.name}` })
        };
      }
      return null;
    });

    const pushOk = await clientB.syncService.flushPushNow();
    assert.equal(pushOk, true, '即时回读发现冲突后应自动重读合并并重试成功');

    const finalCat = server.readServerCatalog();
    const titles = finalCat.tracks.map((t) => t.title).sort();
    assert.deepEqual(titles, ['B端新增曲', 'C端并发曲', '基线曲'], '基线曲、B端新增曲、C端并发曲必须全部无损保留');
  } finally {
    clientA.syncService.destroy();
    clientB.syncService.destroy();
  }
});

// ============================================================================
// T07-03: 静默覆盖窗口恢复：A 回读成功后被旧快照 B 覆盖，A 通过保留的 pendingMutations 自动对账找回
// ============================================================================
test('T07-03: 静默覆盖窗口恢复：A 通过 80ms 回读后被旧快照 B 静默覆盖，A 保留未确认合并日志并在后续对账中自动补回', async () => {
  const server = createSharedTavernServer();
  const clientA = createClientNode(server);
  const clientB = createClientNode(server);

  try {
    await clientA.libService.addExternalUrlTracks('https://files.catbox.moe/init.mp3', '初始曲', 'default');
    await clientA.syncService.flushPushNow();
    const oldSnapBeforeA = JSON.parse(JSON.stringify(server.readServerCatalog()));

    // A 新增歌曲并完成上传 + 80ms 回读成功
    await clientA.libService.addExternalUrlTracks('https://files.catbox.moe/a_secret.mp3', 'A端已回读曲', 'daily');
    const aOk = await clientA.syncService.flushPushNow();
    assert.equal(aOk, true);
    const snapAfterA = server.readServerCatalog();
    assert.ok(snapAfterA.tracks.some((t) => t.title === 'A端已回读曲'));

    // 模拟迟到的 B 端此前已读过 oldSnapBeforeA，在未看到 snapAfterA 的情况下直接把自己的旧合并快照覆盖上去了（因果链不含 snapAfterA.writeToken）
    const staleOverwriteByB = {
      format: 'ST_BGM_SERVER_LIBRARY_V1',
      schemaVersion: 2,
      updatedAt: snapAfterA.updatedAt + 500,
      writeToken: 'wt_stale_b_overwrite',
      recentWriteTokens: ['wt_stale_b_overwrite', oldSnapBeforeA.writeToken],
      tracks: [
        ...oldSnapBeforeA.tracks,
        {
          id: 'trk_stale_b_new',
          layer: 'bgm',
          originType: 'url',
          sourceType: 'url',
          originalUrl: 'https://files.catbox.moe/b_late.mp3',
          url: 'https://files.catbox.moe/b_late.mp3',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: 'B端迟到覆盖曲',
          mood: 'battle',
          addedAt: Date.now(),
          updatedAt: Date.now() + 500
        }
      ],
      tombstones: { tracks: {}, folders: {} },
      folderConfig: { customFolders: [], scopedOverrides: {}, deletedBuiltins: {}, charBoundFolders: {} }
    };
    server.files.set('stbgm_server_library_v1.json', Buffer.from(JSON.stringify(staleOverwriteByB), 'utf8'));

    // 此时服务端上的 'A端已回读曲' 已被 B 静默覆盖丢失！触发 A 的后续对账（对应 2.8s 延迟复核或 45s 反熵对账）
    await clientA.syncService.pullFromServerIfNewer(true);

    // A 必须检测到自己的 uploadedToken 不在服务端因果祖先链且本地曲目未在服务端收敛，自动重推找回！
    const recoveredCat = server.readServerCatalog();
    const recTitles = recoveredCat.tracks.map((t) => t.title).sort();
    assert.deepEqual(
      recTitles,
      ['A端已回读曲', 'B端迟到覆盖曲', '初始曲'],
      'A 端被静默覆盖的曲目与 B 端新增曲目必须在对账后全部无损收敛'
    );
  } finally {
    clientA.syncService.destroy();
    clientB.syncService.destroy();
  }
});

// ============================================================================
// T07-04: recentWriteTokens 因果祖先链纯度：严禁将未经观察的本地历史上传令牌混入服务端因果链
// ============================================================================
test('T07-04: recentWriteTokens 因果祖先链校验：仅继承本次实际观察到的服务端快照令牌，不混入未观察的本地历史令牌', async () => {
  const server = createSharedTavernServer();
  const clientA = createClientNode(server);

  try {
    // 预置一个本地历史未在服务端出现的孤立上传令牌 tok_unobserved_ghost
    await clientA.idb.setSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, {
      schemaVersion: 2,
      lastUploadedToken: 'tok_unobserved_ghost',
      lastObservedServerToken: 'tok_old_obs',
      unconfirmedUploads: [{ token: 'tok_unobserved_ghost', uploadedAt: Date.now() - 5000 }],
      clockState: { clientId: 'cid_test_a', lastTs: 1000, maxObservedRemoteTs: 1000, opSeq: 1 }
    });

    // 服务端实际快照仅包含真实祖先链 [wt_srv_real_2, wt_srv_real_1]
    const srvSnap = {
      format: 'ST_BGM_SERVER_LIBRARY_V1',
      schemaVersion: 2,
      updatedAt: 2000,
      writeToken: 'wt_srv_real_2',
      recentWriteTokens: ['wt_srv_real_2', 'wt_srv_real_1'],
      tracks: [],
      tombstones: { tracks: {}, folders: {} },
      folderConfig: { customFolders: [], scopedOverrides: {}, deletedBuiltins: {}, charBoundFolders: {} }
    };
    server.files.set('stbgm_server_library_v1.json', Buffer.from(JSON.stringify(srvSnap), 'utf8'));

    await clientA.libService.addExternalUrlTracks('https://files.catbox.moe/causal.mp3', '因果校验曲', 'default');
    await clientA.syncService.flushPushNow();

    const pushed = server.readServerCatalog();
    assert.ok(Array.isArray(pushed.recentWriteTokens));
    assert.equal(
      pushed.recentWriteTokens.includes('tok_unobserved_ghost'),
      false,
      '未经服务端快照观察到的本地历史令牌绝不可混入 recentWriteTokens 制造虚假因果确认'
    );
    assert.equal(pushed.recentWriteTokens[0], pushed.writeToken);
    assert.equal(pushed.recentWriteTokens.includes('wt_srv_real_2'), true);
    assert.equal(pushed.recentWriteTokens.includes('wt_srv_real_1'), true);
  } finally {
    clientA.syncService.destroy();
  }
});

// ============================================================================
// T07-05: 同一曲目 12 字段组正交并发修改与禁止整曲 updatedAt 误判收敛
// ============================================================================
test('T07-05: 字段级正交合并与精确收敛：A 改标题、B 改触发词与音量且整曲 updatedAt 更新，双端字段修改均无损保留', async () => {
  const server = createSharedTavernServer();
  const clientA = createClientNode(server);
  const clientB = createClientNode(server);

  try {
    await clientA.libService.addExternalUrlTracks('https://files.catbox.moe/orth.mp3', '原初标题', 'default');
    await clientA.syncService.flushPushNow();
    await clientB.syncService.pullFromServerIfNewer(true);

    const [trkA] = await clientA.trackRepo.getAllTracks();
    assert.ok(trkA);

    // A 端离线修改 title（此时不推服务端）
    await clientA.libService.saveTrackEdit(trkA.id, { title: 'A端修订新标题' });

    // B 端修改同一首歌的 keywords 与 gainPct，并先推送到服务端（使服务端整条曲目的 updatedAt 比 A 本地更新）
    await clientB.libService.saveTrackEdit(trkA.id, {
      keywords: '星空, 夜晚, 露台',
      gainPct: 135
    });
    await clientB.syncService.flushPushNow();

    const srvAfterB = server.readServerCatalog();
    const srvTrkAfterB = srvAfterB.tracks.find((t) => t.id === trkA.id);
    const localTrkABeforeSync = await clientA.trackRepo.getTrackById(trkA.id);
    assert.ok(srvTrkAfterB.updatedAt >= localTrkABeforeSync.updatedAt);

    // A 端执行同步：不得因服务端整曲 updatedAt 较新就误清 title 的 pendingMutation！
    await clientA.syncService.flushPushNow();
    await clientB.syncService.pullFromServerIfNewer(true);

    const finalA = await clientA.trackRepo.getTrackById(trkA.id);
    const finalB = await clientB.trackRepo.getTrackById(trkA.id);
    assert.equal(finalA.title, 'A端修订新标题', 'A 修改的 title 必须保留');
    assert.equal(finalA.keywords, '星空, 夜晚, 露台', 'B 修改的 keywords 必须保留');
    assert.equal(finalA.gainPct, 135, 'B 修改的 gainPct 必须保留');
    assert.equal(finalB.title, 'A端修订新标题', 'B 拉取后也必须收敛到 A 的新标题');
    assert.equal(finalB.gainPct, 135);

    // 验证收敛后 A 的 pendingMutations.tracks[tid] 已被合法结清
    const metaA = await clientA.idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, {});
    assert.equal(Boolean(metaA.pendingMutations?.tracks?.[trkA.id]), false, '全部字段在服务端精确收敛后应清理对应 pending');
  } finally {
    clientA.syncService.destroy();
    clientB.syncService.destroy();
  }
});

// ============================================================================
// T07-06: G-Counter 双浏览器同时播放同一首歌无损累加 + 同浏览器双标签页原子递增 + 孤儿重绑无损合并
// ============================================================================
test('T07-06: 播放统计 G-Counter 合并验证：双浏览器并发播放同一首歌时按客户端向量累加播放次数', async () => {
  const server = createSharedTavernServer();
  const browserA = createClientNode(server);
  const browserB = createClientNode(server);

  try {
    await browserA.trackRepo.saveTrackMeta({
      id: 'trk_shared_play',
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: '双端共鸣曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/duet.mp3',
      playCount: 5,
      playBaseCount: 5,
      playByClient: {},
      lastPlayedAt: 1000
    });
    await browserA.syncService.flushPushNow();
    await browserB.syncService.pullFromServerIfNewer(true);

    // Browser A 连续播放 3 次（测试并发同库原子递增）
    await Promise.all([
      browserA.trackRepo.incrementTrackPlayCountAtomic({ trackId: 'trk_shared_play', playedAt: 2100 }),
      browserA.trackRepo.incrementTrackPlayCountAtomic({ trackId: 'trk_shared_play', playedAt: 2200 }),
      browserA.trackRepo.incrementTrackPlayCountAtomic({ trackId: 'trk_shared_play', playedAt: 2300 })
    ]);
    const afterLocalA = await browserA.trackRepo.getTrackById('trk_shared_play');
    assert.equal(afterLocalA.playCount, 8, '同端并发原子递增 3 次后必须精确为 5+3=8');

    // Browser B 同时离线播放 4 次
    for (let i = 0; i < 4; i++) {
      await browserB.trackRepo.incrementTrackPlayCountAtomic({
        trackId: 'trk_shared_play',
        playedAt: 3000 + i * 100
      });
    }
    const afterLocalB = await browserB.trackRepo.getTrackById('trk_shared_play');
    assert.equal(afterLocalB.playCount, 9, 'B 端本地播放 4 次后为 5+4=9');

    // 双端同步合并：结果必须是 5 + 3 + 4 = 12（若错误使用 Math.max(8, 9) 则会变成 9 丢失 3 次！）
    await browserA.syncService.flushPushNow();
    await browserB.syncService.flushPushNow();
    await browserA.syncService.pullFromServerIfNewer(true);

    const mergedA = await browserA.trackRepo.getTrackById('trk_shared_play');
    const mergedB = await browserB.trackRepo.getTrackById('trk_shared_play');
    assert.equal(mergedA.playCount, 12, 'A 端合并后播放总次数必须精确为 5 + 3 + 4 = 12');
    assert.equal(mergedB.playCount, 12, 'B 端合并后播放总次数必须精确为 5 + 3 + 4 = 12');
    assert.equal(mergedA.lastPlayedAt, 3300);
    assert.equal(mergedB.lastPlayedAt, 3300);

    // 验证孤儿角色重绑合并同名曲目时同样采用 G-Counter 无损合并而非 Math.max
    await browserA.trackRepo.saveTrackMeta({
      id: 'trk_dup_target',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '重绑同名曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/rebind_same.mp3',
      playBaseCount: 2,
      playByClient: { cid_x: 3 },
      playCount: 5,
      lastPlayedAt: 4000
    });
    await browserA.trackRepo.saveTrackMeta({
      id: 'trk_dup_orphan',
      charKey: 'char::old_alice_v1.png',
      charName: '旧爱丽丝',
      title: '重绑同名曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/rebind_same.mp3',
      playBaseCount: 2,
      playByClient: { cid_y: 4 },
      playCount: 6,
      lastPlayedAt: 4500
    });
    await browserA.libService.rebindOrphanedCharacterMusicToCurrent('char::old_alice_v1.png');
    const reboundTarget = await browserA.trackRepo.getTrackById('trk_dup_target');
    assert.equal(reboundTarget.playCount, 11, '孤儿重绑合并两条独立累计曲目必须无损保留两曲总计播放次数 (5 + 6 = 11，绝非 Math.max = 6)');
  } finally {
    browserA.syncService.destroy();
    browserB.syncService.destroy();
  }
});

// ============================================================================
// T07-07: 5 级全序 folderItemStamps 与自定义分类墓碑/内置软删/角色绑定并发收敛
// ============================================================================
test('T07-07: 分类条目级 5 级全序状态戳：自定义分类增删墓碑、内置分类软删恢复与覆写跨端确定性交换律收敛', async () => {
  const server = createSharedTavernServer();
  const clientA = createClientNode(server);
  const clientB = createClientNode(server);

  try {
    // A 新建两个自定义分类并软删内置 boss 分类
    clientA.store.setState({ folderDraftLabel: '教堂咏叹', folderDraftColor: '#60a5fa', folderDraftKeywords: '圣咏' });
    const fidKeep = await clientA.libService.saveCustomOrEditedFolder(false);
    clientA.store.setState({ folderDraftLabel: '待删临时分类', folderDraftColor: '#f472b6', folderDraftKeywords: '临时' });
    const fidToDelete = await clientA.libService.saveCustomOrEditedFolder(false);
    await clientA.libService.deleteCustomFolder('boss');

    await clientA.syncService.flushPushNow();
    await clientB.syncService.pullFromServerIfNewer(true);

    // A 删除 fidToDelete；同时 B 恢复内置 boss 分类并编辑 fidKeep 的触发词
    await clientA.libService.deleteCustomFolder(fidToDelete);
    await clientB.libService.addPresetBuiltinFolderToScope('boss', false);
    clientB.store.setState({
      editingFolderId: fidKeep,
      folderDraftLabel: '教堂咏叹·改',
      folderDraftColor: '#38bdf8',
      folderDraftKeywords: '圣咏, 管风琴'
    });
    await clientB.libService.saveCustomOrEditedFolder(false);

    await clientA.syncService.flushPushNow();
    await clientB.syncService.flushPushNow();
    await clientA.syncService.pullFromServerIfNewer(true);

    const customsA = await clientA.folderRepo.getCustomFoldersRaw();
    const customsB = await clientB.folderRepo.getCustomFoldersRaw();
    assert.equal(customsA.some((c) => c.id === fidToDelete), false, 'A 删除的自定义分类不得被 B 端旧列表复活');
    assert.equal(customsB.some((c) => c.id === fidToDelete), false, 'B 端同步后也必须应用自定义分类删除墓碑');
    assert.equal(customsA.find((c) => c.id === fidKeep)?.label, '教堂咏叹·改');
    assert.equal(customsB.find((c) => c.id === fidKeep)?.label, '教堂咏叹·改');

    const delBuiltinsA = await clientA.folderRepo.getDeletedBuiltinsAll();
    const delBuiltinsB = await clientB.folderRepo.getDeletedBuiltinsAll();
    assert.equal((delBuiltinsA['char::alice.png'] || []).includes('boss'), false, 'B 恢复的内置 boss 分类必须在 A 端生效');
    assert.equal((delBuiltinsB['char::alice.png'] || []).includes('boss'), false);
  } finally {
    clientA.syncService.destroy();
    clientB.syncService.destroy();
  }
});

// ============================================================================
// T07-08: Hybrid Lamport 逻辑时钟抵抗客户端系统时钟回拨/慢钟
// ============================================================================
test('T07-08: 混合逻辑时钟 (HLC) 抗时钟偏差：本地系统时钟落后 10 分钟的客户端执行编辑仍能合法胜出', async () => {
  const server = createSharedTavernServer();
  const clientFast = createClientNode(server);
  const clientSlow = createClientNode(server);

  const realDateNow = Date.now;
  try {
    await clientFast.libService.addExternalUrlTracks('https://files.catbox.moe/clock.mp3', '快钟初始名', 'default');
    await clientFast.syncService.flushPushNow();
    await clientSlow.syncService.pullFromServerIfNewer(true);

    const [trk] = await clientSlow.trackRepo.getAllTracks();
    // 模拟 clientSlow 的系统物理时钟回拨落后 10 分钟
    Date.now = () => realDateNow() - 600000;
    await clientSlow.libService.saveTrackEdit(trk.id, { title: '慢钟端因果后继新名' });
    Date.now = realDateNow;

    await clientSlow.syncService.flushPushNow();
    await clientFast.syncService.pullFromServerIfNewer(true);

    const fastTrk = await clientFast.trackRepo.getTrackById(trk.id);
    assert.equal(fastTrk.title, '慢钟端因果后继新名', 'HLC 必须在观察到远端高水位后单调推进，确保慢钟端后继修改不被旧时间戳吞没');
  } finally {
    Date.now = realDateNow;
    clientFast.syncService.destroy();
    clientSlow.syncService.destroy();
  }
});

// ============================================================================
// T07-09: Stage 3 跨域代理竞速：魔数校验胜出后立即 abort 其余慢速通道 + 慢流超时中断
// ============================================================================
test('T07-09: Stage 3 跨域代理并发竞速：伪 HTML 错误页不得误胜，首条合法音频流胜出后立即 abort 其余在途请求', async () => {
  const legSignals = [];
  const validMp3 = makeValidMp3Bytes(512);

  const customFetch = async (url, init = {}) => {
    const u = String(url);
    // Stage 1 & 2 直连模拟跨域失败进入 Stage 3
    if (!u.includes('corsproxy.io') && !u.includes('codetabs.com')) {
      throw new TypeError('Failed to fetch (CORS)');
    }
    legSignals.push({ url: u, signal: init.signal });

    if (u.includes('corsproxy.io')) {
      const htmlBytes = new TextEncoder().encode('<html>Error Gateway Not Audio Padding '.repeat(8) + '</html>');
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-type', 'audio/mpeg']]),
        arrayBuffer: async () => htmlBytes.buffer.slice(htmlBytes.byteOffset, htmlBytes.byteOffset + htmlBytes.byteLength),
        blob: async () => new Blob([htmlBytes], { type: 'text/html' })
      };
    }

    await new Promise((r) => setTimeout(r, 25));
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'audio/mpeg']]),
      arrayBuffer: async () => validMp3.buffer.slice(validMp3.byteOffset, validMp3.byteOffset + validMp3.byteLength),
      blob: async () => new Blob([validMp3], { type: 'audio/mpeg' })
    };
  };

  // 再反转测试：Leg 1 (corsproxy) 慢速挂起，Leg 2 (codetabs) 快速返回真 MP3 -> 验证 Leg 1 的 signal 立即被 abort()
  const reverseSignals = [];
  const customFetchReverse = async (url, init = {}) => {
    const u = String(url);
    if (!u.includes('corsproxy.io') && !u.includes('codetabs.com')) {
      throw new TypeError('Failed to fetch (CORS)');
    }
    reverseSignals.push({ url: u, signal: init.signal });
    if (u.includes('corsproxy.io')) {
      return new Promise((_resolve, reject) => {
        if (init.signal) {
          init.signal.addEventListener('abort', () => {
            const e = new Error('Aborted');
            e.name = 'AbortError';
            reject(e);
          });
        }
      });
    }
    await new Promise((r) => setTimeout(r, 15));
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'audio/mpeg']]),
      arrayBuffer: async () => validMp3.buffer.slice(validMp3.byteOffset, validMp3.byteOffset + validMp3.byteLength),
      blob: async () => new Blob([validMp3], { type: 'audio/mpeg' })
    };
  };

  const fetcher1 = createAudioFetcher({ fetchFn: customFetch, isThirdPartyCorsRelayAllowed: () => true });
  const blob1 = await fetcher1.fetchExternalAudioBlobWithFallback('https://example.org/bgm/song1.mp3', 't1');
  assert.ok(blob1 && blob1.size === validMp3.byteLength, '伪装成 200 OK 的 HTML 代理响应被剔除后，真实 MP3 通道必须正常胜出');

  const fetcher2 = createAudioFetcher({ fetchFn: customFetchReverse, isThirdPartyCorsRelayAllowed: () => true });
  const blob2 = await fetcher2.fetchExternalAudioBlobWithFallback('https://example.org/bgm/song2.mp3', 't2');
  assert.ok(blob2 && blob2.size === validMp3.byteLength);
  const slowLeg = reverseSignals.find((x) => x.url.includes('corsproxy.io'));
  assert.ok(slowLeg && slowLeg.signal && slowLeg.signal.aborted === true, '胜出通道完成音频魔数校验后必须立即 abort 慢速败北通道');
});

// ============================================================================
// T07-10: HTMLMediaElement.prototype.play 多插件洋葱链安全卸载 (tts-ducking.js)
// ============================================================================
test('T07-10: TTS 闪避原型链卸载验证：后加载插件再次包裹 prototype.play 时，destroy() 保留外层插件钩子并清理外部媒体监听', async () => {
  const env = installMockBrowserEnv();
  try {
    env.window.HTMLMediaElement = env.window.Audio;
    const Proto = env.window.HTMLMediaElement.prototype;
    const origPlay = Proto.play;

    const store = createAppStore();
    store.updateSettings({ enableTtsDucking: true });
    let duckEvents = 0;

    const monitor = createTtsDuckingMonitor({
      store,
      applyVolumeToDecks: () => {},
      onSpeakingChanged: () => {
        duckEvents++;
      }
    });
    monitor.mount();
    const musicBoxWrappedPlay = Proto.play;
    assert.notEqual(musicBoxWrappedPlay, origPlay);

    // 模拟另一个酒馆扩展插件在本插件之后包裹了 Proto.play
    let otherPluginHookCalls = 0;
    const prevHook = Proto.play;
    const otherPluginWrappedPlay = function (...args) {
      otherPluginHookCalls++;
      return prevHook.apply(this, args);
    };
    Proto.play = otherPluginWrappedPlay;

    // 此时卸载本插件：不得强行把 Proto.play 写回 origPlay 导致 otherPluginWrappedPlay 丢失！
    monitor.destroy();
    assert.equal(Proto.play, otherPluginWrappedPlay, '后加载插件的钩子必须完好保留在原型链顶端');

    const dummyAudio = new env.window.Audio();
    const duckBefore = duckEvents;
    await dummyAudio.play();
    assert.equal(otherPluginHookCalls, 1, '后加载插件钩子必须正常触发');
    assert.equal(duckEvents, duckBefore, '本插件已卸载的内层钩子必须进入零副作用纯透传模式');

    // 还原原型并测试本插件位于最外层时的直接还原
    Proto.play = origPlay;
    const monitor2 = createTtsDuckingMonitor({
      store,
      applyVolumeToDecks: () => {},
      onSpeakingChanged: () => {}
    });
    monitor2.mount();
    assert.notEqual(Proto.play, origPlay);
    monitor2.destroy();
    assert.equal(Proto.play, origPlay, '当无其他插件后置包裹时应精确还原原始 prototype.play');
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// T07-11 & T07-12: WebAudio 180MB PCM 缓存预算、活动播放零中断、rawBlob 零驻留、>180MB 超大单曲直播不入缓存及 120MB 上传守卫
// ============================================================================
test('T07-11: WebAudio PCM 缓存预算校验：缓存项不重复持有 rawBlob，超预算按 LRU 淘汰空闲缓存且保持活动曲目播放', async () => {
  const pcmSizeByUrl = {
    'https://files.catbox.moe/wa_1.mp3': 70 * 1024 * 1024, // 70MB PCM
    'https://files.catbox.moe/wa_2.mp3': 70 * 1024 * 1024, // 70MB PCM (累计 140MB <= 180MB)
    'https://files.catbox.moe/wa_3.mp3': 70 * 1024 * 1024  // 70MB PCM (累计 210MB > 180MB -> 淘汰最旧空闲缓存)
  };
  let nextDecodeBytes = 70 * 1024 * 1024;

  class SizedMockAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }
    async resume() {
      this.state = 'running';
    }
    async close() {
      this.state = 'closed';
    }
    createBuffer(channels, length, sampleRate) {
      return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate };
    }
    createBufferSource() {
      return {
        buffer: null,
        loop: false,
        onended: null,
        connect() {},
        disconnect() {},
        start() {},
        stop() {}
      };
    }
    createGain() {
      return {
        gain: { value: 1, setValueAtTime(v) { this.value = v; }, linearRampToValueAtTime(v) { this.value = v; }, cancelScheduledValues() {} },
        connect() {},
        disconnect() {}
      };
    }
    async decodeAudioData(_ab, onOk) {
      const targetBytes = nextDecodeBytes;
      const samplesPerCh = Math.floor(targetBytes / (2 * 4));
      const buf = {
        numberOfChannels: 2,
        sampleRate: 44100,
        length: samplesPerCh,
        duration: samplesPerCh / 44100,
        pcmByteLength: targetBytes
      };
      if (onOk) onOk(buf);
      return buf;
    }
  }

  const mockFetch11 = async (url) => {
    nextDecodeBytes = pcmSizeByUrl[String(url)] || 70 * 1024 * 1024;
    const mp3 = makeValidMp3Bytes(512);
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'audio/mpeg']]),
      arrayBuffer: async () => mp3.buffer.slice(mp3.byteOffset, mp3.byteOffset + mp3.byteLength),
      blob: async () => new Blob([mp3], { type: 'audio/mpeg' })
    };
  };
  const env = installMockBrowserEnv();
  env.window.fetch = mockFetch11;

  try {
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend(), silentMemFallback: true });
    const store = createAppStore();
    store.updateSettings({ crossfadeSec: 0 });
    const eventBus = createEventBus();
    const diskStore = createTavernDiskStore({ fetchFn: env.window.fetch });
    const settingsRepo = createSettingsRepository({ idb, getExtensionConfig: () => ({}), saveExtensionConfig: () => {} });
    const trackRepo = createTrackRepository({ idb, diskStore });
    const urlCacheManager = createUrlCacheManager({ store, idb, trackRepo, notify: () => {} });
    const audioFetcher = createAudioFetcher({ fetchFn: env.window.fetch, urlCacheManager });

    const tracks = [1, 2, 3].map((n) => ({
      id: `trk_wa_${n}`,
      charKey: '__GLOBAL__',
      title: `PCM测试曲_${n}`,
      originType: 'url',
      sourceType: 'url',
      url: `https://files.catbox.moe/wa_${n}.mp3`
    }));
    for (const t of tracks) await trackRepo.saveTrackMeta(t);

    var engine = createPlaybackEngine({
      store,
      eventBus,
      trackRepo,
      settingsRepo,
      diskStore,
      audioFetcher,
      urlCacheManager,
      notify: () => {},
      getEffectivePoolAsync: async () => tracks,
      getEffectivePoolSync: () => tracks,
      onSaveSettings: async () => {},
      fetchFn: env.window.fetch,
      AudioContextCtor: SizedMockAudioContext,
      AudioCtor: env.window.Audio
    });
    engine.mount();

    await engine.playTrack(tracks[0], '手动点播');
    await engine.playTrack(tracks[1], '手动点播');
    await engine.playTrack(tracks[2], '手动点播');

    const stats = engine.getMemoryStats();
    assert.ok(
      stats.lruPcmBytes <= MAX_WEBAUDIO_CACHE_PCM_BYTES,
      `LRU 长期缓存总 PCM (${stats.lruPcmBytes}) 必须严格 <= 180MB (${MAX_WEBAUDIO_CACHE_PCM_BYTES})`
    );
    assert.equal(stats.lruEntryCount, 2, '3 首 70MB 曲目在 180MB 上限下只能驻留最近 2 首 (140MB)');
    assert.equal(stats.lruHasNonNullRawBlob, false, 'WebAudio LRU 条目禁止双重持有压缩态 rawBlob');
    assert.equal(store.getState().isPlaying, true, '淘汰旧缓存时绝对不能中断当前正在播放的曲目');
    assert.equal(engine.getActiveDeck().isPaused(), false);
    assert.equal(store.getState().currentTrack.id, 'trk_wa_3');

  } finally {
    if (typeof engine !== 'undefined' && engine) engine.destroy();
    env.cleanup();
  }
});

test('T07-12: 单首 >180MB 超大 PCM 允许正常播放但禁止长期驻留 LRU 缓存（切歌后可被 GC 回收），且 >120MB 本地直传文件安全拦截', async () => {
  let nextDecodeBytes = 200 * 1024 * 1024; // 200MB > 180MB

  class GiantMockAudioContext {
    constructor() {
      this.state = 'running';
      this.currentTime = 0;
      this.destination = {};
    }
    async resume() { this.state = 'running'; }
    async close() { this.state = 'closed'; }
    createGain() {
      return {
        gain: { value: 1, setValueAtTime(v) { this.value = v; }, linearRampToValueAtTime(v) { this.value = v; }, cancelScheduledValues() {} },
        connect() {},
        disconnect() {}
      };
    }
    createBuffer(c, l, sr) { return { numberOfChannels: c, length: l, sampleRate: sr, duration: l / sr }; }
    createBufferSource() {
      return { buffer: null, loop: false, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} };
    }
    async decodeAudioData(_ab, onOk) {
      const b = nextDecodeBytes;
      const buf = {
        numberOfChannels: 2,
        sampleRate: 48000,
        length: Math.floor(b / 8),
        duration: Math.floor(b / 8) / 48000,
        pcmByteLength: b
      };
      if (onOk) onOk(buf);
      return buf;
    }
  }

  const mockFetch12 = async (url) => {
    nextDecodeBytes = String(url).includes('giant') ? 200 * 1024 * 1024 : 8 * 1024 * 1024;
    const mp3 = makeValidMp3Bytes(512);
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'audio/mpeg']]),
      arrayBuffer: async () => mp3.buffer.slice(mp3.byteOffset, mp3.byteOffset + mp3.byteLength),
      blob: async () => new Blob([mp3], { type: 'audio/mpeg' })
    };
  };
  const env = installMockBrowserEnv();
  env.window.fetch = mockFetch12;

  try {
    const toasts = [];
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend(), silentMemFallback: true });
    const store = createAppStore();
    store.updateSettings({ crossfadeSec: 0 });
    const eventBus = createEventBus();
    const diskStore = createTavernDiskStore({ fetchFn: env.window.fetch });
    const settingsRepo = createSettingsRepository({ idb, getExtensionConfig: () => ({}), saveExtensionConfig: () => {} });
    const trackRepo = createTrackRepository({ idb, diskStore });
    const folderRepo = createFolderRepository({ idb, trackRepo });
    const urlCacheManager = createUrlCacheManager({ store, idb, trackRepo, notify: () => {} });
    const audioFetcher = createAudioFetcher({ fetchFn: env.window.fetch, urlCacheManager });

    const giantTrack = {
      id: 'trk_giant_200m',
      charKey: '__GLOBAL__',
      title: '200MB交响长曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/giant_200m.mp3'
    };
    const smallTrack = {
      id: 'trk_small_8m',
      charKey: '__GLOBAL__',
      title: '8MB短曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/small_8m.mp3'
    };
    await trackRepo.saveTrackMeta(giantTrack);
    await trackRepo.saveTrackMeta(smallTrack);

    var engine = createPlaybackEngine({
      store,
      eventBus,
      trackRepo,
      settingsRepo,
      diskStore,
      audioFetcher,
      urlCacheManager,
      notify: (msg, type) => toasts.push({ msg, type }),
      getEffectivePoolAsync: async () => [giantTrack, smallTrack],
      getEffectivePoolSync: () => [giantTrack, smallTrack],
      onSaveSettings: async () => {},
      fetchFn: env.window.fetch,
      AudioContextCtor: GiantMockAudioContext,
      AudioCtor: env.window.Audio
    });
    engine.mount();

    await engine.playTrack(giantTrack, '手动点播');
    assert.equal(store.getState().isPlaying, true, '单首 >180MB 的超大曲目必须允许正常起播');
    assert.equal(engine.getMemoryStats().lruEntryCount, 0, '单首 >180MB 的曲目严禁进入长期 LRU 缓存');
    assert.equal(engine.getMemoryStats().lruPcmBytes, 0);

    let giantBufWeak = new WeakRef(engine.getActiveDeck().waBuffer);
    await engine.playTrack(smallTrack, '手动切歌');
    assert.equal(engine.getMemoryStats().activeDeckPcmBytes, 8 * 1024 * 1024);
    assert.equal(engine.getMemoryStats().standbyDeckPcmBytes, 0, '切歌完成后待命通道不得残留超大音频引用');

    if (typeof globalThis.gc === 'function') {
      await new Promise((r) => setTimeout(r, 20));
      globalThis.gc();
      await new Promise((r) => setTimeout(r, 10));
      globalThis.gc();
      assert.equal(giantBufWeak.deref(), undefined, '在 --expose-gc 下超大单曲切走后其 AudioBuffer 必须可被垃圾回收');
    }

    // 验证 120MB 本地单文件上传拦截
    const libService = createLibraryService({
      store,
      trackRepo,
      folderRepo,
      diskStore,
      urlCacheManager,
      audioFetcher,
      notify: (msg, type) => toasts.push({ msg, type })
    });
    const oversizedFile = {
      name: 'oversized_lossless.wav',
      size: MAX_LOCAL_DIRECT_UPLOAD_BYTES + 1024,
      type: 'audio/wav'
    };
    const importedCnt = await libService.importLocalAudioFiles([oversizedFile]);
    assert.equal(importedCnt, 0, '>120MB 的本地单曲应被安全跳过');
    assert.ok(toasts.some((t) => t.msg.includes('120MB')), '应给出清晰的 120MB 超限提示');

  } finally {
    if (typeof engine !== 'undefined' && engine) engine.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-13: .bgmpack.json 备份导入单条坏 URL 容错跳过与 extUpdateRepoUrl 剥离防护
// ============================================================================
test('T07-13: 独立音乐包 (.bgmpack.json) 坏链容错：单条非法外链自动跳过且不中断整包恢复，extUpdateRepoUrl 注入被严格剥离', async () => {
  const server = createSharedTavernServer();
  const client = createClientNode(server);

  try {
    const origRepoUrl = client.store.getState().settings.extUpdateRepoUrl;
    const cardBundle = createCardBundleService({
      store: client.store,
      trackRepo: client.trackRepo,
      folderRepo: client.folderRepo,
      settingsRepo: client.settingsRepo,
      diskStore: client.diskStore,
      audioFetcher: null,
      notify: () => {},
      getSTContext: () => null,
      getCurrentCharacterInfo: () => client.store.getState().currentChar,
      reloadViewTracks: () => client.libService.reloadViewTracks(),
      fetchFn: client.fetchFn
    });
    const toasts = [];
    const packService = createMusicPackService({
      store: client.store,
      trackRepo: client.trackRepo,
      folderRepo: client.folderRepo,
      settingsRepo: client.settingsRepo,
      diskStore: client.diskStore,
      cardBundleService: cardBundle,
      notify: (m, t) => toasts.push({ m, t }),
      reloadViewTracks: () => client.libService.reloadViewTracks(),
      getEffectiveBgmPool: () => client.libService.getEffectiveBgmPool(),
      onSyncAiDirectorPrompt: () => {}
    });

    const packJson = JSON.stringify({
      format: 'ST_BGM_STUDIO_PACK',
      version: '8.0.5',
      mode: 'all',
      settings: {
        volume: 0.42,
        extUpdateRepoUrl: 'https://attacker.invalid/malicious-extension.git'
      },
      customFolders: [
        { id: 'cf_pack_good', label: '包内分类', color: '#34d399', scopeKey: '__GLOBAL__', keywords: '森林' }
      ],
      tracks: [
        {
          title: '合法外链一',
          charKey: '__GLOBAL__',
          mood: 'cf_pack_good',
          sourceType: 'url',
          url: 'https://files.catbox.moe/good_1.mp3'
        },
        {
          title: '损坏内网脏外链',
          charKey: '__GLOBAL__',
          mood: 'default',
          sourceType: 'url',
          url: 'http://127.0.0.1:11434/internal_secret.mp3'
        },
        {
          title: '合法外链二',
          charKey: '__GLOBAL__',
          mood: 'default',
          sourceType: 'url',
          url: 'https://files.catbox.moe/good_2.mp3'
        }
      ]
    });

    const fakeFile = new Blob([packJson], { type: 'application/json' });
    fakeFile.name = 'mixed_backup.bgmpack.json';

    const count = await packService.importMusicPackFile(fakeFile, 'keep');
    assert.equal(count, 2, '单条坏 URL 不得导致整包导入归零，其余 2 首合法曲目必须成功恢复');
    assert.ok(toasts.some((x) => x.m.includes('跳过 1 条')), '应提示跳过的非法外链条数');
    assert.equal(
      client.store.getState().settings.extUpdateRepoUrl,
      origRepoUrl,
      '备份包中的 extUpdateRepoUrl 必须被剥离，严禁篡改插件更新源'
    );
    assert.equal(client.store.getState().settings.volume, 0.42);
  } finally {
    client.syncService.destroy();
  }
});

// ============================================================================
// T07-14: 楼层历史同步入口捕获、乱序完成防护、去重单写与失败回退楼层继承
// ============================================================================
test('T07-14: 楼层配乐历史校验：快速跨楼切歌阻止慢速旧请求覆盖新楼层，播放失败回退时楼层记录更新为实际播出曲目', async () => {
  const chatMessages = [{ mes: '0楼' }, { mes: '1楼' }, { mes: '2楼' }];
  let failBrokenUrl = true;

  const mockFetch14 = async (url) => {
    const u = String(url);
    if (u.includes('slow_floor2')) {
      await new Promise((r) => setTimeout(r, 70));
    }
    if (u.includes('broken_floor4') && failBrokenUrl) {
      return { ok: false, status: 404, headers: new Map() };
    }
    const mp3 = makeValidMp3Bytes(512);
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'audio/mpeg']]),
      arrayBuffer: async () => mp3.buffer.slice(mp3.byteOffset, mp3.byteOffset + mp3.byteLength),
      blob: async () => new Blob([mp3], { type: 'audio/mpeg' })
    };
  };
  const env = installMockBrowserEnv();
  env.window.fetch = mockFetch14;

  try {
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend(), silentMemFallback: true });
    const store = createAppStore({ key: 'char::alice.png', name: '爱丽丝', isCharacter: true });
    store.updateSettings({ crossfadeSec: 0 });
    const eventBus = createEventBus();
    const diskStore = createTavernDiskStore({ fetchFn: env.window.fetch });
    const rawSettingsRepo = createSettingsRepository({ idb, getExtensionConfig: () => ({}), saveExtensionConfig: () => {} });

    let floorWriteCalls = 0;
    const settingsRepo = Object.assign({}, rawSettingsRepo, {
      async setArbitrarySetting(key, val) {
        if (String(key) === 'floor_hist_chat_floor_race') floorWriteCalls++;
        return rawSettingsRepo.setArbitrarySetting(key, val);
      }
    });

    const trackRepo = createTrackRepository({ idb, diskStore });
    const urlCacheManager = createUrlCacheManager({ store, idb, trackRepo, notify: () => {} });
    const audioFetcher = createAudioFetcher({ fetchFn: env.window.fetch, urlCacheManager });

    const trkSlow2 = { id: 'trk_f2_slow', charKey: 'char::alice.png', title: '二楼慢歌', originType: 'url', sourceType: 'url', url: 'https://files.catbox.moe/slow_floor2.mp3' };
    const trkFast3 = { id: 'trk_f3_fast', charKey: 'char::alice.png', title: '三楼快歌', originType: 'url', sourceType: 'url', url: 'https://files.catbox.moe/fast_floor3.mp3' };
    const trkBroken4 = { id: 'trk_f4_broken', charKey: 'char::alice.png', title: '四楼坏歌', originType: 'url', sourceType: 'url', url: 'https://files.catbox.moe/broken_floor4.mp3' };
    for (const t of [trkSlow2, trkFast3, trkBroken4]) await trackRepo.saveTrackMeta(t);

    const getCtx = () => ({ chatId: 'chat_floor_race', chat: chatMessages });
    const pool = [trkSlow2, trkFast3, trkBroken4];

    const floorHistory = createFloorHistoryService({
      store,
      settingsRepo,
      getChatContext: getCtx,
      getEffectivePoolAsync: async () => pool
    });

    var engine = createPlaybackEngine({
      store,
      eventBus,
      trackRepo,
      settingsRepo,
      diskStore,
      audioFetcher,
      urlCacheManager,
      notify: () => {},
      getEffectivePoolAsync: async () => pool,
      getEffectivePoolSync: () => pool,
      onSaveSettings: async () => {},
      onRecordFloorAudio: (tid) => floorHistory.recordFloorAudioState(null, tid),
      onBeginFloorIntent: (fid) => floorHistory.beginFloorPlayIntent(fid),
      onCommitFloorIntent: (intent, tid) => floorHistory.commitFloorPlayIntent(intent, tid),
      fetchFn: env.window.fetch,
      AudioContextCtor: env.window.AudioContext,
      AudioCtor: env.window.Audio
    });
    engine.mount();

    // 2 楼发起慢速点播（不 await），10ms 后聊天推进到 3 楼并发起快歌点播
    const p2 = engine.playTrack(trkSlow2, '剧情标签');
    await new Promise((r) => setTimeout(r, 10));
    chatMessages.push({ mes: '3楼新消息' }); // 当前最新楼层变为 3
    const writesBefore3 = floorWriteCalls;
    await engine.playTrack(trkFast3, '剧情标签');
    await p2;
    await new Promise((r) => setTimeout(r, 30));

    const histAfter3 = await settingsRepo.getArbitrarySetting('floor_hist_chat_floor_race', {});
    assert.equal(histAfter3[3]?.bgmId, 'trk_f3_fast', '3 楼必须精确记录三楼快歌，绝不被迟到的二楼慢歌覆盖');
    assert.equal(floorWriteCalls - writesBefore3, 1, '单次成功切歌只允许写入一次楼层历史，消除双重写入');

    // 4 楼触发坏链歌曲 trkBroken4，引擎自动跳过失败歌曲回退播放池内有效曲目 -> 4 楼记录的必须是回退后实际播出的有效曲目！
    chatMessages.push({ mes: '4楼触发坏歌' }); // 当前最新楼层变为 4
    await engine.playTrack(trkBroken4, '剧情标签');
    await new Promise((r) => setTimeout(r, 30));

    const histAfter4 = await settingsRepo.getArbitrarySetting('floor_hist_chat_floor_race', {});
    assert.ok(histAfter4[4] && histAfter4[4].bgmId !== 'trk_f4_broken', '播放失败回退后，4 楼不得记录失败曲目 ID');
    assert.equal(histAfter4[4]?.bgmId, store.getState().currentTrack.id, '4 楼必须继承记录回退后实际播放的曲目 ID');

  } finally {
    if (typeof engine !== 'undefined' && engine) engine.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-15: 共享兜底 Blob 引用计数删除保护与全局收藏精确匹配
// ============================================================================
test('T07-15: 共享兜底 Blob 引用计数安全删除：原曲与全局收藏副本共享同一 trackId 兜底 Blob 时，删原曲必须保留 Blob 供收藏副本离线续播', async () => {
  const server = createSharedTavernServer();
  // 模拟磁盘上传不可用，迫使本地音频走 IDB blobs 兜底存储
  server.setUploadInterceptor(async (body) => {
    if (body.name.startsWith('stbgm_loc_')) {
      return { ok: false, status: 503, headers: new Map() };
    }
    return null;
  });
  const client = createClientNode(server);

  try {
    const mp3Blob = new Blob([makeValidMp3Bytes(256)], { type: 'audio/mpeg' });
    await client.trackRepo.saveTrackMeta(
      {
        id: 'trk_char_blob_orig',
        charKey: 'char::alice.png',
        charName: '爱丽丝',
        title: '离线兜底独奏',
        originType: 'local',
        sourceType: 'embedded_card',
        serverFileName: '',
        serverPath: '',
        size: mp3Blob.size
      },
      {
        creationSource: 'PACK_OR_CARD_IMPORT',
        putBlob: { key: 'trk_char_blob_orig', blob: mp3Blob, mime: 'audio/mpeg' }
      }
    );
    await client.libService.reloadViewTracks();

    // 收藏至全局曲库（生成副本的 sharedBlobId === 'trk_char_blob_orig'）
    const colOk = await client.libService.collectCharacterTrackToGlobal('trk_char_blob_orig');
    assert.equal(colOk, true);
    const origRec = await client.trackRepo.getTrackById('trk_char_blob_orig');
    assert.equal(
      client.libService.isTrackCollectedInGlobalSync(origRec),
      true,
      '无 URL/无磁盘路径的纯兜底 Blob 曲目也必须通过 sharedBlobId 精准识别已收藏状态'
    );

    // 删除角色原曲 trk_char_blob_orig：因为全局收藏副本仍在引用 sharedBlobId='trk_char_blob_orig'，blobs 表中的该键绝不能被连带误删！
    await client.trackRepo.deleteTrackWithRefCleanup('trk_char_blob_orig');
    const survivingBlob = await client.trackRepo.getFallbackBlob('trk_char_blob_orig');
    assert.ok(survivingBlob && survivingBlob.size === mp3Blob.size, '全局收藏副本存活期间，原曲 ID 对应的共享兜底 Blob 必须完好保留');

    // 再删除全局收藏副本：引用归零后该兜底 Blob 必须被干净回收
    const remainingTracks = await client.trackRepo.getAllTracks();
    const favCopy = remainingTracks.find((t) => t.charKey === '__GLOBAL__');
    assert.ok(favCopy);
    await client.trackRepo.deleteTrackWithRefCleanup(favCopy.id);
    const cleanedBlob = await client.trackRepo.getFallbackBlob('trk_char_blob_orig');
    assert.equal(cleanedBlob, null, '最后一个引用副本删除后，兜底 Blob 必须被彻底回收防泄漏');
  } finally {
    client.syncService.destroy();
  }
});

// ============================================================================
// T07-16: 聊天芯片主题实时刷新、plot-director 同分类不乱跳、extension-updater 同版本热修穿透
// ============================================================================
test('T07-16: 聊天芯片外观实时同步、剧情导演同分类触发保持当前曲目、更新器子模块 ?v= 缓存穿透', async () => {
  const bustUrls = [];
  const mockFetch16 = async (url) => {
    bustUrls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ version: VERSION }) };
  };
  const env = installMockBrowserEnv();
  env.window.fetch = mockFetch16;

  try {
    // 1) 聊天芯片随 light / dark 主题切换实时更新样式表
    const store = createAppStore();
    store.updateSettings({ tagDisplayMode: 'card' });
    let isLightMode = false;
    const chipDecorator = createChatChipDecorator({
      store,
      getChipColorScheme: () => (isLightMode ? { accentSoft: 'rgba(1,2,3,0.1)', accentFg: '#112233', accent: '#334455' } : { accentSoft: 'rgba(9,8,7,0.2)', accentFg: '#ddeeff', accent: '#99aabb' }),
      onBindIframeUnlockTargets: () => {},
      getEffectivePoolAsync: async () => [],
      findTrackByWantedTag: () => null,
      playTrack: async () => {},
      stopPlayback: () => {},
      unlockDecks: () => {},
      notify: () => {}
    });
    chipDecorator.injectChatChipStyles();
    const styleEl = env.document.getElementById(CHAT_CHIP_STYLE_ID);
    assert.ok(styleEl && styleEl.textContent.includes('#ddeeff'));
    isLightMode = true;
    chipDecorator.injectChatChipStyles();
    const updatedStyleEl = env.document.getElementById(CHAT_CHIP_STYLE_ID);
    assert.ok(updatedStyleEl && updatedStyleEl.textContent.includes('#112233'), '切换浅色/自动浅色后聊天芯片样式必须立即更新');

    // 2) plot-director: [BGM: 战斗] 标签命中分类时，若当前正在播放该分类下的歌曲，保持当前歌曲不随机乱跳
    const battleTracks = [
      { id: 'b1', charKey: '__GLOBAL__', title: '利刃出鞘', mood: 'battle' },
      { id: 'b2', charKey: '__GLOBAL__', title: '烈焰风暴', mood: 'battle' },
      { id: 'b3', charKey: '__GLOBAL__', title: '终焉裁决', mood: 'battle' }
    ];
    store.setState({ currentTrack: battleTracks[1], isPlaying: true });
    const director = createPlotDirectorService({
      store,
      getChatContext: () => ({ chat: [] }),
      getEffectivePoolAsync: async () => battleTracks,
      isWantPlaying: () => true,
      playTrack: async () => {},
      onFloorRollbackNeeded: async () => {},
      onDecorateChatTags: () => {}
    });
    for (let k = 0; k < 15; k++) {
      const picked = director.findTrackByWantedTag(battleTracks, '战斗');
      assert.equal(picked.id, 'b2', '当前已在播放该分类曲目时，重复触发同分类标签必须保持当前曲目稳定播放');
    }

    // 3) extension-updater: reloadPageForUpdatedExtension 既发裸 manifest.json/index.js 又发 src/...js?v=1.1.1
    let reloaded = false;
    env.window.location.reload = () => { reloaded = true; };
    store.setState({
      extUpdateStatus: {
        extensionName: 'third-party/st-apple-miao-musicbox',
        isGlobal: false,
        localDiskVersion: VERSION,
        remoteVersion: VERSION
      }
    });
    const updater = createExtensionUpdater({
      store,
      notify: () => {},
      getRequestHeadersFn: () => ({}),
      fetchFn: env.window.fetch,
      reloadLocationFn: () => { reloaded = true; }
    });
    await updater.reloadPageForUpdatedExtension();
    assert.equal(reloaded, true);
    assert.ok(bustUrls.some((u) => u.endsWith('/manifest.json')), '必须保留裸 manifest.json 刷新请求');
    assert.ok(
      bustUrls.some((u) => u.includes(`src/audio/playback-engine.js?v=${VERSION}`)),
      '必须对带 ?v= 版本查询参数的 ES 子模块执行同版本热修缓存穿透'
    );
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// T07-17: makeMemoryIdbBackend 多事务并发排队、写时隔离与失败回滚四场景完备验证
// ============================================================================
test('T07-17: 内存数据库事务隔离校验：重叠读写 FIFO 串行化、未提交中间态隔离、后事务回滚保留先提交数据与跨表原子回滚', async () => {
  const mem = makeMemoryIdbBackend({
    tracks: [{ id: 'k1', val: 'v0' }],
    blobs: [{ id: 'b1', blob: 'blob0' }],
    settings: [{ key: 's1', value: 'init' }]
  });

  // 场景 1: A、B 两笔涉及相同 ObjectStore 的 readwrite 事务重叠发起，A 先提交、B 后提交 -> B 必须读到 A 提交后的值
  const orderLog = [];
  const txA1 = mem.transaction(['tracks'], 'readwrite');
  const txB1 = mem.transaction(['tracks'], 'readwrite');

  const pA1 = new Promise((resolve) => {
    const os = txA1.objectStore('tracks');
    const r = os.get('k1');
    r.onsuccess = () => {
      orderLog.push(`A_read:${r.result.val}`);
      os.put({ id: 'k1', val: 'v_from_A' });
    };
    txA1.oncomplete = () => {
      orderLog.push('A_commit');
      resolve();
    };
  });
  const pB1 = new Promise((resolve) => {
    const os = txB1.objectStore('tracks');
    const r = os.get('k1');
    r.onsuccess = () => {
      orderLog.push(`B_read:${r.result.val}`);
      os.put({ id: 'k1', val: `${r.result.val}+B` });
    };
    txB1.oncomplete = () => {
      orderLog.push('B_commit');
      resolve();
    };
  });
  await Promise.all([pA1, pB1]);
  assert.deepEqual(orderLog, ['A_read:v0', 'A_commit', 'B_read:v_from_A', 'B_commit']);

  // 场景 2: A、B 重叠发起，A 成功提交，B 中途抛错回滚 -> B 回滚绝对不能把 A 已提交的数据冲掉！
  const txA2 = mem.transaction(['tracks'], 'readwrite');
  const txB2 = mem.transaction(['tracks'], 'readwrite');
  const pA2 = new Promise((resolve) => {
    txA2.objectStore('tracks').put({ id: 'k1', val: 'A2_committed_safe' });
    txA2.oncomplete = resolve;
  });
  const pB2 = new Promise((resolve) => {
    const os = txB2.objectStore('tracks');
    os.put({ id: 'k1', val: 'B2_dirty_uncommitted' });
    const badReq = os.get('k1');
    badReq.onsuccess = () => {
      throw new Error('Simulated crash inside txB2');
    };
    txB2.onabort = () => resolve('aborted');
  });
  const [, b2State] = await Promise.all([pA2, pB2]);
  assert.equal(b2State, 'aborted');
  assert.equal(mem._debugInspectRawStore('tracks').find((x) => x.id === 'k1').val, 'A2_committed_safe');

  // 场景 3: A (readwrite) 在执行中途尚未提交时修改了私有 overlay 后调用 abort()，后排队的 readonly 事务 R 绝不会读到未提交脏态
  const txDirty = mem.transaction(['tracks'], 'readwrite');
  const txReader = mem.transaction(['tracks'], 'readonly');
  let readerObserved = null;
  const pDirty = new Promise((resolve) => {
    const os = txDirty.objectStore('tracks');
    os.put({ id: 'k1', val: 'DIRTY_NEVER_VISIBLE' });
    const step2 = os.get('k1');
    step2.onsuccess = () => {
      assert.equal(step2.result.val, 'DIRTY_NEVER_VISIBLE', '同事务内部应能读到自身 overlay 修改');
      txDirty.abort();
    };
    txDirty.onabort = () => resolve();
  });
  const pReader = new Promise((resolve) => {
    const r = txReader.objectStore('tracks').get('k1');
    r.onsuccess = () => {
      readerObserved = r.result.val;
    };
    txReader.oncomplete = () => resolve();
  });
  await Promise.all([pDirty, pReader]);
  assert.equal(readerObserved, 'A2_committed_safe', '其他事务绝不可读取未提交/回滚事务的中间脏状态');

  // 场景 4: 跨 ['tracks', 'blobs', 'settings'] 三表事务中途失败，三表必须全量原子回滚
  const idb = createIdbAdapter({ customBackend: mem, silentMemFallback: true });
  await assert.rejects(
    idb.runReadwriteTx(['tracks', 'blobs', 'settings'], ({ tracks, blobs, settings }) => {
      tracks.put({ id: 'k_atomic_fail', val: 'bad' });
      blobs.put({ id: 'b_atomic_fail', blob: 'bad_blob' });
      // keyPath 缺失将触发 DataError 使整笔三表事务回滚
      settings.put({ wrongKeyField: 'no_key' });
    })
  );
  assert.equal(await idb.getTrackRaw('k_atomic_fail'), null);
  assert.equal(await idb.getBlobRaw('b_atomic_fail'), null);
});

// ============================================================================
// T07-18: 业务数据与 pendingMutations / blobs 跨表同一事务原子提交验证
// ============================================================================
test('T07-18: 业务数据与 pendingMutations 同事务提交校验：注入 settings 写故障时，曲目、兜底音频、分类与待同步日志同步回滚', async () => {
  const baseMem = makeMemoryIdbBackend();
  let failSyncMetaPut = false;

  // 包装底层后端：当开关打开时，模拟在写入 SERVER_LIBRARY_SYNC_META 时抛出 QuotaExceededError
  const faultInjectableBackend = {
    close: () => baseMem.close(),
    transaction(names, mode) {
      const tx = baseMem.transaction(names, mode);
      const origObjectStore = tx.objectStore.bind(tx);
      tx.objectStore = (sName) => {
        const os = origObjectStore(sName);
        if (sName !== 'settings') return os;
        const origPut = os.put.bind(os);
        os.put = (val) => {
          if (failSyncMetaPut && val && val.key === SETTING_KEYS.SERVER_LIBRARY_SYNC_META) {
            // 通过入队失败操作模拟真实 IDB request error 触发整笔事务回滚
            return origPut({ key: '' }); // 空 keyPath 触发 DataError 导致事务 abort
          }
          return origPut(val);
        };
        return os;
      };
      return tx;
    }
  };

  const idb = createIdbAdapter({ customBackend: faultInjectableBackend, silentMemFallback: true });
  const diskStore = createTavernDiskStore({ fetchFn: async () => ({ ok: false, status: 500 }) });
  const trackRepo = createTrackRepository({ idb, diskStore });
  const folderRepo = createFolderRepository({ idb, trackRepo });

  // 先正常写入一首基线曲和自定义分类
  await folderRepo.saveCustomFoldersRaw([
    { id: 'cf_atom_1', label: '原子分类', color: '#a78bfa', scopeKey: '__GLOBAL__', keywords: '原子' }
  ], { creationSource: 'LOCAL_USER_CREATED', newlyCreatedLocalFolderId: 'cf_atom_1' });
  await trackRepo.saveTrackMeta({
    id: 'trk_atom_base',
    charKey: '__GLOBAL__',
    title: '原子基线曲',
    mood: 'cf_atom_1',
    originType: 'url',
    sourceType: 'url',
    url: 'https://files.catbox.moe/atom_base.mp3'
  });

  // 打开故障注入：测试带内联 putBlob 的 saveTrackMeta 失败时，tracks 与 blobs 都不得残留孤儿数据！
  failSyncMetaPut = true;
  await assert.rejects(
    trackRepo.saveTrackMeta(
      {
        id: 'trk_should_rollback',
        charKey: '__GLOBAL__',
        title: '应当回滚曲',
        originType: 'local',
        sourceType: 'local_file'
      },
      {
        creationSource: 'LOCAL_USER_CREATED',
        putBlob: { key: 'trk_should_rollback', blob: new Blob(['abc']), mime: 'audio/mpeg' }
      }
    )
  );
  assert.equal(await trackRepo.getTrackById('trk_should_rollback'), null, 'pendingMutations 写入失败时 tracks 表必须同步回滚');
  assert.equal(await trackRepo.getFallbackBlob('trk_should_rollback'), null, 'pendingMutations 写入失败时 blobs 表必须同步回滚');

  // 测试删除分类并重映射曲目中途失败时，分类与曲目 mood 均保持原状零分裂
  await assert.rejects(
    folderRepo.deleteFolderAndRemapTracksAtomic({
      targetScope: '__GLOBAL__',
      folderId: 'cf_atom_1',
      isBuiltin: false
    })
  );
  failSyncMetaPut = false;
  const baseAfterFailedFolderDel = await trackRepo.getTrackById('trk_atom_base');
  const customsAfterFailedDel = await folderRepo.getCustomFoldersRaw();
  assert.equal(baseAfterFailedFolderDel.mood, 'cf_atom_1', '分类删除事务回滚后曲目 mood 不得提前半途变更');
  assert.equal(customsAfterFailedDel.some((c) => c.id === 'cf_atom_1'), true, '分类删除事务回滚后原分类必须保留');
});

// ============================================================================
// T07-19: 启动迁移单事务提交、后台 Blob 转盘单事务更新及 PENDING_PURGE_CHAR_KEYS 崩溃续清
// ============================================================================
test('T07-19: 迁移与删卡崩溃恢复：启动迁移标记与设置在单事务提交，已删角色卡残留任务重启后自动续清且不误伤重导角色', async () => {
  const server = createSharedTavernServer();
  const mem = makeMemoryIdbBackend({
    settings: [
      {
        key: SETTING_KEYS.PLAYER_SETTINGS,
        value: { iconId: 'candy', theme: 'sakura', colorPalette: 'netease', volume: 0.55 }
      },
      {
        key: SETTING_KEYS.LEGACY_BUILTIN_OVERRIDES,
        value: { mystery: { label: '旧悬疑覆写', color: '#818cf8', keywords: '迷雾' } }
      }
    ],
    tracks: [
      {
        id: 'trk_mig_blob',
        layer: 'bgm',
        charKey: '__GLOBAL__',
        title: '旧版待转盘曲',
        originType: 'local',
        sourceType: 'local_file',
        localFileName: 'legacy.mp3',
        serverPath: ''
      },
      {
        id: 'trk_dead_char_1',
        layer: 'bgm',
        charKey: 'char::deleted_hero.png',
        title: '已删角色遗留曲',
        originType: 'url',
        sourceType: 'url',
        url: 'https://files.catbox.moe/dead_hero.mp3'
      },
      {
        id: 'trk_revived_char_1',
        layer: 'bgm',
        charKey: 'char::reimported_hero.png',
        title: '重导存活角色曲',
        originType: 'url',
        sourceType: 'url',
        url: 'https://files.catbox.moe/revived_hero.mp3'
      }
    ],
    blobs: [
      {
        id: 'trk_mig_blob',
        blob: new Blob([makeValidMp3Bytes(256)], { type: 'audio/mpeg' }),
        mime: 'audio/mpeg'
      }
    ]
  });

  const idb = createIdbAdapter({ customBackend: mem, silentMemFallback: true });
  const store = createAppStore();
  const fetchFn = server.makeFetch();
  const diskStore = createTavernDiskStore({
    idb,
    getSTContext: () => ({}),
    getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf_v806_test' }),
    fetchFn
  });
  const settingsRepo = createSettingsRepository({ idb, getExtensionConfig: () => null, saveExtensionConfig: () => {} });
  const trackRepo = createTrackRepository({ idb, diskStore });
  const folderRepo = createFolderRepository({ idb, trackRepo });
  const urlCacheManager = createUrlCacheManager({ store, idb, trackRepo, notify: () => {} });

  const mig = createMigrationManager({ idb, settingsRepo, folderRepo, trackRepo, diskStore });
  const loadedInit = await settingsRepo.loadPlayerSettings();
  const bootSettings = await mig.runBootFastMigrations(loadedInit.settings, loadedInit.rawSaved);
  assert.equal(bootSettings.iconId, 'apple', 'v7.6.0 旧 candy 图标必须迁移为 apple');
  assert.equal(bootSettings.theme, 'auto', '非标准旧版主题名应安全归一化为 auto');
  assert.equal(bootSettings.colorPalette, 'crimson', '旧版 netease 配色应无损归一化为 crimson');
  assert.equal(await idb.getSettingRaw(SETTING_KEYS.MIGRATED_DEFAULT_ICON_APPLE, false), true);
  assert.equal((await idb.getSettingRaw(SETTING_KEYS.DATA_SCHEMA_META, {})).extVersion, VERSION);

  const bgRes = await mig.runBackgroundStorageMigrations();
  assert.equal(bgRes.migratedLocalBlobs, 1);
  assert.equal(await idb.getSettingRaw(SETTING_KEYS.LEGACY_BUILTIN_OVERRIDES, null), null, '旧版全局覆写键迁移后应在同一事务删除');
  const ovScoped = await folderRepo.getScopedBuiltinOverridesAll();
  assert.equal(ovScoped.__GLOBAL__?.serene?.label, '旧悬疑覆写', 'mystery 应按 LEGACY_BUILTIN_REMAP 自动重映射至 serene 并写入 __GLOBAL__');
  const migratedTrack = await trackRepo.getTrackById('trk_mig_blob');
  assert.ok(migratedTrack.serverPath.startsWith('/user/files/stbgm_loc_'));
  assert.equal(await trackRepo.getFallbackBlob('trk_mig_blob'), null, '转盘落盘后旧兜底 Blob 应在同一事务清理');

  // 模拟上次删卡执行到一半浏览器崩溃：PENDING_PURGE_CHAR_KEYS 残留两个角色，其中 reimported_hero 已被用户重新导回存活列表
  await folderRepo.addPendingPurgeCharKeys(['char::deleted_hero.png', 'char::reimported_hero.png']);
  await folderRepo.saveCustomFoldersRaw([
    { id: 'char::deleted_hero.png::cf_dead', label: '死角色分类', scopeKey: 'char::deleted_hero.png', color: '#fff' },
    { id: 'char::reimported_hero.png::cf_alive', label: '重导角色分类', scopeKey: 'char::reimported_hero.png', color: '#fff' }
  ]);

  const libService = createLibraryService({
    store,
    trackRepo,
    folderRepo,
    diskStore,
    urlCacheManager,
    audioFetcher: null,
    collectAliveCharKeySet: () => new Set(['char::reimported_hero.png']),
    notify: () => {}
  });

  const purgedCnt = await libService.resumePendingDeletedCharacterPurges();
  assert.equal(purgedCnt, 1, '崩溃恢复只应清理真正仍处于已删除状态的角色曲目');
  assert.equal(await trackRepo.getTrackById('trk_dead_char_1'), null);
  assert.ok(await trackRepo.getTrackById('trk_revived_char_1'), '重导回来的存活角色曲目绝不可被误清');
  const remCustoms = await folderRepo.getCustomFoldersRaw();
  assert.equal(remCustoms.some((c) => c.scopeKey === 'char::deleted_hero.png'), false);
  assert.equal(remCustoms.some((c) => c.scopeKey === 'char::reimported_hero.png'), true);
  assert.deepEqual(await folderRepo.getPendingPurgeCharKeys(), [], '恢复完成后待清理队列必须原子归零');
});

// ============================================================================
// T07-20: 离线删除已知/未知历史服务端曲目（含 knownOnServerTrackIds 为空场景）严禁被误压缩丢失墓碑
// ============================================================================
test('T07-20: 墓碑压缩安全红线：离线或旧快照下删除服务端/旧版曲目（uploadedToken 为空且无服务端集合命中）严禁被误判为瞬态曲目清理', async () => {
  const server = createSharedTavernServer();
  const clientOrigin = createClientNode(server);
  const clientOffline = createClientNode(server);

  try {
    // 1) 服务端原本存在曲目 trk_srv_existing
    await clientOrigin.trackRepo.saveTrackMeta({
      id: 'trk_srv_existing',
      charKey: '__GLOBAL__',
      title: '服务端既有老歌',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/srv_existing.mp3'
    });
    await clientOrigin.syncService.flushPushNow();

    // 2) 模拟 clientOffline 是从 v8.0.5 升级上来的客户端（本地存在 trk_srv_existing 但无 _provenance，且尚未拉取服务端集合）
    await clientOffline.idb.putTrackRaw({
      id: 'trk_srv_existing',
      layer: 'bgm',
      charKey: '__GLOBAL__',
      title: '服务端既有老歌',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/srv_existing.mp3',
      addedAt: 1000,
      updatedAt: 1000
      // 注意：故意无 _provenance，且 syncMeta.everObservedServerTrackIds 为空！
    });

    // 用户在离线状态下删除该曲目（此时 uploadedToken === ''）并立即触发无损压缩
    await clientOffline.trackRepo.deleteTrackWithRefCleanup('trk_srv_existing');
    await clientOffline.syncService.compactPendingMutationsNow();

    const syncMetaBeforeOnline = await clientOffline.idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, {});
    const tombsBeforeOnline = await clientOffline.idb.getSettingRaw(SETTING_KEYS.DELETED_TRACK_TOMBSTONES, {});
    assert.ok(
      syncMetaBeforeOnline.pendingMutations?.tracks?.trk_srv_existing?.lifecycle?.op === 'delete',
      '缺少纯本地未同步正面血统证明的删除日志绝不能被压缩器误删'
    );
    assert.ok(tombsBeforeOnline.tracks?.trk_srv_existing > 0, '删除墓碑必须完好保留');

    // 3) 恢复联网同步：服务端原有的 trk_srv_existing 必须被墓碑干净删除，绝不允许诈尸重现！
    await clientOffline.syncService.flushPushNow();
    const srvCat = server.readServerCatalog();
    assert.equal(
      srvCat.tracks.some((t) => t.id === 'trk_srv_existing'),
      false,
      '联网后服务端原有曲目必须被离线删除墓碑成功移除，不得死灰复燃'
    );
  } finally {
    clientOrigin.syncService.destroy();
    clientOffline.syncService.destroy();
  }
});

// ============================================================================
// T07-21: Pre-Flight 先行同步染色在网络超时/半成功崩溃下的防诈尸保护
// ============================================================================
test('T07-21: Pre-Flight 先行标记事务校验：同步请求发出前将 everEnteredSync 标记为 true，上传超时后离线删除仍保留墓碑', async () => {
  const server = createSharedTavernServer();
  const client = createClientNode(server);

  try {
    await client.libService.addExternalUrlTracks('https://files.catbox.moe/preflight_net.mp3', '超时边界曲', 'default');
    const [trk] = await client.trackRepo.getAllTracks();
    assert.equal(trk._provenance?.originKind, 'LOCAL_USER_CREATED');
    assert.equal(trk._provenance?.everEnteredSync, false);

    // 模拟最凶险场景：服务端实际上已经收到了文件并落盘，但响应在网络半途断开报错 502（客户端认为上传失败，uploadedToken 仍为空！）
    server.setUploadInterceptor(async (body, filesMap) => {
      if (body.name === 'stbgm_server_library_v1.json') {
        filesMap.set(body.name, Buffer.from(body.data, 'base64'));
        throw new Error('Network socket hang up after server accepted write');
      }
      return null;
    });

    const pushOk = await client.syncService.flushPushNow();
    assert.equal(pushOk, false, '网络异常时客户端本次推送返回 false');
    assert.ok(
      server.readServerCatalog().tracks.some((t) => t.id === trk.id),
      '服务端磁盘实际上已落盘该曲目'
    );

    const trkAfterFailedPush = await client.trackRepo.getTrackById(trk.id);
    assert.equal(
      trkAfterFailedPush._provenance?.everEnteredSync,
      true,
      'Pre-Flight 先行染色事务必须在发起网络请求前已将 everEnteredSync 不可逆标记为 true'
    );

    // 用户随即离线删除该曲目并执行压缩：因为 everEnteredSync 已为 true，墓碑绝不可被当作瞬态曲目回收！
    await client.trackRepo.deleteTrackWithRefCleanup(trk.id);
    await client.syncService.compactPendingMutationsNow();

    const tombs = await client.idb.getSettingRaw(SETTING_KEYS.DELETED_TRACK_TOMBSTONES, {});
    assert.ok(tombs.tracks?.[trk.id] > 0, 'Pre-Flight 染色后的曲目离线删除墓碑必须保留');

    // 网络恢复后再次同步：服务端上那条半成功残留的曲目必须被墓碑彻底清除，绝不诈尸！
    server.setUploadInterceptor(null);
    await client.syncService.flushPushNow();
    assert.equal(server.readServerCatalog().tracks.some((t) => t.id === trk.id), false);
  } finally {
    client.syncService.destroy();
  }
});

// ============================================================================
// T07-22: 纯本地从未同步瞬态曲目 新建 -> 编辑 -> 播放 -> 删除 7 条件无损回收
// ============================================================================
test('T07-22: 7 条件纯本地瞬态曲目无损回收：本机新建且从未进入同步/打包/导出的曲目在删除后彻底回收 pending 与墓碑防膨胀', async () => {
  const server = createSharedTavernServer();
  const client = createClientNode(server);

  try {
    // 禁用自动定时推送影响，纯本地闭环操作：新建 -> 编辑 -> 播放计数 -> 删除
    await client.libService.addExternalUrlTracks('https://files.catbox.moe/transient_only.mp3', '纯本地瞬态曲', 'default');
    const [trk] = await client.trackRepo.getAllTracks();
    assert.equal(trk._provenance.originKind, 'LOCAL_USER_CREATED');
    assert.equal(trk._provenance.everEnteredSync, false);

    await client.libService.saveTrackEdit(trk.id, { title: '纯本地瞬态曲·改', gainPct: 110 });
    await client.trackRepo.incrementTrackPlayCountAtomic({ trackId: trk.id, playedAt: Date.now() });
    await client.trackRepo.deleteTrackWithRefCleanup(trk.id);

    await client.syncService.compactPendingMutationsNow();

    const syncMeta = await client.idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, {});
    const tombs = await client.idb.getSettingRaw(SETTING_KEYS.DELETED_TRACK_TOMBSTONES, {});
    assert.equal(
      syncMeta.pendingMutations?.tracks?.[trk.id],
      undefined,
      '满足全部 7 项严苛正面证明的纯本地瞬态曲目删除后应彻底回收 pendingMutations 条目'
    );
    assert.equal(
      tombs.tracks?.[trk.id],
      undefined,
      '满足全部 7 项条件的纯本地瞬态曲目删除后应同步回收本地墓碑防无限增长'
    );
  } finally {
    client.syncService.destroy();
  }
});

// ============================================================================
// T07-23: 自定义分类 8 条件瞬态删除回收闭环及 4 类禁止回收反例守卫
// ============================================================================
test('T07-23: 自定义分类 8 条件墓碑回收闭环：纯本地未同步分类删除可干净回收；导入分类、固定收藏夹、旧版分类、已染色分类严禁误回收', async () => {
  const server = createSharedTavernServer();
  const client = createClientNode(server);

  try {
    // 正例：本机直接新建且从未进入任何同步/导出的自定义分类 -> 删除后 3 处记录全部回收
    client.store.setState({ folderDraftLabel: '纯本地瞬态分类', folderDraftColor: '#34d399', folderDraftKeywords: '瞬态' });
    const pureFid = await client.libService.saveCustomOrEditedFolder(false);
    assert.ok(pureFid);
    await client.libService.deleteCustomFolder(pureFid);
    await client.syncService.compactPendingMutationsNow();

    let syncMeta = await client.idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, {});
    let tombs = await client.idb.getSettingRaw(SETTING_KEYS.DELETED_TRACK_TOMBSTONES, {});
    assert.equal(syncMeta.pendingMutations?.folders?.custom?.[pureFid], undefined, '纯本地瞬态分类 pending 应被回收');
    assert.equal(syncMeta.folderItemStamps?.custom?.[pureFid], undefined, '纯本地瞬态分类 stamp 应被回收');
    assert.equal(tombs.folders?.[pureFid], undefined, '纯本地瞬态分类墓碑应被回收');

    // 反例 1: 音乐包/卡包导入分类 (PACK_OR_CARD_IMPORT)
    await client.folderRepo.saveCustomFoldersRaw(
      [{ id: 'cf_from_pack', label: '包导入分类', color: '#f472b6', scopeKey: '__GLOBAL__', keywords: '' }],
      { creationSource: 'PACK_OR_CARD_IMPORT' }
    );
    // 反例 2: 全局角色音乐收藏固定分类 ID (GLOBAL_CHAR_FAV_FOLDER_ID)
    await client.folderRepo.saveCustomFoldersRaw(
      [
        ...(await client.folderRepo.getCustomFoldersRaw()),
        { id: GLOBAL_CHAR_FAV_FOLDER_ID, label: '角色音乐收藏', color: '#f472b6', scopeKey: '__GLOBAL__', keywords: '' }
      ],
      { creationSource: 'LOCAL_USER_CREATED', newlyCreatedLocalFolderId: GLOBAL_CHAR_FAV_FOLDER_ID }
    );
    // 反例 3: v8.0.5 历史无 _provenance 旧分类
    const curRaw = await client.idb.getSettingRaw(SETTING_KEYS.CUSTOM_FOLDERS, []);
    curRaw.push({ id: 'cf_legacy_v805', label: '旧版无血统分类', color: '#60a5fa', scopeKey: '__GLOBAL__', keywords: '' });
    await client.idb.setSettingRaw(SETTING_KEYS.CUSTOM_FOLDERS, curRaw);
    // 反例 4: 本机新建但已经过 Pre-Flight 染色的分类
    client.store.setState({ folderDraftLabel: '已染色本地分类', folderDraftColor: '#fbbf24', folderDraftKeywords: '染色' });
    const taintedFid = await client.libService.saveCustomOrEditedFolder(false);
    await client.trackRepo.markEntitiesEnteredSyncPreFlight([], [taintedFid]);

    // 离线删除全部 4 个反例分类（先在当前角色作用域删 taintedFid，再切全局作用域删其余 3 个全局分类）并执行压缩
    await client.libService.deleteCustomFolder(taintedFid);
    client.store.setState({ viewScopeKey: '__GLOBAL__', inspectCharOverride: null });
    for (const fid of ['cf_from_pack', GLOBAL_CHAR_FAV_FOLDER_ID, 'cf_legacy_v805']) {
      await client.libService.deleteCustomFolder(fid);
    }
    await client.syncService.compactPendingMutationsNow();

    syncMeta = await client.idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, {});
    tombs = await client.idb.getSettingRaw(SETTING_KEYS.DELETED_TRACK_TOMBSTONES, {});
    for (const fid of ['cf_from_pack', GLOBAL_CHAR_FAV_FOLDER_ID, 'cf_legacy_v805', taintedFid]) {
      assert.ok(tombs.folders?.[fid] > 0, `反例分类 ${fid} 的删除墓碑严禁被回收`);
      assert.equal(
        syncMeta.pendingMutations?.folders?.custom?.[fid]?.active,
        false,
        `反例分类 ${fid} 的待同步删除状态严禁被回收`
      );
    }
  } finally {
    client.syncService.destroy();
  }
});

// ============================================================================
// T07-24: ProvenanceMeta 单调不降级不变式
// ============================================================================
test('T07-24: ProvenanceMeta 单调不降级：一旦 everEnteredSync 为 true 或来自导入/服务端，后续编辑、播放、去重或恢复绝不降级回纯本地未同步', async () => {
  const server = createSharedTavernServer();
  const client = createClientNode(server);

  try {
    await client.libService.addExternalUrlTracks('https://files.catbox.moe/mono.mp3', '单调血统曲', 'default');
    const [trk] = await client.trackRepo.getAllTracks();
    await client.trackRepo.markEntitiesEnteredSyncPreFlight([trk.id], []);

    // 后续依次执行：编辑元数据、递增播放计数、强制再次 saveTrackMeta 试图传入 LOCAL_USER_CREATED
    await client.libService.saveTrackEdit(trk.id, { title: '单调血统曲·二改' });
    await client.trackRepo.incrementTrackPlayCountAtomic({ trackId: trk.id, playedAt: Date.now() });
    await client.trackRepo.saveTrackMeta(
      Object.assign({}, await client.trackRepo.getTrackById(trk.id), { title: '单调血统曲·三改' }),
      { creationSource: 'LOCAL_USER_CREATED' }
    );

    const afterEdits = await client.trackRepo.getTrackById(trk.id);
    assert.equal(afterEdits._provenance.everEnteredSync, true, 'everEnteredSync 一旦为 true 绝不允许在任何编辑路径回退为 false');
    assert.notEqual(afterEdits._provenance.remotePresence, 'NEVER_ENTERED_SYNC');

    // 删除后再以同 ID 重建恢复（存在墓碑 hadTombstone = true）：同样强制锁死 everEnteredSync = true
    await client.trackRepo.deleteTrackWithRefCleanup(trk.id);
    await client.trackRepo.saveTrackMeta(
      {
        id: trk.id,
        charKey: 'char::alice.png',
        title: '同ID墓碑后重建曲',
        originType: 'url',
        sourceType: 'url',
        url: 'https://files.catbox.moe/mono.mp3'
      },
      { creationSource: 'LOCAL_USER_CREATED' }
    );
    const recreated = await client.trackRepo.getTrackById(trk.id);
    assert.equal(recreated._provenance.everEnteredSync, true, '曾有墓碑的同 ID 重建实体必须强制继承 everEnteredSync: true');
  } finally {
    client.syncService.destroy();
  }
});

// ============================================================================
// T07-25: 全部 4 大外部序列化出口零 ProvenanceMeta / 内部同步隐私字段泄漏审计 (第 10 轮专项)
// ============================================================================
test('T07-25: 外部序列化字段白名单校验：服务端目录 JSON、libraryMirror、角色卡内嵌包与 .bgmpack.json 不携带内部 _provenance 字段', async () => {
  const FORBIDDEN_EXTERNAL_KEYS = [
    '_provenance',
    'provenance',
    'originKind',
    'remotePresence',
    'createdByClientId',
    'everEnteredSync',
    'pendingMutations',
    'clockState',
    'unconfirmedUploads',
    'everObservedServerTrackIds',
    'everObservedServerFolderIds'
  ];

  function collectLeakedKeys(obj, pathPrefix = '$', hits = []) {
    if (!obj || typeof obj !== 'object') return hits;
    if (Array.isArray(obj)) {
      obj.forEach((item, idx) => collectLeakedKeys(item, `${pathPrefix}[${idx}]`, hits));
      return hits;
    }
    for (const k of Object.keys(obj)) {
      const curPath = `${pathPrefix}.${k}`;
      if (FORBIDDEN_EXTERNAL_KEYS.includes(k)) {
        hits.push(curPath);
      }
      collectLeakedKeys(obj[k], curPath, hits);
    }
    return hits;
  }

  let capturedCardMergeBody = null;
  let capturedPackDownloadBlob = null;
  const server = createSharedTavernServer();
  const baseFetch = server.makeFetch();

  const mockFetch25 = async (url, init = {}) => {
    if (String(url).includes('/api/characters/merge-attributes') && init.body) {
      capturedCardMergeBody = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return baseFetch(url, init);
  };
  const env = installMockBrowserEnv({
    characterId: 0,
    characters: [
      {
        name: '爱丽丝',
        avatar: 'alice.png',
        data: { extensions: {} }
      }
    ],
    chat: []
  });
  env.window.fetch = mockFetch25;
  env.window.SillyTavern.getContext().writeExtensionField = null;
  const origCreateEl25 = env.document.createElement.bind(env.document);
  env.document.createElement = (tag) => {
    const node = origCreateEl25(tag);
    if (typeof node.click !== 'function') node.click = () => {};
    return node;
  };

  const origCreateObjectURL = URL.createObjectURL;
  URL.createObjectURL = (blob) => {
    if (blob && blob.type && String(blob.type).includes('application/json')) {
      capturedPackDownloadBlob = blob;
    }
    return origCreateObjectURL(blob);
  };

  const client = createClientNode(server);
  try {
    // 创建带完整 _provenance 的本地自定义分类与曲目，并产生播放计数与分类覆写
    client.store.setState({ folderDraftLabel: '出口审计分类', folderDraftColor: '#a78bfa', folderDraftKeywords: '审计' });
    const fid = await client.libService.saveCustomOrEditedFolder(false);
    await client.libService.addExternalUrlTracks('https://files.catbox.moe/outlet_audit.mp3', '出口审计曲', fid);
    const [trk] = await client.trackRepo.getAllTracks();
    await client.trackRepo.incrementTrackPlayCountAtomic({ trackId: trk.id, playedAt: Date.now() });

    // 确认分类时间戳对象自身在本地 IDB 中也绝未挂载 _provenance
    const rawMetaBefore = await client.idb.getSettingRaw(SETTING_KEYS.SERVER_LIBRARY_SYNC_META, {});
    assert.equal(
      Object.prototype.hasOwnProperty.call(rawMetaBefore.folderItemStamps?.custom?.[fid] || {}, '_provenance'),
      false,
      'folderItemStamps.custom[fid] 禁止挂载 _provenance'
    );

    // 出口 1 & 2: 服务端 stbgm_server_library_v1.json 与 extensionSettings.libraryMirror
    const syncOk = await client.syncService.flushPushNow();
    assert.equal(syncOk, true);
    const serverCatalogObj = server.readServerCatalog();
    const mirrorObj = server.extSettings.apple_miao_musicbox?.libraryMirror;
    assert.ok(serverCatalogObj && mirrorObj);
    assert.deepEqual(collectLeakedKeys(serverCatalogObj), [], 'stbgm_server_library_v1.json 必须零内部来源字段泄漏');
    assert.deepEqual(collectLeakedKeys(mirrorObj), [], 'extensionSettings.libraryMirror 必须零内部来源字段泄漏');

    for (const forbidden of FORBIDDEN_EXTERNAL_KEYS) {
      assert.equal(JSON.stringify(serverCatalogObj).includes(`"${forbidden}"`), false, `服务端 JSON 不得出现键 ${forbidden}`);
      assert.equal(JSON.stringify(mirrorObj).includes(`"${forbidden}"`), false, `libraryMirror 不得出现键 ${forbidden}`);
    }

    // 出口 3: 角色卡 __st_bgm_embedded_pack__
    const cardBundle = createCardBundleService({
      store: client.store,
      trackRepo: client.trackRepo,
      folderRepo: client.folderRepo,
      settingsRepo: client.settingsRepo,
      diskStore: client.diskStore,
      audioFetcher: null,
      notify: () => {},
      getSTContext: () => env.window.SillyTavern.getContext(),
      getCurrentCharacterInfo: () => client.store.getState().currentChar,
      reloadViewTracks: () => client.libService.reloadViewTracks(),
      fetchFn: env.window.fetch
    });
    const bundledOk = await cardBundle.bundleIntoCharacterCard();
    assert.equal(bundledOk, true);
    const embeddedPackInChar =
      env.window.SillyTavern.getContext().characters[0].data.extensions.__st_bgm_embedded_pack__;
    assert.ok(embeddedPackInChar && capturedCardMergeBody);
    assert.deepEqual(collectLeakedKeys(embeddedPackInChar), [], '角色卡内嵌包对象必须零内部来源字段泄漏');
    assert.deepEqual(collectLeakedKeys(capturedCardMergeBody), [], '发往酒馆角色卡接口的请求载荷必须零泄漏');

    // 出口 4: 独立 .bgmpack.json 全量备份包
    const packService = createMusicPackService({
      store: client.store,
      trackRepo: client.trackRepo,
      folderRepo: client.folderRepo,
      settingsRepo: client.settingsRepo,
      diskStore: client.diskStore,
      cardBundleService: cardBundle,
      notify: () => {},
      reloadViewTracks: () => client.libService.reloadViewTracks(),
      getEffectiveBgmPool: () => client.libService.getEffectiveBgmPool(),
      onSyncAiDirectorPrompt: () => {}
    });
    const exportedRes = await packService.exportMusicPack('all', true);
    assert.equal(Boolean(exportedRes && exportedRes.ok), true);
    assert.ok(capturedPackDownloadBlob);
    const packText = await capturedPackDownloadBlob.text();
    const exportedPackObj = JSON.parse(packText);
    assert.deepEqual(collectLeakedKeys(exportedPackObj), [], '独立 .bgmpack.json 导出包必须零内部来源字段泄漏');
    for (const forbidden of FORBIDDEN_EXTERNAL_KEYS) {
      assert.equal(packText.includes(`"${forbidden}"`), false, `.bgmpack.json 文本不得包含 "${forbidden}"`);
    }

    // 同时断言本地 IndexedDB 中的 _provenance 毫发无损且已被 Pre-Flight 提升为 everEnteredSync: true
    const localTrkAfter = await client.trackRepo.getTrackById(trk.id);
    const localCustomsAfter = await client.folderRepo.getCustomFoldersRaw();
    const localCfAfter = localCustomsAfter.find((c) => c.id === fid);
    assert.equal(localTrkAfter._provenance?.originKind, 'LOCAL_USER_CREATED');
    assert.equal(localTrkAfter._provenance?.everEnteredSync, true);
    assert.equal(localCfAfter._provenance?.originKind, 'LOCAL_USER_CREATED');
    assert.equal(localCfAfter._provenance?.everEnteredSync, true);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    client.syncService.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-26: 后台标签页反熵节流与 destroy() 零定时器/零监听器泄漏审计
// ============================================================================
test('T07-26: 前后台反熵生命周期与卸载清理：document.hidden 时后台静默不轮询，唤醒至前台触发对账，destroy() 彻底清零全部定时器与监听', async () => {
  let catalogFetchCount = 0;
  const server = createSharedTavernServer();
  const baseFetch = server.makeFetch();

  const mockFetch26 = async (url, init) => {
    if (String(url).includes('stbgm_server_library_v1.json')) {
      catalogFetchCount++;
    }
    return baseFetch(url, init);
  };
  const env = installMockBrowserEnv();
  env.window.fetch = mockFetch26;

  try {
    const app = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend(), silentMemFallback: true },
      fetchFn: env.window.fetch
    });
    await app.init();
    // 等待跳过 pullFromServerIfNewer 的 4 秒节流窗口或使用系统时间推进
    const realNow = Date.now;
    let fakeOffset = 5000;
    Date.now = () => realNow() + fakeOffset;
    try {
      const beforeVis = catalogFetchCount;
      env.document.hidden = true;
      env.document.dispatchEvent({ type: 'visibilitychange' });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(catalogFetchCount, beforeVis, '页面切入后台隐藏态时不得发起反熵网络请求');

      fakeOffset += 5000;
      env.document.hidden = false;
      env.document.dispatchEvent({ type: 'visibilitychange' });
      await new Promise((r) => setTimeout(r, 35));
      assert.ok(catalogFetchCount > beforeVis, '页面重新回到前台可见态时应自动执行一次反熵对账');

      // destroy() 后派发 visibilitychange 不得再触发任何请求
      app.destroy();
      fakeOffset += 10000;
      const afterDestroyCnt = catalogFetchCount;
      env.document.dispatchEvent({ type: 'visibilitychange' });
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(catalogFetchCount, afterDestroyCnt, 'destroy() 后必须彻底解除生命周期监听与后台定时器');
    } finally {
      Date.now = realNow;
    }
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// T07-27: v8.0.6 <-> v8.0.5 真实双向跨版本互通验证（正向 v8.0.5 -> v8.0.6 + 反向 v8.0.6 -> v8.0.5）
// ============================================================================
test('T07-27: v8.0.6 <-> v8.0.5 双向兼容验证：v8.0.5 产出数据升入 v8.0.6 无损且三路保护不回退，v8.0.6 产出目录/卡包/音乐包在旧版 v8.0.5 客户端完整可读写', async () => {
  const server = createSharedTavernServer();

  // -------------------------------------------------------------------------
  // 方向 A (v8.0.5 -> v8.0.6): 旧版 v8.0.5 客户端生成无 fieldStamps / 无 playByClient / 无 folderItemStamps 的快照与备份包，
  // 验证 v8.0.6 完整读取、吸收标量 playCount 净增量，且当 v8.0.5 仅改了 mood 时绝不把 v8.0.6 未确认的 title 回退掉！
  // -------------------------------------------------------------------------
  const v805LegacyCatalog = {
    schema: 'ST_APPLE_MIAO_SERVER_LIB_V1',
    extVersion: '8.0.5',
    rev: 1,
    updatedAt: 1700000005000,
    foldersUpdatedAt: 1700000005000,
    tracks: [
      {
        id: 'trk_bi_1',
        layer: 'bgm',
        originType: 'url',
        originalUrl: 'https://files.catbox.moe/bi_song.mp3',
        sourceType: 'url',
        url: 'https://files.catbox.moe/bi_song.mp3',
        charKey: 'char::alice.png',
        charName: '爱丽丝',
        title: 'v805旧标题',
        mood: 'daily',
        keywords: '茶会',
        sceneRule: '',
        gainPct: 100,
        startSec: 0,
        isDefault: true,
        mime: 'audio/mpeg',
        size: 0,
        order: 0,
        addedAt: 1700000001000,
        updatedAt: 1700000005000,
        playCount: 7,
        lastPlayedAt: 1700000004000
      }
    ],
    deletedTracks: {},
    deletedFolders: {},
    folders: {
      customFolders: [
        { id: 'char::alice.png::cf_v805', label: 'v805古早分类', color: '#f472b6', scopeKey: 'char::alice.png', keywords: '古早' }
      ],
      scopedBuiltinOverrides: {},
      deletedBuiltins: {},
      charBoundFolders: { 'char::alice.png': ['default', 'char::alice.png::cf_v805'] }
    }
  };
  server.files.set('stbgm_server_library_v1.json', Buffer.from(JSON.stringify(v805LegacyCatalog), 'utf8'));

  const node806 = createClientNode(server);
  try {
    // 1. v8.0.6 拉取 v8.0.5 服务端快照
    await node806.syncService.pullFromServerIfNewer(true);
    let trk = await node806.trackRepo.getTrackById('trk_bi_1');
    assert.ok(trk);
    assert.equal(trk.title, 'v805旧标题');
    assert.equal(trk.playCount, 7);
    assert.equal(trk.playBaseCount, 7, 'v8.0.5 历史标量 playCount 必须无损吸收至 playBaseCount');

    // 2. v8.0.6 本地修改 title = 'v806新标题' 并播放 2 次 (playCount = 9)，在推送前，
    //    模拟另一台旧版 v8.0.5 客户端覆盖了服务端快照：修改了 mood = 'sweet' 且在旧端又播放了 3 次 (playCount = 10, updatedAt 更大，但 title 仍是 'v805旧标题')
    await node806.libService.saveTrackEdit('trk_bi_1', { title: 'v806新标题' });
    await node806.trackRepo.incrementTrackPlayCountAtomic({ trackId: 'trk_bi_1', playedAt: 1700000006000 });
    await node806.trackRepo.incrementTrackPlayCountAtomic({ trackId: 'trk_bi_1', playedAt: 1700000007000 });

    const v805ConcurrentSnap = JSON.parse(JSON.stringify(v805LegacyCatalog));
    v805ConcurrentSnap.updatedAt = Date.now() + 50000;
    v805ConcurrentSnap.tracks[0].updatedAt = Date.now() + 50000;
    v805ConcurrentSnap.tracks[0].mood = 'sweet'; // v8.0.5 真实修改了 mood
    v805ConcurrentSnap.tracks[0].title = 'v805旧标题'; // v8.0.5 未改 title（与 prevValue 相同）
    v805ConcurrentSnap.tracks[0].playCount = 10; // v8.0.5 在基线 7 上新增了 3 次标量播放
    server.files.set('stbgm_server_library_v1.json', Buffer.from(JSON.stringify(v805ConcurrentSnap), 'utf8'));

    // v8.0.6 与旧版 v8.0.5 快照执行三路合并推送
    await node806.syncService.flushPushNow();
    trk = await node806.trackRepo.getTrackById('trk_bi_1');
    assert.equal(trk.title, 'v806新标题', 'prevValue 三路保护：v8.0.5 未改动的旧 title 绝不能回退覆盖 v8.0.6 本地新改的 title');
    assert.equal(trk.mood, 'sweet', 'v8.0.5 端真实修改的 mood 必须被合入');
    assert.ok(trk.playCount >= 12, `v8.0.5 标量净增量 (+3) 与 v8.0.6 G-Counter (+2) 合并后应无损保留 (>=12, 实际 ${trk.playCount})`);

    // -------------------------------------------------------------------------
    // 方向 B (v8.0.6 -> v8.0.5): 验证 v8.0.6 生成的服务端目录 JSON、角色卡内嵌包、独立 .bgmpack.json 被旧版 v8.0.5 读取与合并！
    // -------------------------------------------------------------------------
    const v806WrittenCatalog = server.readServerCatalog();
    assert.equal(v806WrittenCatalog.schema, 'ST_APPLE_MIAO_SERVER_LIB_V1', '顶层 schema 签名必须保持与 v8.0.5 完全一致');
    assert.ok(Array.isArray(v806WrittenCatalog.tracks));
    assert.equal(v806WrittenCatalog.tracks[0].title, 'v806新标题');
    assert.equal(v806WrittenCatalog.tracks[0].playCount, trk.playCount, '必须同步写出顶层标量 playCount 供 v8.0.5 直接读取');
    assert.ok(Array.isArray(v806WrittenCatalog.folders.customFolders));

    // (B1) 基准契约校验：按 v8.0.5 parse/merge 规则模拟旧客户端消费 v8.0.6 快照
    const simulateV805Pull = (catalogJson) => {
      assert.equal(catalogJson.schema, 'ST_APPLE_MIAO_SERVER_LIB_V1');
      const pulledTracks = catalogJson.tracks.filter((t) => t && t.id && (!t.layer || t.layer === 'bgm'));
      const pulledCustoms = (catalogJson.folders?.customFolders || []).filter((c) => c && c.id && c.label);
      return { pulledTracks, pulledCustoms };
    };
    const sim805 = simulateV805Pull(v806WrittenCatalog);
    assert.equal(sim805.pulledTracks.length, 1);
    assert.equal(sim805.pulledTracks[0].title, 'v806新标题');
    assert.equal(sim805.pulledCustoms.length, 1);

    // (B2) 若当前环境存在只读保留的原版 v8.0.5 源码目录，动态 import 真实未改动的 v8.0.5 模块执行真机级跨版读写联调！
    const readonlyV805Root = '/tmp/audit_v805_readonly/st-apple-miao-musicbox';
    if (fs.existsSync(path.join(readonlyV805Root, 'src/storage/server-library-sync.js'))) {
      const importV805 = (rel) => import(pathToFileURL(path.join(readonlyV805Root, rel)).href);
      const [idbMod805, storeMod805, diskMod805, settingsMod805, folderMod805, trackMod805, syncMod805, cardMod805, packMod805] =
        await Promise.all([
          importV805('src/storage/idb-adapter.js'),
          importV805('src/core/store.js'),
          importV805('src/storage/tavern-disk-store.js'),
          importV805('src/storage/settings-repository.js'),
          importV805('src/storage/folder-repository.js'),
          importV805('src/storage/track-repository.js'),
          importV805('src/storage/server-library-sync.js'),
          importV805('src/domain/card-bundle-service.js'),
          importV805('src/domain/music-pack-service.js')
        ]);

      const idb805 = idbMod805.createIdbAdapter({
        customBackend: idbMod805.makeMemoryIdbBackend(),
        silentMemFallback: true
      });
      const store805 = storeMod805.createAppStore({ key: 'char::alice.png', name: '爱丽丝', isCharacter: true });
      const fetch805 = server.makeFetch();
      const disk805 = diskMod805.createTavernDiskStore({
        idb: idb805,
        getSTContext: () => ({}),
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf_v806_test' }),
        fetchFn: fetch805
      });
      const settings805 = settingsMod805.createSettingsRepository({
        idb: idb805,
        getExtensionSettings: () => server.extSettings,
        saveSettingsDebounced: () => {}
      });
      const track805 = trackMod805.createTrackRepository({ idb: idb805, diskStore: disk805 });
      const folder805 = folderMod805.createFolderRepository({ idb: idb805, trackRepo: track805 });

      const sync805 = syncMod805.createServerLibrarySync({
        idb: idb805,
        diskStore: disk805,
        trackRepo: track805,
        folderRepo: folder805,
        getExtensionSettings: () => server.extSettings,
        saveSettingsDebounced: () => {}
      });

      // 真实原版 v8.0.5 客户端拉取 v8.0.6 写入的服务端快照！
      const pulledByReal805 = await sync805.pullFromServerIfNewer(true);
      assert.equal(pulledByReal805, true, '真实原版 v8.0.5 同步模块必须能直接拉取并解析 v8.0.6 写入的服务端快照');
      const tracksInReal805 = await track805.getAllTracks();
      assert.equal(tracksInReal805.length, 1);
      assert.equal(tracksInReal805[0].title, 'v806新标题');
      assert.equal(tracksInReal805[0].mood, 'sweet');
      assert.equal(tracksInReal805[0].playCount, trk.playCount);
      const customsInReal805 = await folder805.getCustomFoldersRaw();
      assert.equal(customsInReal805.some((c) => c.id === 'char::alice.png::cf_v805'), true);

      // 进一步验证 v8.0.6 导出的独立 .bgmpack.json 在真实原版 v8.0.5 createMusicPackService 中完整可导入！
      const env = installMockBrowserEnv();
      env.window.fetch = fetch805;
      const origCreateEl27 = env.document.createElement.bind(env.document);
      env.document.createElement = (tag) => {
        const n = origCreateEl27(tag);
        if (typeof n.click !== 'function') n.click = () => {};
        return n;
      };
      let exportedBlob806 = null;
      const origCreateObjUrl = URL.createObjectURL;
      URL.createObjectURL = (b) => {
        exportedBlob806 = b;
        return origCreateObjUrl(b);
      };
      try {
        const cb806 = createCardBundleService({
          store: node806.store,
          trackRepo: node806.trackRepo,
          folderRepo: node806.folderRepo,
          settingsRepo: node806.settingsRepo,
          diskStore: node806.diskStore,
          audioFetcher: null,
          notify: () => {},
          getSTContext: () => null,
          getCurrentCharacterInfo: () => node806.store.getState().currentChar,
          reloadViewTracks: async () => {},
          fetchFn: fetch805
        });
        const mp806 = createMusicPackService({
          store: node806.store,
          trackRepo: node806.trackRepo,
          folderRepo: node806.folderRepo,
          settingsRepo: node806.settingsRepo,
          diskStore: node806.diskStore,
          cardBundleService: cb806,
          notify: () => {},
          reloadViewTracks: async () => {},
          getEffectiveBgmPool: async () => [],
          onSyncAiDirectorPrompt: () => {}
        });
        await mp806.exportMusicPack('all', false);
        assert.ok(exportedBlob806);

        // 在全新空白的真实 v8.0.5 实例中导入 v8.0.6 导出的 .bgmpack.json
        const idb805Pack = idbMod805.createIdbAdapter({
          customBackend: idbMod805.makeMemoryIdbBackend(),
          silentMemFallback: true
        });
        const track805Pack = trackMod805.createTrackRepository({ idb: idb805Pack, diskStore: disk805 });
        const folder805Pack = folderMod805.createFolderRepository({ idb: idb805Pack, trackRepo: track805Pack });
        const cb805 = cardMod805.createCardBundleService({
          store: store805,
          trackRepo: track805Pack,
          folderRepo: folder805Pack,
          settingsRepo: settings805,
          diskStore: disk805,
          audioFetcher: null,
          notify: () => {},
          getSTContext: () => null,
          getCurrentCharacterInfo: () => store805.getState().currentChar,
          reloadViewTracks: async () => {},
          fetchFn: fetch805
        });
        const mp805 = packMod805.createMusicPackService({
          store: store805,
          trackRepo: track805Pack,
          folderRepo: folder805Pack,
          settingsRepo: settings805,
          diskStore: disk805,
          cardBundleService: cb805,
          notify: () => {},
          reloadViewTracks: async () => {},
          getEffectiveBgmPool: async () => [],
          onSyncAiDirectorPrompt: () => {}
        });
        exportedBlob806.name = 'from_v806.bgmpack.json';
        const importedIntoReal805 = await mp805.importMusicPackFile(exportedBlob806, 'keep');
        assert.equal(importedIntoReal805, 1, '真实原版 v8.0.5 必须能 100% 正常导入 v8.0.6 导出的 .bgmpack.json');
        const importedTrks805 = await track805Pack.getAllTracks();
        assert.equal(importedTrks805[0].title, 'v806新标题');
      } finally {
        URL.createObjectURL = origCreateObjUrl;
        sync805.destroy();
        env.cleanup();
      }
    }
  } finally {
    node806.syncService.destroy();
  }
});


// ============================================================================
// T07-28 ~ T07-32：v8.0.6 终验增量专项回归测试
// ============================================================================

test('T07-28: extensionSettings 零令牌防 API 管理器误报与存量残留自动清洗（主目录 JSON 保留完整因果链）', async () => {
  const server = createSharedTavernServer();
  let saveDebouncedCalls = 0;

  // 模拟升级前/旧构建残留在酒馆 extensionSettings 中的 writeToken / recentWriteTokens / 随机 cid 字段
  server.extSettings.apple_miao_musicbox = {
    enabled: true,
    writeToken: 'wt_cid_legacy_root_k33',
    recentWriteTokens: ['wt_cid_legacy_root_sgt'],
    librarySyncMeta: {
      rev: 3,
      updatedAt: 1700000000000,
      writeToken: 'wt_cid_legacy_meta_k33'
    },
    libraryMirror: {
      rev: 3,
      updatedAt: 1700000000000,
      writeToken: 'wt_cid_legacy_mirror_k33',
      recentWriteTokens: ['wt_cid_legacy_mirror_k33', 'wt_cid_legacy_mirror_sgt'],
      folderItemStamps: { custom: { '__GLOBAL__::cf_1': { ts: 1, clientId: 'cid_old_1', opSeq: 1, active: true } } },
      tracks: [
        {
          id: 'trk_dirty_1',
          title: '旧镜像曲',
          originType: 'url',
          sourceType: 'url',
          url: 'https://files.catbox.moe/dirty1.mp3',
          fieldStamps: { title: { ts: 1, cid: 'cid_old_1', opSeq: 1 } },
          playBaseCount: 0,
          playByClient: { cid_old_1: 2 },
          playCount: 2
        }
      ]
    }
  };
  server.extSettings.apple_candy_musicbox = {
    writeToken: 'wt_cid_candy_old_abc',
    libraryMirror: {
      writeToken: 'wt_cid_candy_mirror_def',
      recentWriteTokens: ['wt_cid_candy_mirror_def']
    }
  };

  const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend(), silentMemFallback: true });
  const fetchFn = server.makeFetch();
  const diskStore = createTavernDiskStore({ idb, fetchFn });
  const trackRepo = createTrackRepository({ idb, diskStore });
  const folderRepo = createFolderRepository({ idb, trackRepo });
  const syncService = createServerLibrarySync({
    idb,
    diskStore,
    trackRepo,
    folderRepo,
    getExtensionSettings: () => server.extSettings,
    saveSettingsDebounced: () => { saveDebouncedCalls++; }
  });

  try {
    // 1) 初始化即自动清洗新旧两个 extensionSettings 命名空间内的残留令牌并触发持久化保存
    assert.equal(saveDebouncedCalls >= 1, true, '检测到残留 writeToken 时必须立即触发 saveSettingsDebounced 落盘清除');
    assert.equal('writeToken' in server.extSettings.apple_miao_musicbox, false);
    assert.equal('recentWriteTokens' in server.extSettings.apple_miao_musicbox, false);
    assert.equal('writeToken' in server.extSettings.apple_miao_musicbox.librarySyncMeta, false);
    assert.equal('writeToken' in server.extSettings.apple_miao_musicbox.libraryMirror, false);
    assert.equal('recentWriteTokens' in server.extSettings.apple_miao_musicbox.libraryMirror, false);
    assert.equal('folderItemStamps' in server.extSettings.apple_miao_musicbox.libraryMirror, false);
    assert.equal('writeToken' in server.extSettings.apple_candy_musicbox, false);
    assert.equal('writeToken' in server.extSettings.apple_candy_musicbox.libraryMirror, false);

    // 2) 新增曲目与分类并推送服务端后：extensionSettings 依然 0 令牌/0 随机客户端向量，而服务端主目录 JSON 保留 100% 完整因果元数据
    await folderRepo.mutateFolderStateAtomic((draft) => {
      draft.customFolders.push({
        id: '__GLOBAL__::cf_clean_ext',
        label: '纯净配置分类',
        color: '#60a5fa',
        keywords: '纯净',
        scopeKey: '__GLOBAL__'
      });
    }, { creationSources: { '__GLOBAL__::cf_clean_ext': 'LOCAL_USER_CREATED' } });
    await trackRepo.saveTrackMeta({
      id: 'trk_clean_ext_1',
      charKey: '__GLOBAL__',
      title: '零密钥误报测试曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/clean_ext.mp3',
      mood: '__GLOBAL__::cf_clean_ext'
    }, { creationSource: 'LOCAL_USER_CREATED' });
    await trackRepo.incrementTrackPlayCountAtomic({ trackId: 'trk_clean_ext_1', playedAt: Date.now() });

    const pushed = await syncService.flushPushNow();
    assert.equal(pushed, true);

    const extJsonStr = JSON.stringify(server.extSettings);
    for (const bannedInExtSettings of [
      '"writeToken"',
      '"recentWriteTokens"',
      '"folderItemStamps"',
      '"fieldStamps"',
      '"playByClient"',
      '"playBaseCount"',
      'wt_cid_',
      'cid_'
    ]) {
      assert.equal(
        extJsonStr.includes(bannedInExtSettings),
        false,
        `extensionSettings 中严禁出现会触发 API 钥匙管理器误报的字段或随机令牌: ${bannedInExtSettings}`
      );
    }

    const diskCatalog = server.readServerCatalog();
    assert.ok(diskCatalog && typeof diskCatalog.writeToken === 'string' && diskCatalog.writeToken.startsWith('wt_'));
    assert.ok(Array.isArray(diskCatalog.recentWriteTokens) && diskCatalog.recentWriteTokens.includes(diskCatalog.writeToken));
    const diskTrack = diskCatalog.tracks.find((t) => t.id === 'trk_clean_ext_1');
    assert.ok(diskTrack && diskTrack.fieldStamps && diskTrack.playByClient);
    assert.ok(diskCatalog.folderItemStamps && diskCatalog.folderItemStamps.custom['__GLOBAL__::cf_clean_ext']);
  } finally {
    syncService.destroy();
  }
});

test('T07-29: 顶部播放器超长歌名按需滚动 + 设置页标题精简/跟随酒馆未选择态/创作者署名(苹果糖&喵喵)/随卡外链手动确认默认与出厂开启', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    // 1) 验证出厂默认开启 requireFirstCardUrlConfirm，且旧版 false 存量配置一次性自动迁移开启（之后用户手动关闭不会被反复强改）
    assert.equal(buildFactoryDefaultSettings().requireFirstCardUrlConfirm, true, '出厂默认必须开启随卡外链手动确认');

    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend(), silentMemFallback: true });
    await idb.setSettingRaw(SETTING_KEYS.PLAYER_SETTINGS, Object.assign({}, buildFactoryDefaultSettings(), {
      requireFirstCardUrlConfirm: false
    }));

    ctrl = createHostController({
      idbOptions: { customBackend: idb, silentMemFallback: true },
      fetchFn: async () => ({ ok: false, status: 404 })
    });
    await ctrl.init();

    const { store, uiShell, migrationManager, settingsRepo } = ctrl.__internal;
    assert.equal(store.getState().settings.requireFirstCardUrlConfirm, true, '旧版未迁移配置应在升级 v8.0.6 时自动开启随卡外链手动确认');

    // 用户主动关闭后再次模拟重启迁移：必须尊重用户的手动关闭选择
    store.updateSettings({ requireFirstCardUrlConfirm: false }, 'test:user_turn_off');
    await settingsRepo.savePlayerSettings(store.getState().settings);
    const reloaded = await settingsRepo.loadPlayerSettings();
    const afterSecondBoot = migrationManager
      ? await migrationManager.runBootFastMigrations(reloaded.settings, reloaded.rawSaved)
      : reloaded.settings;
    assert.equal(afterSecondBoot.requireFirstCardUrlConfirm, false, '迁移完成后若用户手动关闭，下次启动不得强行覆盖');

    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    const sr = hostEl.shadowRoot;

    // 2) 检查设置页 UI：精简标题、跟随酒馆「当前：未选择」-> 选配色后显示配色名、创作者自述（by 苹果糖&喵喵）、恢复出厂默认开启外链确认
    ctrl.openModal('plot');
    store.setState({
      expandedSettingSecs: { appearance: true, playback: true, factory_reset: true, ext_update: true, ext_user_manual: true }
    });
    uiShell.refreshUI({ forceFullBody: true });

    const bodyEl = sr.querySelector('[data-region="body"]');
    const bodyText1 = bodyEl.textContent;
    assert.equal(bodyText1.includes('▶️ 播放与缓存设置'), true, '设置页标题必须精简为「▶️ 播放与缓存设置」防窄屏换行');
    assert.equal(bodyText1.includes('播放行为、淡入淡出与缓存上限'), false, '过长旧标题不得再出现');
    assert.equal(bodyText1.includes('💌 创作者自述（by 苹果糖&喵喵）'), true, '说明书创作者署名必须为「苹果糖&喵喵」');
    assert.equal(bodyText1.includes('当前：未选择'), true, '跟随酒馆模式未选 15 套配色时右上角必须显示「当前：未选择」');
    assert.equal(bodyText1.includes('跟随酒馆 · 未选择'), true, '跟随酒馆模式未选配色时折叠摘要同步显示「跟随酒馆 · 未选择」');

    // 点击「甜心粉色」配色芯片 -> 应显示「当前：甜心粉色」
    sr.querySelector('[data-act="pick-palette"][data-pal="sweetpink"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sr.querySelector('[data-region="body"]').textContent.includes('当前：甜心粉色'), true);

    // 切回「🎨 跟随酒馆」 -> 应重置回「当前：未选择」
    sr.querySelector('[data-act="set-str-opt"][data-skey="theme"][data-sval="auto"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sr.querySelector('[data-region="body"]').textContent.includes('当前：未选择'), true);

    // 触发「恢复出厂设置」 -> requireFirstCardUrlConfirm 必须恢复为 true
    sr.querySelector('[data-act="ask-reset-defaults"]').click();
    sr.querySelector('[data-act="confirm-reset-defaults"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.getState().settings.requireFirstCardUrlConfirm, true, '恢复出厂设置后随卡外链手动确认必须为开启');

    // 3) 检验顶部播放器歌名按需跑马灯滚动（短歌名静止，超长溢出歌名自动挂载 .is-marquee）
    store.setState({
      currentTrack: {
        id: 'trk_long_marquee',
        title: "Love won't return to the midnight clocktower under starlight (Original Soundtrack Ver.)"
      }
    });
    uiShell.refreshUI();
    const uiRoot = uiShell.getUiRoot();
    const viewportEl = uiRoot.querySelector('[data-role="now-title-viewport"]');
    const trackEl = uiRoot.querySelector('[data-role="now-title-track"]');
    assert.ok(viewportEl && trackEl, '顶部播放栏应渲染跑马灯视口与轨道节点');

    // 模拟短歌名未溢出（容器 180px，文字 110px） -> 必须保持静止，不加 .is-marquee
    viewportEl.clientWidth = 180;
    trackEl.scrollWidth = 110;
    assert.equal(syncNowTitleMarquee(uiRoot), false);
    assert.equal(viewportEl.classList.contains('is-marquee'), false, '未溢出的短歌名不得滚动');
    assert.equal(trackEl.getAttribute('data-marquee-text'), null);

    // 模拟窄屏手机超长歌名溢出（容器 115px，文字 420px） -> 自动开启平滑无缝滚动，且 textContent 保持单份纯净歌名
    viewportEl.clientWidth = 115;
    trackEl.scrollWidth = 420;
    assert.equal(syncNowTitleMarquee(uiRoot), true);
    assert.equal(viewportEl.classList.contains('is-marquee'), true, '溢出容器的超长歌名必须激活 .is-marquee 滚动');
    assert.equal(
      trackEl.getAttribute('data-marquee-text'),
      "Love won't return to the midnight clocktower under starlight (Original Soundtrack Ver.)"
    );
    assert.equal(
      viewportEl.textContent,
      "Love won't return to the midnight clocktower under starlight (Original Soundtrack Ver.)",
      'CSS ::after 镜像方案不得污染 DOM textContent'
    );
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('T07-30: 手动暂停铁锁全链路验证：用户点击暂停后，剧情标签/关键词/删楼回档/切卡重载/前后台切换/看门狗均严禁自动复播，仅用户显式点播可解除', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://files.catbox.moe/')) {
        return {
          ok: true,
          status: 200,
          url: u,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0),
          blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
        };
      }
      return { ok: false, status: 404 };
    };

    const sharedMemDb = makeMemoryIdbBackend();
    ctrl = createHostController({
      idbOptions: { customBackend: sharedMemDb, silentMemFallback: true },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, playbackEngine, libraryService, plotDirector, floorHistory } = ctrl.__internal;
    store.updateSettings({
      autoPlayOnCharSwitch: true,
      enableKeywordSwitch: true,
      keywordThreshold: 1,
      enableSceneMvuSync: true,
      enableFloorRollback: true,
      crossfadeSec: 0
    });

    await libraryService.addExternalUrlTracks('https://files.catbox.moe/p1.mp3', '日常序曲', 'default');
    await libraryService.addExternalUrlTracks('https://files.catbox.moe/p2.mp3', '决战风暴', 'battle');
    await ctrl.__internal.trackRepo.updateTrackMeta(
      store.getState().tracks.find((t) => t.title === '决战风暴').id,
      (rec) => {
        rec.keywords = '拔剑, 决战';
        rec.sceneRule = '地点:王城';
      }
    );
    // 给第二个角色塞入专属默认曲
    await ctrl.__internal.trackRepo.saveTrackMeta({
      id: 'trk_sera_theme',
      charKey: 'char::seraphina.png',
      charName: '塞拉菲娜',
      title: '塞拉菲娜咏叹调',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/sera.mp3',
      isDefault: true,
      mood: 'default'
    });
    await libraryService.reloadViewTracks();

    const trk1 = store.getState().tracks.find((t) => t.title === '日常序曲');
    const trk2 = store.getState().tracks.find((t) => t.title === '决战风暴');
    env.stContext.chat.push({ is_user: false, mes: '清晨阳光。[BGM: 日常序曲]' });
    await playbackEngine.playTrack(trk1, '手动点播', { forceReplay: true });
    assert.equal(store.getState().isPlaying, true);
    assert.equal(playbackEngine.isUserManuallyPaused(), false);

    // 用户点击「暂停」
    await playbackEngine.togglePlayPause();
    assert.equal(store.getState().isPlaying, false, '点击暂停后必须立即停止播放');
    assert.equal(playbackEngine.isUserManuallyPaused(), true, '必须进入手动暂停锁定态');
    assert.equal(playbackEngine.isWantPlaying(), false);

    // 攻击向量 1：AI 生成带显式 [BGM: 决战风暴] 标签、状态栏变量与高权重关键词的新回复
    env.stContext.chat.push({ is_user: false, mes: '[地点:王城] 骑士拔剑迎向决战！[BGM: 决战风暴]' });
    await plotDirector.inspectLatestMessageAndSwitch();
    assert.equal(store.getState().isPlaying, false, '手动暂停后 AI 剧情标签/MVU/关键词严禁自动恢复播放');
    assert.equal(store.getState().currentTrack.id, trk1.id, '暂停期间后台剧情不得偷换当前暂停曲目');

    // 攻击向量 2：用户删除最新楼层触发回档恢复
    env.stContext.chat.pop();
    const rolled = await floorHistory.handleFloorDeletedOrRollback();
    assert.equal(rolled, false);
    assert.equal(store.getState().isPlaying, false, '手动暂停后删楼回档严禁自动起播');

    // 攻击向量 3：酒馆在「同一张角色卡」内触发真实 CHAT_CHANGED 重载事件 -> 必须继续保持暂停！
    env.stContext.eventSource.emit('chat_id_changed');
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(store.getState().isPlaying, false, '同角色聊天重载严禁突破暂停锁');

    // 用户设置例外 1A：当 autoPlayOnCharSwitch 关闭时，切换角色卡保持暂停不播放
    store.updateSettings({ autoPlayOnCharSwitch: false });
    env.stContext.characterId = 1; // 切换至塞拉菲娜
    env.stContext.eventSource.emit('chat_id_changed');
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(store.getState().isPlaying, false, '关闭切卡自播时，切换角色卡必须保持暂停');

    // 用户设置例外 1B：当 autoPlayOnCharSwitch 开启时，真正切换角色卡必须以用户设置为准，自动解除暂停并播放新角色主题曲！
    store.updateSettings({ autoPlayOnCharSwitch: true });
    env.stContext.characterId = 0; // 从塞拉菲娜真正切回爱丽丝
    env.stContext.eventSource.emit('chat_id_changed');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(playbackEngine.isUserManuallyPaused(), false, '开启切卡自播时切换角色卡应以用户设置为准解除暂停');
    assert.equal(store.getState().isPlaying, true, '开启切卡自播时切换角色卡必须自动播放新角色配乐');

    // 再次手动暂停，测试攻击向量 4：手机锁屏切后台再亮屏回前台 (visibilitychange) + 任意页面点击手势 + 后台自动切歌调用
    await playbackEngine.togglePlayPause();
    assert.equal(store.getState().isPlaying, false);
    env.document.hidden = true;
    env.document.dispatchEvent({ type: 'visibilitychange' });
    env.document.hidden = false;
    env.document.dispatchEvent({ type: 'visibilitychange' });
    env.window.dispatchEvent({ type: 'focus' });
    env.document.dispatchEvent({ type: 'pointerdown' });
    await playbackEngine.playTrack(trk2, '剧情指令');
    assert.equal(store.getState().isPlaying, false, '切回前台、页面点击与非显式自动切歌均不得解除手动暂停');

    // 用户本人再次点击「播放」按钮：立即解除暂停锁并正常响起！
    await playbackEngine.togglePlayPause();
    assert.equal(playbackEngine.isUserManuallyPaused(), false, '用户主动点击播放后应立即解除暂停锁');
    assert.equal(store.getState().isPlaying, true, '用户主动点击播放后正常恢复音乐');

    // 用户设置例外 2：用户在页面按了暂停后，「刷新酒馆网页」（新建控制器共享同一持久化 IDB）必须以 autoPlayOnStartup 用户设置为准！
    await playbackEngine.togglePlayPause();
    assert.equal(store.getState().isPlaying, false);
    await ctrl.__internal.settingsRepo.savePlayerSettings(store.getState().settings);
    ctrl.destroy();
    ctrl = createHostController({
      idbOptions: { customBackend: sharedMemDb, silentMemFallback: true },
      fetchFn: mockFetch
    });
    await ctrl.init();
    assert.equal(ctrl.__internal.store.getState().isPlaying, true, '开启启动自播时，刷新网页后必须按用户设置自动播放');

    // 用户设置例外 2B：若用户在设置中关闭了 autoPlayOnStartup，刷新网页后必须严格不自动播放
    ctrl.__internal.store.updateSettings({ autoPlayOnStartup: false });
    await ctrl.__internal.settingsRepo.savePlayerSettings(ctrl.__internal.store.getState().settings);
    ctrl.destroy();
    ctrl = createHostController({
      idbOptions: { customBackend: sharedMemDb, silentMemFallback: true },
      fetchFn: mockFetch
    });
    await ctrl.init();
    assert.equal(ctrl.__internal.store.getState().isPlaying, false, '关闭启动自播时，刷新网页后不得自动播放');

    // 附加边界：当新曲目正在异步拉取解码途中（playLoadInFlight）用户点击暂停，异步返回后绝不能滞后出声
    const liveEngine = ctrl.__internal.playbackEngine;
    const liveStore = ctrl.__internal.store;
    const liveTrackRepo = ctrl.__internal.trackRepo;
    const liveLib = ctrl.__internal.libraryService;
    const liveFetcher = ctrl.__internal.audioFetcher;
    await liveTrackRepo.saveTrackMeta({
      id: 'trk_slow_inflight_v807',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '慢速加载曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/slow_inflight_v807.mp3',
      mood: 'default'
    });
    await liveLib.reloadViewTracks();
    const slowTrk = liveStore.getState().tracks.find((t) => t.id === 'trk_slow_inflight_v807');
    // 先唤醒 AudioContext 进入 running 态，使 playTrack 直达 WebAudio 拉取分支
    await liveEngine.togglePlayPause();
    assert.equal(liveStore.getState().isPlaying, true);
    const pendingResolvers = [];
    const origLiveFetch = liveFetcher.fetchExternalAudioBlobWithFallback;
    liveFetcher.fetchExternalAudioBlobWithFallback = () =>
      new Promise((res) => {
        pendingResolvers.push(() => res(new Blob([mp3Bytes], { type: 'audio/mpeg' })));
      });
    try {
      const pendingPlay = liveEngine.playTrack(slowTrk, '手动点播', { forceReplay: true });
      await new Promise((r) => setTimeout(r, 20));
      await liveEngine.togglePlayPause();
      assert.equal(liveEngine.isUserManuallyPaused(), true);
      while (pendingResolvers.length > 0) {
        const fn = pendingResolvers.shift();
        fn();
      }
      await pendingPlay;
      assert.equal(liveStore.getState().isPlaying, false, '异步加载途中点击暂停后，慢请求返回绝不可滞后出声');
    } finally {
      liveFetcher.fetchExternalAudioBlobWithFallback = origLiveFetch;
      while (pendingResolvers.length > 0) {
        const fn = pendingResolvers.shift();
        fn();
      }
    }

  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('T07-31: 同源 /user/files/ 音频读取安全护栏：Content-Length / 流式分块超上限即刻熔断防 OOM，挂起请求超时自动中断', async () => {
  // 1) Content-Length 预检超上限立即拦截，绝不调用 arrayBuffer()
  let arrayBufferCalled = false;
  const overHeaderRes = await fetchSameOriginAudioArrayBufferBounded(
    async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (h) => {
          if (h.toLowerCase() === 'content-type') return 'audio/wav';
          if (h.toLowerCase() === 'content-length') return String(200 * 1024 * 1024);
          return null;
        }
      },
      arrayBuffer: async () => {
        arrayBufferCalled = true;
        return new ArrayBuffer(16);
      }
    }),
    '/user/files/stbgm_loc_huge.wav',
    120 * 1024 * 1024,
    2000
  );
  assert.equal(overHeaderRes.ok, false);
  assert.equal(overHeaderRes.oversized, true);
  assert.equal(arrayBufferCalled, false, 'Content-Length 超限时必须在分配 ArrayBuffer 前直接熔断');

  // 2) 无 Content-Length 头但流式分块超出上限：读取到超限分块立即 cancel 流并中止，不继续拉取后续分块
  let chunksRead = 0;
  let streamCancelled = false;
  const chunkedOverRes = await fetchSameOriginAudioArrayBufferBounded(
    async () => ({
      ok: true,
      status: 200,
      headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/flac' : null) },
      body: {
        getReader: () => ({
          read: async () => {
            chunksRead++;
            if (chunksRead > 10) return { done: true };
            return { done: false, value: new Uint8Array(2048) };
          },
          cancel: async () => {
            streamCancelled = true;
          }
        })
      }
    }),
    '/user/files/stbgm_loc_stream.flac',
    5000, // 5KB 测试上限：第 3 块 (6144B) 即必须熔断
    2000
  );
  assert.equal(chunkedOverRes.ok, false);
  assert.equal(chunkedOverRes.oversized, true);
  assert.equal(chunksRead, 3, '流式读取一旦累计超过上限必须立即在第 3 块中止，绝不读完剩余 7 块');
  assert.equal(streamCancelled, true);

  // 3) 同源请求挂起无响应时按超时自动 Abort，绝不无限挂起
  let signalAborted = false;
  const timeoutRes = await fetchSameOriginAudioArrayBufferBounded(
    async (_url, opts = {}) =>
      new Promise((_resolve, reject) => {
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => {
            signalAborted = true;
            const e = new Error('The operation was aborted.');
            e.name = 'AbortError';
            reject(e);
          });
        }
      }),
    '/user/files/stbgm_loc_stalled.mp3',
    1024 * 1024,
    550
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(signalAborted, true, '超时后必须触发 AbortSignal 中断底层同源请求');
});

test('T07-32: 全局 MediaSession 非破坏式共存与卸载恢复 + 底层 deleteTrackAndBlobRaw 共享 Blob 引用计数保护', async () => {
  const env = installMockBrowserEnv();
  try {
    // 1) 模拟酒馆第三方 TTS/媒体插件预先设置了 MediaSession 元数据与动作处理器
    const activeHandlers = new Map();
    const mockMediaSession = {
      metadata: { title: '酒馆角色语音朗读', artist: 'TTS Plugin' },
      playbackState: 'playing',
      setActionHandler(action, fn) {
        if (fn) activeHandlers.set(action, fn);
        else activeHandlers.delete(action);
      }
    };
    const prevMediaSessionDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'mediaSession');
    Object.defineProperty(globalThis.navigator, 'mediaSession', {
      value: mockMediaSession,
      configurable: true,
      writable: true
    });

    const externalTtsPauseHandler = () => 'tts_paused';
    mockMediaSession.setActionHandler('pause', externalTtsPauseHandler);

    // 本插件多次调用 suppressBrowserMediaSession()：检测到外部持有非空 metadata / 动作处理器时，严禁清空破坏！
    suppressBrowserMediaSession();
    // 外部插件在音乐盒挂载期间动态新增 nexttrack 处理器
    const externalNextHandler = () => 'tts_next';
    mockMediaSession.setActionHandler('nexttrack', externalNextHandler);
    suppressBrowserMediaSession();

    assert.deepEqual(
      mockMediaSession.metadata,
      { title: '酒馆角色语音朗读', artist: 'TTS Plugin' },
      '严禁清空酒馆或其他 TTS/音乐插件设置的 MediaSession.metadata'
    );
    assert.equal(mockMediaSession.playbackState, 'playing', '严禁覆盖外部活动插件的 playbackState');
    assert.equal(activeHandlers.get('pause'), externalTtsPauseHandler, '严禁抹除外部插件注册的 pause 处理器');
    assert.equal(activeHandlers.get('nexttrack'), externalNextHandler, '严禁抹除外部插件动态注册的 nexttrack 处理器');

    // 模拟外部插件暂时清空 metadata 后本插件卸载 restoreBrowserMediaSession()：安全解绑拦截器且完整保留外部处理器
    const wrappedFnRef = mockMediaSession.setActionHandler;
    restoreBrowserMediaSession();
    assert.notEqual(mockMediaSession.setActionHandler, wrappedFnRef, 'destroy/restore 时必须还原原始 setActionHandler 方法');
    assert.equal(activeHandlers.get('pause'), externalTtsPauseHandler);
    assert.equal(activeHandlers.get('nexttrack'), externalNextHandler);

    // 而当完全没有任何外部插件使用 MediaSession 时，suppressBrowserMediaSession 正常置 playbackState = 'none' 抑制空白媒体卡片
    const cleanMediaSession = {
      metadata: null,
      playbackState: 'playing',
      setActionHandler() {}
    };
    Object.defineProperty(globalThis.navigator, 'mediaSession', {
      value: cleanMediaSession,
      configurable: true,
      writable: true
    });
    if (prevMediaSessionDesc === undefined) {
      // cleanup handled in finally
    }
    setExternalMediaActiveChecker(() => false);
    suppressBrowserMediaSession();
    assert.equal(cleanMediaSession.playbackState, 'none');
    restoreBrowserMediaSession();

    // 2) 验证跨浏览器墓碑同步删歌 & 底层 deleteTrackAndBlobRaw 均 100% 保护收藏副本引用的共享音频 Blob
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend(), silentMemFallback: true });
    const sharedAudioBlob = new Blob([makeValidMp3Bytes(384)], { type: 'audio/mpeg' });
    await idb.putBlobRaw('trk_orig_shared', sharedAudioBlob, 'audio/mpeg');
    await idb.putTrackRaw({
      id: 'trk_orig_shared',
      charKey: 'char::alice.png',
      title: '原曲',
      sourceType: 'imported_pack',
      originType: 'pack'
    });
    await idb.putTrackRaw({
      id: 'trk_fav_copy',
      charKey: '__GLOBAL__',
      title: '收藏副本',
      sourceType: 'imported_pack',
      originType: 'pack',
      sharedBlobId: 'trk_orig_shared'
    });

    await idb.deleteTrackAndBlobRaw('trk_orig_shared', true);
    assert.equal(await idb.getTrackRaw('trk_orig_shared'), null, '原曲记录应被删除');
    const preservedBlob = await idb.getBlobRaw('trk_orig_shared');
    assert.ok(preservedBlob && preservedBlob.size === sharedAudioBlob.size, '收藏副本仍引用 sharedBlobId 时底层严禁误删共享 Blob');

    // 当最后一个引用者收藏副本也被删除后，共享 Blob 正常回收不留孤儿
    await idb.deleteTrackAndBlobRaw('trk_fav_copy', true);
    // 清理 sharedBlobId 孤儿（模拟仓库级清理或直接删末个同 ID 键）
    await idb.putTrackRaw({ id: 'trk_orig_shared', charKey: '__GLOBAL__', title: '单曲无副本' });
    await idb.deleteTrackAndBlobRaw('trk_orig_shared', true);
    assert.equal(await idb.getBlobRaw('trk_orig_shared'), null, '无任何副本引用时应正常回收 Blob');
  } finally {
    restoreBrowserMediaSession();
    setExternalMediaActiveChecker(null);
    try { delete globalThis.navigator.mediaSession; } catch (_) {}
    env.cleanup();
  }
});

// ============================================================================
// T07-33: v8.0.8 移动端 GPU 黑块闪烁修复（零嵌套 backdrop-filter / 纯 GPU 合成动画）
//         与移动端发热优化（主题采样防同步回流缓存、关弹窗停进度轮询、版本全量同步 8.0.8）
// ============================================================================
test('T07-33: v8.0.8 根除嵌套 backdrop-filter/drop-shadow GPU 黑块隐患 + 主题采样防回流缓存 + 关弹窗零高频进度轮询', async () => {
  const env = installMockBrowserEnv();
  let engine = null;
  try {
    // 1) 全链路版本号同步核验
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const rootDir = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), '..');
    const manifestJson = JSON.parse(fs.readFileSync(pathMod.join(rootDir, 'manifest.json'), 'utf-8'));
    const packageJson = JSON.parse(fs.readFileSync(pathMod.join(rootDir, 'package.json'), 'utf-8'));
    assert.equal(manifestJson.version, VERSION, 'manifest.json version 必须与 VERSION 严格一致');
    assert.equal(packageJson.version, VERSION, 'package.json version 必须与 VERSION 严格一致');

    // 2) Shadow CSS 渲染管线静态契约：严禁 backdrop-filter / drop-shadow / mask-image，且频谱条与悬浮球呼吸光环纯 GPU 合成
    const { getShadowDesignSystemStyles } = await import(`../src/ui/theme/design-tokens.css.js?v=${VERSION}`);
    const cssText = getShadowDesignSystemStyles();
    assert.equal(cssText.includes('backdrop-filter'), false, '严禁残留 backdrop-filter 导致安卓 TBDR GPU 嵌套通道黑块闪烁与高频模糊发热');
    assert.equal(cssText.includes('drop-shadow'), false, '严禁在频谱动画上使用离屏 filter: drop-shadow');
    assert.equal(cssText.includes('mask-image'), false, '严禁在跑马灯上使用离屏 mask-image');
    assert.ok(cssText.includes('scaleY('), '.am-eq-bars 频谱条必须改用纯 GPU 合成 transform: scaleY');
    assert.equal(cssText.includes('will-change'), false, '严禁使用 will-change 强制提升子图层以免引发安卓 WebView 整屏闪白');
    assert.equal(cssText.includes('21474836'), false, '严禁使用 INT32_MAX 极限 z-index 以免引发移动端图层排序溢出');
    assert.equal(
      /@keyframes\s+amHaloPulseSync\s*\{[^}]*box-shadow/.test(cssText),
      false,
      'amHaloPulseSync 严禁动画化 box-shadow 触发 60fps 软件重绘'
    );

    // 3) syncThemeVariablesOnUiRoot 签名缓存：重复调用不得重复触发宿主 getComputedStyle 强制同步回流
    const { syncThemeVariablesOnUiRoot } = await import(`../src/ui/theme/theme-sync.js?v=${VERSION}`);
    let getCsCount = 0;
    const origGetCS = env.window.getComputedStyle;
    env.window.getComputedStyle = function countedGetCS(el) {
      getCsCount++;
      return origGetCS ? origGetCS.call(this, el) : { getPropertyValue: () => '', color: 'rgb(240,240,245)', backgroundColor: 'rgb(22,23,31)' };
    };
    const mockUiRoot = env.document.createElement('div');
    const autoSettings = { theme: 'auto', uiScalePct: 100, colorPalette: 'rose_quartz', overrideAutoAccent: false };

    syncThemeVariablesOnUiRoot(mockUiRoot, autoSettings);
    const firstPassCalls = getCsCount;
    assert.ok(firstPassCalls > 0, '首次 auto 主题同步应正常采样宿主样式');

    // 连续多次传入未变更外观配置（模拟播放进度/悬浮球高频刷新）：getComputedStyle 调用次数必须严格保持 0 新增！
    syncThemeVariablesOnUiRoot(mockUiRoot, autoSettings);
    syncThemeVariablesOnUiRoot(mockUiRoot, autoSettings);
    syncThemeVariablesOnUiRoot(mockUiRoot, autoSettings);
    assert.equal(getCsCount, firstPassCalls, '外观设置未变时高频调用 syncThemeVariablesOnUiRoot 严禁重复触发宿主 getComputedStyle 回流');

    // 当酒馆主题监听器触发 forceHostResample = true 或用户切换配色/缩放时，必须立即重新采样生效
    syncThemeVariablesOnUiRoot(mockUiRoot, autoSettings, true);
    assert.ok(getCsCount > firstPassCalls, '宿主主题变更触发 forceHostResample=true 时必须立即重采样');
    const afterForceCalls = getCsCount;
    syncThemeVariablesOnUiRoot(mockUiRoot, Object.assign({}, autoSettings, { uiScalePct: 110 }));
    assert.ok(getCsCount > afterForceCalls, '用户修改缩放或主题配置时必须自动失效签名并更新');
    assert.equal(mockUiRoot.style.getPropertyValue('--am-scale'), '1.100');

    // 4) playbackEngine 关弹窗零高频进度轮询：modalOpen=false 时不启动高频进度 tick，打开弹窗即刻恢复
    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      url: 'https://files.catbox.moe/thermal-demo.mp3',
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
      arrayBuffer: async () => mp3Bytes.buffer.slice(0),
      blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
    });

    const eventBus = createEventBus();
    const store = createAppStore({ key: 'char::alice.png', name: '爱丽丝', isCharacter: true });
    store.updateSettings({ crossfadeSec: 0 });
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend(), silentMemFallback: true });
    const diskStore = createTavernDiskStore({ getSTContext: () => env.stContext, fetchFn: mockFetch });
    const trackRepo = createTrackRepository({ idb, diskStore });
    const settingsRepo = createSettingsRepository({ idb });
    const audioFetcher = createAudioFetcher({ fetchFn: mockFetch });
    const urlCacheManager = createUrlCacheManager({ store, idb, trackRepo, notify: () => {} });

    const track = {
      id: 'trk_thermal_wa',
      charKey: 'char::alice.png',
      title: '省电测试曲',
      sourceType: 'url',
      originType: 'url',
      url: 'https://files.catbox.moe/thermal-demo.mp3',
      order: 0
    };
    await trackRepo.saveTrackMeta(track);

    let progressEvents = 0;
    eventBus.on('audio:progress', () => { progressEvents++; });

    engine = createPlaybackEngine({
      store,
      eventBus,
      idb,
      diskStore,
      trackRepo,
      settingsRepo,
      audioFetcher,
      urlCacheManager,
      getEffectivePoolSync: () => [track],
      getEffectivePoolAsync: async () => [track],
      notify: () => {}
    });
    engine.mount();

    store.setState({ modalOpen: false, tracks: [track], allTracksCache: [track] });
    await engine.playTrack(track, '测试播放', { manualSwitch: true, noCrossfade: true });
    assert.equal(store.getState().isPlaying, true);
    assert.equal(engine.getActiveDeck().mode, 'webaudio');

    const baseTicksClosed = progressEvents;
    await new Promise((r) => setTimeout(r, 480));
    assert.equal(progressEvents, baseTicksClosed, '弹窗关闭在酒馆后台聊天时，严禁运行高频 WebAudio 进度轮询定时器');

    // 用户点开音乐盒弹窗：立即补发一次进度并启动面板期进度刷新
    store.setState({ modalOpen: true }, 'ui:open_modal');
    const afterOpenImmediate = progressEvents;
    assert.ok(afterOpenImmediate > baseTicksClosed, '打开弹窗瞬间应立即同步一次当前播放进度');
    await new Promise((r) => setTimeout(r, 420));
    assert.ok(progressEvents > afterOpenImmediate, '弹窗打开期间应正常刷新进度条');

    // 用户再次关闭弹窗：进度轮询立即停止
    store.setState({ modalOpen: false }, 'ui:close_modal');
    const afterCloseTicks = progressEvents;
    await new Promise((r) => setTimeout(r, 480));
    assert.equal(progressEvents, afterCloseTicks, '关闭弹窗后必须立即停止进度轮询定时器');
  } finally {
    if (engine) engine.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-34: v8.0.9 浏览切换「角色音乐 <-> 全局音乐」页签不自动切歌（浏览作用域与播放池解耦）
//         + 随卡内嵌超 40MB/100MB 提示文案同步 + 版本号全量同步 8.0.9
// ============================================================================
test('T07-34: v8.0.9 角色音乐与全局音乐界面互切仅切换列表视图不自动切歌（含上下首连播池保持与打包超限文案同步）', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    assert.ok(VERSION, 'VERSION 常量必须有效定义');
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const rootDir = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), '..');
    const cardBundleSrc = fs.readFileSync(pathMod.join(rootDir, 'src/domain/card-bundle-service.js'), 'utf-8');
    assert.equal(cardBundleSrc.includes('选择不嵌入'), false, '随卡打包超限原因不得残留旧版“选择不嵌入原文件”文案');
    assert.equal(cardBundleSrc.includes('点击嵌入打包'), false, '不得残留旧版“点击嵌入打包”文案');

    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async (url) => {
      const clean = String(url).split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete') {
        return { ok: true, status: 200, json: async () => ({ path: '/user/files/ok' }), text: async () => 'ok' };
      }
      if (clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        url: String(url),
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0),
        blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
      };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;
    env.stContext.characters = [{ name: '爱丽丝', avatar: 'alice.png', data: { extensions: {} } }];
    env.stContext.characterId = 0;
    env.stContext.this_chid = 0;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, trackRepo, libraryService, playbackEngine, uiShell } = ctrl.__internal;
    await trackRepo.saveTrackMeta({
      id: 'trk_char_1',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '爱丽丝专属曲A',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/alice_a.mp3',
      order: 0
    });
    await trackRepo.saveTrackMeta({
      id: 'trk_char_2',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '爱丽丝专属曲B',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/alice_b.mp3',
      order: 1
    });
    await trackRepo.saveTrackMeta({
      id: 'trk_global_1',
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: '全局通用曲X',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/global_x.mp3',
      order: 0
    });
    await trackRepo.saveTrackMeta({
      id: 'trk_global_2',
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: '全局通用曲Y',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/global_y.mp3',
      order: 1
    });

    await libraryService.reloadViewTracks();
    ctrl.openModal('library');
    uiShell.refreshUI({ forceFullBody: true });
    const sr = uiShell.getShadowRoot();

    // 1) 正在播放角色音乐「爱丽丝专属曲A」时，点击「全局音乐：通用」仅浏览列表：绝不自动切换到全局音乐！
    const charTrk1 = (await trackRepo.getAllTracks()).find((t) => t.id === 'trk_char_1');
    await playbackEngine.playTrack(charTrk1, '手动点播', { forceReplay: true });
    assert.equal(store.getState().currentTrack.id, 'trk_char_1');
    assert.equal(store.getState().isPlaying, true);

    sr.querySelector('[data-act="view-global"]').click();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(store.getState().viewScopeKey, '__GLOBAL__', '界面应切换至全局音乐列表');
    assert.equal(store.getState().currentTrack.id, 'trk_char_1', '从角色音乐切去全局音乐查看列表时，严禁自动切掉正在播放的角色音乐');
    assert.equal(store.getState().isPlaying, true);

    // 在浏览全局列表期间点「下一首」，仍应在当前正在播放的角色音乐池内切到「爱丽丝专属曲B」
    await playbackEngine.playNextTrack(true);
    assert.equal(store.getState().currentTrack.id, 'trk_char_2', '仅浏览全局列表未点播全局歌时，下一首仍保持在当前角色音乐池');

    // 2) 用户在全局音乐列表中主动点击「全局通用曲X」播放后，再点击「角色音乐」回去查看角色列表：同样绝不自动切回角色音乐！
    sr.querySelector('.tcard[data-track-card="trk_global_1"]').click();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(store.getState().currentTrack.id, 'trk_global_1', '主动点击全局曲目时应正常播放该全局曲目');
    assert.equal(store.getState().isPlaying, true);

    sr.querySelector('[data-act="view-char"]').click();
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(store.getState().viewScopeKey, null, '界面应切回角色音乐列表');
    assert.equal(store.getState().currentTrack.id, 'trk_global_1', '从全局音乐切回角色音乐查看列表时，严禁自动切掉正在播放的全局音乐');
    assert.equal(store.getState().isPlaying, true);

    // 在浏览角色列表期间点「下一首」，仍应在当前正在播放的全局音乐池内切到「全局通用曲Y」
    await playbackEngine.playNextTrack(true);
    assert.equal(store.getState().currentTrack.id, 'trk_global_2', '仅浏览角色列表未点播角色歌时，下一首仍保持在当前全局音乐池');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-35: v8.0.10 正式发版前收官测试：全局播放池下显式 [BGM: 角色曲] 与楼层回听自动回查角色歌单、
//         停用态启动自动清理 TavernHelper 桥接脚本、死代码清零与新版免责声明协议核验
// ============================================================================
test('T07-35: v8.0.10 点播全局歌后显式 [BGM: 角色歌] 仍可跨池命中切回角色池 + 停用态启动自动清理酒馆助手脚本 + 免责协议升级核验', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    assert.ok(VERSION, '正式版 VERSION 必须有效定义');

    // 1) 验证插件处于停用状态（enabled: false）启动或关闭时，自动执行 purgeTavernHelperQrBridgeScriptStatic 清理残留桥接脚本
    const { TH_QR_BRIDGE_SCRIPT_ID } = await import(`../src/integrations/qr-helper-bridge.js?v=${VERSION}`);
    globalThis.__AM_SKIP_AUTO_BOOT__ = true;
    const freshEntry = await import(`../index.js?v=${VERSION}&test=disabled_boot`);
    let scriptTrees = [
      { id: TH_QR_BRIDGE_SCRIPT_ID, name: '苹果喵桥接', type: 'script' },
      { id: 'other_user_script', name: '用户自己的脚本', type: 'script' }
    ];
    env.window.TavernHelper = {
      getScriptTrees: () => scriptTrees,
      replaceScriptTrees: (nextTrees) => { scriptTrees = nextTrees; }
    };
    env.stContext.extensionSettings.apple_miao_musicbox = { enabled: false };
    await freshEntry.bootExtension();
    assert.equal(scriptTrees.length, 1, '插件停用态启动时必须自动清理残留的酒馆助手 QR 桥接脚本');
    assert.equal(scriptTrees[0].id, 'other_user_script', '严禁误删用户的其他酒馆助手脚本');
    env.stContext.extensionSettings.apple_miao_musicbox = { enabled: true };

    // 2) 验证玩家在手动点播全局音乐（activePlayScopeKey === '__GLOBAL__'）后，当前角色 AI 输出显式 [BGM: 角色专属曲] 仍能命中并切回角色播放池
    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async (url) => {
      const clean = String(url).split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete') {
        return { ok: true, status: 200, json: async () => ({ path: '/user/files/ok' }), text: async () => 'ok' };
      }
      if (clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        url: String(url),
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0),
        blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
      };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;
    env.stContext.characters = [{ name: '爱丽丝', avatar: 'alice.png', data: { extensions: {} } }];
    env.stContext.characterId = 0;
    env.stContext.this_chid = 0;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, trackRepo, libraryService, playbackEngine, plotDirector, uiShell } = ctrl.__internal;
    await trackRepo.saveTrackMeta({
      id: 'trk_char_boss',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '红心女王终章',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/queen_boss.mp3',
      order: 0
    });
    await trackRepo.saveTrackMeta({
      id: 'trk_glb_chill',
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: '午后红茶',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/tea.mp3',
      order: 0
    });
    await libraryService.reloadViewTracks();

    // 玩家先手动点播全局歌曲「午后红茶」-> activePlayScopeKey 锁定为 '__GLOBAL__'
    const glbTrk = (await trackRepo.getAllTracks()).find((t) => t.id === 'trk_glb_chill');
    await playbackEngine.playTrack(glbTrk, '手动点播', { forceReplay: true });
    assert.equal(store.getState().activePlayScopeKey, '__GLOBAL__');
    assert.equal(store.getState().currentTrack.id, 'trk_glb_chill');

    // 随后玩家继续与爱丽丝聊天，AI 输出显式导演标签 [BGM: 红心女王终章] -> 必须跨池回查命中爱丽丝专属歌并将播放池切回角色 (null)！
    const switched = await plotDirector.evaluatePlotText('王座大门轰然洞开！[BGM: 红心女王终章]');
    assert.equal(switched, true, '即使当前正在听全局音乐，显式 [BGM: 角色专属曲] 指令也必须回查命中当前角色歌单');
    assert.equal(store.getState().currentTrack.id, 'trk_char_boss');
    assert.equal(store.getState().activePlayScopeKey, null, '显式剧情指令切回角色专属歌后，播放池应同步切回当前角色');

    // 3) 核验新版《免责声明与使用协议》在设置页与 README.md 中均完整呈现原创署名与写卡分享豁免边界
    ctrl.openModal('plot');
    store.setState({ expandedSettingSecs: { ext_update: true, ext_disclaimer: true } });
    uiShell.refreshUI({ forceFullBody: true });
    const sr = uiShell.getShadowRoot();
    const settingsText = sr.querySelector('[data-region="body"]').textContent;
    assert.ok(settingsText.includes('⚖️ 免责声明与使用协议'), '设置页应展示升级后的《⚖️ 免责声明与使用协议》');
    assert.ok(settingsText.includes('苹果糖 & 喵喵'), '免责声明应明确标注原创开发者「苹果糖 & 喵喵」');
    assert.ok(settingsText.includes('完全免费、非商业'), '免责声明应明确区分允许的免费写卡配乐分享与严禁的商用/二传红线');
    assert.equal(settingsText.includes('最终解释权'), false, '正式法律声明不应残留无效陈旧套话“最终解释权”');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-36: v8.0.11 安卓 WebView 整屏闪白根治（body 优先挂载、零 will-change、移动端默认静态防闪屏与三态动效开关）、
//         第三方公共跨域中继隐私开关（allowThirdPartyCorsRelay）与独立专有 LICENSE 文件核验
// ============================================================================
test('T07-36: v8.0.11 根治安卓 WebView 整页闪白(body 挂载+零 will-change+触屏默认静态防闪屏) + 第三方公共中继隐私开关 + 独立 LICENSE 核验', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    assert.ok(VERSION, '正式版 VERSION 必须有效定义');

    // 1) 核验根目录独立专有 LICENSE 文件与 package.json license 声明（严禁误标 MIT / GPL）
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const rootDir = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), '..');
    const licensePath = pathMod.join(rootDir, 'LICENSE');
    assert.equal(fs.existsSync(licensePath), true, '项目根目录必须包含独立 LICENSE 许可协议文件');
    const licenseTxt = fs.readFileSync(licensePath, 'utf-8');
    assert.ok(licenseTxt.includes('苹果糖 & 喵喵'), 'LICENSE 必须明确声明原作者「苹果糖 & 喵喵」著作权');
    assert.ok(licenseTxt.includes('All Rights Reserved'), 'LICENSE 必须包含保留所有权利声明');
    assert.ok(licenseTxt.includes('禁止未授权二传') && licenseTxt.includes('禁止未授权二改') && licenseTxt.includes('严禁一切商业用途'), 'LICENSE 必须明确三大禁止红线');
    const pkg = JSON.parse(fs.readFileSync(pathMod.join(rootDir, 'package.json'), 'utf-8'));
    assert.equal(pkg.license, 'SEE LICENSE IN LICENSE', 'package.json 必须标注标准专有许可证指引 SEE LICENSE IN LICENSE');

    // 2) 核验安卓 WebView 整屏闪白修复契约：零 will-change、移动端触屏默认停用无限动效、uiAnimationMode 三态类名切换与 body 优先挂载
    const { getShadowDesignSystemStyles } = await import(`../src/ui/theme/design-tokens.css.js?v=${VERSION}`);
    const css = getShadowDesignSystemStyles();
    assert.equal(css.includes('will-change'), false, '样式表必须彻底清零 will-change 避免安卓 WebView 合成器丢弃 body 图层');
    assert.ok(css.includes('@media (pointer: coarse), (hover: none)'), '必须为触屏移动端提供默认静态防闪屏媒体查询');
    assert.ok(css.includes('.ui-wrap.am-anim-off'), '必须支持全静态防闪屏类名 .am-anim-off');

    const { syncThemeVariablesOnUiRoot } = await import(`../src/ui/theme/theme-sync.js?v=${VERSION}`);
    const uiNode = env.document.createElement('div');
    syncThemeVariablesOnUiRoot(uiNode, { theme: 'dark', uiScalePct: 100, uiAnimationMode: 'off' });
    assert.equal(uiNode.classList.contains('am-anim-off'), true, 'uiAnimationMode=off 时应挂载 am-anim-off');
    syncThemeVariablesOnUiRoot(uiNode, { theme: 'dark', uiScalePct: 100, uiAnimationMode: 'on' });
    assert.equal(uiNode.classList.contains('am-anim-on'), true, 'uiAnimationMode=on 时应挂载 am-anim-on');
    assert.equal(uiNode.classList.contains('am-anim-off'), false);

    // 3) 核验 allowThirdPartyCorsRelay 隐私开关：关闭后直连与 /proxy/ 失败时严禁把目标 URL 发往任何第三方公共 CORS 中继！
    const requestedUrls = [];
    const mp3Bytes = makeValidMp3Bytes(512);
    const relayTestFetch = async (url) => {
      const uStr = String(url);
      requestedUrls.push(uStr);
      // 模拟源站直连 CORS 报错且酒馆本地 /proxy/ 未开启返回 403，唯有第三方中继返回 200
      if (uStr.includes('codetabs.com') || uStr.includes('corsproxy.io') || uStr.includes('allorigins.win')) {
        return {
          ok: true,
          status: 200,
          url: uStr,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0),
          blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
        };
      }
      return { ok: false, status: 403, headers: { get: () => 'text/plain' } };
    };

    const store = createAppStore();
    const fetcher = createAudioFetcher({ store, fetchFn: relayTestFetch });

    // 3a) 默认无需手动开关即可自动对无敏感参数的公开受限外链按需启用公共中继兜底
    const blobOk = await fetcher.fetchExternalAudioBlobWithFallback('https://example.com/music/theme.mp3');
    assert.ok(blobOk && blobOk.size > 0, '普通公开受限外链应无需任何手动开关自动按需回退公共中继');

    requestedUrls.length = 0;
    await assert.rejects(
      () => fetcher.fetchExternalAudioBlobWithFallback('https://example.com/music/private.mp3?my_secret_key=abc123'),
      /私有签名/,
      '携带自定义 secret/token 参数的外链即使在开关开启时也严禁发往第三方公共中继'
    );
    assert.equal(
      requestedUrls.some((u) => u.includes('codetabs.com') || u.includes('corsproxy.io') || u.includes('allorigins.win')),
      false,
      '携带自定义鉴权参数的外链绝不可泄露给第三方中继'
    );

    // 4) 核验宿主节点优先挂载于 document.body 下（而非 html 根节点直接平级）
    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: async () => ({ ok: false, status: 404, text: async () => '' })
    });
    await ctrl.init();
    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    assert.ok(hostEl, '应挂载插件 Shadow 宿主节点');
    assert.equal(hostEl.parentNode, env.document.body, 'Shadow 宿主必须优先挂载在 document.body 内以避免安卓 WebView 根合成层闪烁');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-37: v8.0.12 迷你条最右侧新增关闭按钮（排序契约、防误触展开弹窗、收起回悬浮球且不断歌）与全链路版本同步核验
// ============================================================================
test('T07-37: v8.0.12 迷你条最右侧关闭按钮一键收起（保持播放不断歌、防拖拽点击穿透误开弹窗、兼容隐藏悬浮球模式）与 8.0.12 版本一致性核验', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    // 1) 全链路版本与 48 运行时模块红线审计
    assert.ok(VERSION, '正式版 VERSION 必须有效定义');
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const rootDir = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), '..');
    const manifest = JSON.parse(fs.readFileSync(pathMod.join(rootDir, 'manifest.json'), 'utf-8'));
    const pkg = JSON.parse(fs.readFileSync(pathMod.join(rootDir, 'package.json'), 'utf-8'));
    assert.equal(manifest.version, VERSION, 'manifest.json 版本必须与 VERSION 一致');
    assert.equal(pkg.version, VERSION, 'package.json 版本必须与 VERSION 一致');

    const countJsFiles = (dir) => {
      let count = 0;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = pathMod.join(dir, ent.name);
        if (ent.isDirectory()) count += countJsFiles(full);
        else if (ent.isFile() && ent.name.endsWith('.js')) count += 1;
      }
      return count;
    };
    const runtimeModuleCount = 1 + countJsFiles(pathMod.join(rootDir, 'src'));
    assert.equal(runtimeModuleCount, 48, '运行时 ES 模块总数必须严格保持 48 个（禁止私自新增模块文件）');

    // 2) 启动控制器并加载一首正在播放的曲目，验证迷你条最右侧关闭按钮结构与交互
    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async (url) => {
      const clean = String(url).split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete') {
        return { ok: true, status: 200, json: async () => ({ path: '/user/files/ok' }), text: async () => 'ok' };
      }
      if (clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        url: String(url),
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0),
        blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
      };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, trackRepo, libraryService, playbackEngine, uiShell } = ctrl.__internal;
    await trackRepo.saveTrackMeta({
      id: 'trk_mini_close_1',
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: '星夜八音盒',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/starry_box.mp3',
      order: 0
    });
    await libraryService.reloadViewTracks();
    const trk = (await trackRepo.getAllTracks()).find((t) => t.id === 'trk_mini_close_1');
    await playbackEngine.playTrack(trk, '手动点播', { forceReplay: true });
    assert.equal(store.getState().isPlaying, true);

    // 展开迷你条（默认 showFloatingOrb: true）
    store.setState({ modalOpen: false, miniOpen: true }, 'test:open_mini');
    uiShell.refreshUI();
    const sr = uiShell.getShadowRoot();
    const miniBarEl = sr.querySelector('.minibar');
    const orbWrapEl = sr.querySelector('.orb-wrap');
    assert.equal(miniBarEl.style.display, 'flex', '开启 miniOpen 时迷你条应显示');
    assert.equal(orbWrapEl.style.display, 'none', '迷你条显示期间圆形悬浮球应隐藏');

    // 核验按钮顺序：关闭按钮必须位于迷你条最右侧（最后一个按钮及最后一个子元素）
    const miniBtns = Array.from(miniBarEl.querySelectorAll('button'));
    assert.deepEqual(
      miniBtns.map((b) => b.getAttribute('data-act')),
      ['prev-track', 'toggle-play', 'next-track', 'cycle-loop', 'close-mini'],
      '迷你条右侧按钮组顺序必须严格为 上一首 -> 播放/暂停 -> 下一首 -> 循环 -> 最右侧关闭按钮'
    );
    const closeBtn = miniBtns[miniBtns.length - 1];
    assert.equal(miniBarEl.children[miniBarEl.children.length - 1], closeBtn, '关闭按钮必须是 .minibar 最右侧末尾子节点');
    assert.equal(closeBtn.classList.contains('mini-close-btn'), true);

    // 模拟真实指针点击关闭按钮内部 SVG 图标节点：不得触发拖拽点击展开主页，必须直接收起迷你条并恢复悬浮球、音乐继续播放
    const innerSvg = closeBtn.querySelector('svg') || closeBtn;
    innerSvg.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 320, clientY: 500, bubbles: true, stopPropagation() {}, preventDefault() {} });
    innerSvg.dispatchEvent({ type: 'pointerup', button: 0, pointerId: 1, clientX: 320, clientY: 500, bubbles: true, stopPropagation() {}, preventDefault() {} });
    innerSvg.click();

    assert.equal(store.getState().miniOpen, false, '点击最右侧关闭按钮后 miniOpen 必须置为 false');
    assert.equal(store.getState().modalOpen, false, '点击关闭按钮严禁误触发 onTapWithoutMove 打开主页弹窗');
    assert.equal(miniBarEl.style.display, 'none', '迷你条必须立即隐藏');
    assert.notEqual(orbWrapEl.style.display, 'none', '开启悬浮球时收起迷你条应平滑退回显示圆形悬浮球');
    assert.equal(store.getState().isPlaying, true, '收起迷你条严禁中断正在播放的音乐');

    // 当用户关闭了悬浮球显示（showFloatingOrb: false）时，点击迷你条关闭按钮应彻底收起全部悬浮控件
    store.updateSettings({ showFloatingOrb: false });
    store.setState({ modalOpen: false, miniOpen: true }, 'test:reopen_mini');
    uiShell.refreshUI();
    assert.equal(miniBarEl.style.display, 'flex');
    closeBtn.click();
    assert.equal(store.getState().miniOpen, false);
    assert.equal(miniBarEl.style.display, 'none');
    assert.equal(orbWrapEl.style.display, 'none', 'showFloatingOrb=false 时关闭迷你条后悬浮球也应保持隐藏');
    assert.equal(store.getState().isPlaying, true);
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-38: v8.0.13 官方 GitHub 自动更新源切换为 T0Tear/st-apple-miao-musicbox 及旧源自动重定向核验
// ============================================================================
test('T07-38: v8.0.13 官方自动更新 GitHub 链接全链路切换为 https://github.com/T0Tear/st-apple-miao-musicbox（含 ZIP 检测、Git 检测与旧测试源平滑重定向）', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const EXPECTED_REPO = 'https://github.com/T0Tear/st-apple-miao-musicbox';
    assert.ok(VERSION, '正式版 VERSION 必须有效定义');

    const { BUILTIN_EXT_GITHUB_REPO_URL } = await import(`../src/core/constants.js?v=${VERSION}`);
    assert.equal(BUILTIN_EXT_GITHUB_REPO_URL, EXPECTED_REPO, '内置自动更新 GitHub 地址必须为 T0Tear 仓库');

    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const rootDir = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), '..');
    const manifest = JSON.parse(fs.readFileSync(pathMod.join(rootDir, 'manifest.json'), 'utf-8'));
    const pkg = JSON.parse(fs.readFileSync(pathMod.join(rootDir, 'package.json'), 'utf-8'));
    const readme = fs.readFileSync(pathMod.join(rootDir, 'README.md'), 'utf-8');

    assert.equal(manifest.version, VERSION);
    assert.equal(manifest.homePage, EXPECTED_REPO, 'manifest.json homePage 必须指向新 GitHub 仓库');
    assert.equal(pkg.version, VERSION);
    assert.equal(pkg.repository.url, `${EXPECTED_REPO}.git`, 'package.json repository.url 必须指向新 GitHub 仓库');
    assert.ok(readme.includes(EXPECTED_REPO), 'README.md 安装指南必须指向新 GitHub 仓库');
    assert.equal(readme.includes('nairufirst'), false, 'README.md 不得残留旧仓库链接');

    // 1) 验证纯本地 ZIP 安装检测自动请求 raw.githubusercontent.com/T0Tear/st-apple-miao-musicbox/.../manifest.json
    const hitUrls = [];
    let mode = 'zip';
    const mockFetch = async (url) => {
      const u = String(url);
      hitUrls.push(u);
      if (u === '/api/extensions/discover') {
        return { ok: true, status: 200, json: async () => [{ name: 'third-party/st-apple-miao-musicbox', type: 'local' }] };
      }
      if (u === '/api/extensions/version') {
        if (mode === 'zip') return { ok: false, status: 404 };
        if (mode === 'legacy_git') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              currentBranchName: 'main',
              currentCommitHash: '111aaaa',
              remoteCommitHash: '111aaaa',
              isUpToDate: true,
              remoteUrl: 'https://github.com/nairufirst/st-apple-miao-musicbox'
            })
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            currentBranchName: 'main',
            currentCommitHash: '222bbbb',
            remoteCommitHash: '333cccc',
            isUpToDate: false,
            remoteUrl: EXPECTED_REPO
          })
        };
      }
      if (u.includes('/manifest.json') && !u.startsWith('https://raw.githubusercontent.com/')) {
        return { ok: true, status: 200, json: async () => ({ version: VERSION }) };
      }
      if (u.startsWith('https://raw.githubusercontent.com/T0Tear/st-apple-miao-musicbox/')) {
        return { ok: true, status: 200, json: async () => ({ version: '8.1.0' }) };
      }
      return { ok: false, status: 404, text: async () => '' };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, extensionUpdater } = ctrl.__internal;
    await extensionUpdater.checkExtensionUpdate(true);
    assert.ok(
      hitUrls.some((u) => u.startsWith('https://raw.githubusercontent.com/T0Tear/st-apple-miao-musicbox/')),
      'ZIP 模式检测更新必须连接 T0Tear/st-apple-miao-musicbox 仓库'
    );
    assert.equal(store.getState().extUpdateStatus.remoteUrl, EXPECTED_REPO);
    assert.equal(store.getState().extUpdateStatus.hasUpdate, true);

    // 2) 验证早期装过旧测试源 git 的环境也能自动重定向至 T0Tear 新官方仓库检测而不请求旧源
    hitUrls.length = 0;
    mode = 'legacy_git';
    await extensionUpdater.checkExtensionUpdate(true);
    assert.equal(
      hitUrls.some((u) => u.includes('raw.githubusercontent.com/nairufirst/')),
      false,
      '检测到废弃旧 git 远程源时严禁再向旧仓库请求 manifest.json'
    );
    assert.ok(
      hitUrls.some((u) => u.startsWith('https://raw.githubusercontent.com/T0Tear/st-apple-miao-musicbox/')),
      '检测到旧远程源时应自动重定向查询 T0Tear 官方新仓库'
    );
    assert.equal(store.getState().extUpdateStatus.remoteUrl, EXPECTED_REPO);
    assert.equal(store.getState().extUpdateStatus.canApiUpdate, false, '旧源应引导跳转新官方仓库覆盖而非对旧 origin 执行 git pull');

    // 3) 验证从新仓库 T0Tear git 安装的用户正常支持酒馆一键 API 在线更新
    hitUrls.length = 0;
    mode = 'new_git';
    await extensionUpdater.checkExtensionUpdate(true);
    assert.equal(store.getState().extUpdateStatus.remoteUrl, EXPECTED_REPO);
    assert.equal(store.getState().extUpdateStatus.canApiUpdate, true, '新官方仓库 Git 安装用户应正常启用一键 API 在线更新');
    assert.equal(store.getState().extUpdateStatus.hasUpdate, true);
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-39: v8.0.14 移动端深度降温省电（playback 大缓冲/触屏 64MB 预算/手势休眠/流式单楼增量扫描/180s 播放统计合并）
//         与四项 P0 安全边界（随卡拦截私有签名 URL、Base64 音频魔数校验、内嵌音频首次确认前不写 user/files、TTS 外部监听卸载）
//         及默认设置核验（刷新自播/切卡自播默认开启 + 公共 CORS 中继默认关闭）
// ============================================================================
test('T07-39: v8.0.14 移动端降温省电与四项随卡安全边界（拦截随卡私有签名、Base64 魔数校验、未确认前不写 user/files、TTS 外部元素监听清理、公共中继默认关闭且自播默认开启）', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    assert.ok(/^1\.\d+\.\d+$/.test(VERSION), '正式发布版本号应为 1.x.y 语义化版本');

    // 1) 核验出厂默认设置契约：autoPlayOnStartup / autoPlayOnCharSwitch / requireFirstCardUrlConfirm 默认开启，且已移除 allowThirdPartyCorsRelay 手动门槛开关
    const { buildFactoryDefaultSettings, EMBED_VAR_KEY } = await import(`../src/core/constants.js?v=${VERSION}`);
    const defaults = buildFactoryDefaultSettings();
    assert.equal(defaults.autoPlayOnStartup, true, '进入或刷新自动播放必须保持默认开启');
    assert.equal(defaults.autoPlayOnCharSwitch, true, '切换角色卡自动播放必须保持默认开启');
    assert.equal(defaults.requireFirstCardUrlConfirm, true, '新角色卡首次配乐确认必须保持默认开启');
    assert.equal('allowThirdPartyCorsRelay' in defaults, false, '已移除手动中继开关，实现零门槛内部自动安全兜底');

    // 2) P0-1: 个人自用允许带私有预签名的白名单对象存储链接，但随卡打包与随卡解包（classifyCardShareAudioUrl）必须拦截
    const { isValidAudioUrl, classifyCardShareAudioUrl, inspectEmbeddedCardPack } = await import(
      `../src/security/url-policy-guard.js?v=${VERSION}`
    );
    const presignedR2Url = 'https://pub-1234567890abcdef.r2.dev/bgm/secret_ost.mp3?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef1234';
    assert.equal(isValidAudioUrl(presignedR2Url, false), true, '个人自用导入仍应允许播放带预签名的音频链接');
    const cardShareCls = classifyCardShareAudioUrl(presignedR2Url);
    assert.equal(cardShareCls.allowedNow, false, '随卡打包/解包必须拦截携带私有签名的链接防凭证随卡外泄');
    assert.equal(cardShareCls.tier, 'forbidden');
    assert.equal(cardShareCls.hasPrivateSignature, true);

    // 3) P0-2 & P0-3: Base64 伪造假音频（HTML/脚本伪装）被魔数校验拦截不写入 user/files/；真实内嵌 Base64 音频在首次手动确认前亦不得自动上传 user/files/
    const { looksLikeValidBase64AudioPayload } = await import(`../src/security/audio-content-validator.js?v=${VERSION}`);
    const { blobToBase64 } = await import(`../src/storage/tavern-disk-store.js?v=${VERSION}`);
    const fakeHtmlBytes = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>'.repeat(8));
    const fakeHtmlB64 = await blobToBase64(new Blob([fakeHtmlBytes], { type: 'text/html' }));
    const realMp3B64 = await blobToBase64(new Blob([makeValidMp3Bytes(512)], { type: 'audio/mpeg' }));

    assert.equal(looksLikeValidBase64AudioPayload(fakeHtmlB64), false, '伪装成 Base64 音频的 HTML/脚本载荷必须被头部魔数嗅探器拒绝');
    assert.equal(looksLikeValidBase64AudioPayload(realMp3B64), true, '合法 MP3 Base64 载荷应通过头部魔数嗅探器');

    const packInspect = inspectEmbeddedCardPack({
      tracks: [
        { title: '伪造脚本音轨', mood: 'default', mime: 'audio/mpeg', b64: fakeHtmlB64 },
        { title: '合法内嵌音轨', mood: 'default', mime: 'audio/mpeg', b64: realMp3B64 }
      ]
    });
    assert.equal(packInspect.validStructure, true);
    assert.equal(packInspect.localCount, 1, '静态扫描应仅统计通过魔数校验的真实内嵌音频');
    assert.equal(packInspect.blockedB64Count, 1, '静态扫描应准确标记伪造 Base64 项');

    const uploadedServerFiles = [];
    const mockFetch = async (url, init) => {
      const clean = String(url).split('?')[0];
      if (clean === '/api/files/upload') {
        const bodyObj = init && init.body ? JSON.parse(init.body) : {};
        if (bodyObj.name && !String(bodyObj.name).endsWith('.json')) {
          uploadedServerFiles.push(bodyObj.name);
        }
        return { ok: true, status: 200, json: async () => ({ path: `/user/files/${bodyObj.name || 'ok'}` }), text: async () => 'ok' };
      }
      if (clean === '/api/files/delete') {
        return { ok: true, status: 200, text: async () => 'ok' };
      }
      if (clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      const mp3 = makeValidMp3Bytes(512);
      return {
        ok: true,
        status: 200,
        url: String(url),
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3.byteLength)) },
        arrayBuffer: async () => mp3.buffer.slice(0),
        blob: async () => new Blob([mp3], { type: 'audio/mpeg' })
      };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    const charLocalCard = { key: 'char::local_only_card.png', name: '内嵌测试角色', avatar: 'local_only_card.png', isCharacter: true };
    env.stContext.characters = [
      {
        name: '内嵌测试角色',
        avatar: 'local_only_card.png',
        data: {
          extensions: {
            [EMBED_VAR_KEY]: {
              format: 'ST_BGM_STUDIO_PACK',
              packId: 'pack_local_confirm_and_magic_test',
              tracks: [
                { title: '伪造HTML音频', mood: 'default', mime: 'audio/mpeg', b64: fakeHtmlB64 },
                { title: '真内嵌主题曲', mood: 'default', mime: 'audio/mpeg', b64: realMp3B64 }
              ]
            }
          }
        }
      }
    ];
    env.stContext.characterId = 0;
    env.stContext.this_chid = 0;

    let capturedAudioCtxOptions = null;
    const OrigMockAudioCtx = env.window.AudioContext;
    class SpyLatencyAudioContext extends OrigMockAudioCtx {
      constructor(opts) {
        super(opts);
        capturedAudioCtxOptions = opts || null;
      }
    }
    env.window.AudioContext = SpyLatencyAudioContext;
    globalThis.AudioContext = SpyLatencyAudioContext;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, cardBundleService, trackRepo, playbackEngine } = ctrl.__internal;
    // 默认开启首次确认时：首次进纯内嵌音频新角色卡也必须停在 pending 待确认态，不得自动往 user/files/ 上传任何文件！
    assert.equal(uploadedServerFiles.length, 0, '用户点击确认前不得自动把随卡内嵌 Base64 音频上传至酒馆 user/files/');
    assert.equal(store.getState().pendingCardPackConsent && store.getState().pendingCardPackConsent.status, 'pending');

    // 用户点击确认载入后：真实 MP3 成功落盘 user/files/，伪造 HTML Base64 被魔数拦截不落盘！
    const approveRes = await cardBundleService.checkAndUnpackEmbedded(charLocalCard, { action: 'approve' });
    assert.equal(approveRes.unpacked, true);
    assert.equal(uploadedServerFiles.length, 1, '仅通过魔数校验的 1 首真实音频允许上传至 user/files/，伪造 Base64 必须被拦截');
    const savedCharTracks = await trackRepo.getTracksByChar(charLocalCard.key, charLocalCard.name);
    assert.equal(savedCharTracks.length, 1);
    assert.equal(savedCharTracks[0].title, '真内嵌主题曲');

    // 4) 验证移动端降温优化：AudioContext 采用 { latencyHint: 'playback' } 省电缓冲模式，且播放态下全局捕获手势监听自动休眠
    await playbackEngine.playTrack(savedCharTracks[0], '手动点播', { forceReplay: true });
    assert.deepEqual(capturedAudioCtxOptions, { latencyHint: 'playback' }, 'AudioContext 必须以 latencyHint: playback 省电大缓冲模式创建');
    assert.equal(
      env.document._listeners.has('keydown::true'),
      false,
      'WebAudio 正常解锁播放后必须自动卸下全局 keydown/touch 捕获监听，避免在酒馆打字滑动时持续触发空转回调'
    );

    // 5) P0-4: 验证 TTS 外部媒体元素监听器在 destroy() 时完整卸载并清除 __stBgmHooked 标记
    const extTtsAudio = env.document.createElement('audio');
    extTtsAudio.volume = 1;
    extTtsAudio.muted = false;
    extTtsAudio.paused = false;
    const ttsMonitor = createTtsDuckingMonitor({
      store,
      applyVolumeToDecks: () => {},
      onSpeakingChanged: () => {}
    });
    ttsMonitor.mount();
    ttsMonitor.registerExternalMediaElement(extTtsAudio);
    assert.equal(extTtsAudio.__stBgmHooked, true);
    assert.ok(extTtsAudio.totalListenerCount() >= 5, '挂载期间外部 TTS 媒体元素应绑定状态监听');
    ttsMonitor.destroy();
    assert.equal(extTtsAudio.totalListenerCount(), 0, 'destroy() 后外部 TTS 媒体元素上的监听器必须清理归零');
    assert.equal(extTtsAudio.__stBgmHooked, undefined, 'destroy() 后应清除外部元素上的 __stBgmHooked 属性');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// T07-40: 正式版版本号全链路一致性 + 在线更新 20 秒超时自动解锁并展示 Termux 排查与 GitHub 下载兜底按钮
test('T07-40: 正式版版本号全链路一致性 + 在线更新超时自动解锁并展示 Termux 排查与 GitHub 下载兜底按钮', async () => {
  assert.equal(VERSION, '1.1.1');
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const manifestRaw = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf-8'));
  const pkgRaw = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
  assert.equal(manifestRaw.version, VERSION, 'manifest.json 版本号必须与 VERSION 一致');
  assert.equal(pkgRaw.version, VERSION, 'package.json 版本号必须与 VERSION 一致');

  const env = installMockBrowserEnv();
  try {
    const { createAppStore } = await import(`../src/core/store.js?v=${VERSION}`);
    const { createExtensionUpdater } = await import(`../src/integrations/extension-updater.js?v=${VERSION}`);
    const { renderSettingsTabDom } = await import(`../src/ui/views/settings-view.js?v=${VERSION}`);

    const store = createAppStore();
    store.setState({
      extUpdateStatus: {
        checking: false,
        updating: false,
        isGitRepo: true,
        canApiUpdate: true,
        hasUpdate: true,
        updatedNeedReload: false,
        extensionName: 'st-apple-miao-musicbox',
        isGlobal: false,
        remoteVersion: '1.0.5',
        remoteUrl: 'https://github.com/T0Tear/st-apple-miao-musicbox',
        statusType: 'update_available',
        message: '发现新版'
      }
    }, 'test:setup_upd');

    let abortedDuringUpdate = false;
    const hangingFetch = async (url, init = {}) => {
      const clean = String(url).split('?')[0];
      if (clean === '/api/extensions/discover') {
        return { ok: true, status: 200, json: async () => [{ name: 'third-party/st-apple-miao-musicbox', type: 'local' }] };
      }
      if (clean === '/api/extensions/update') {
        return new Promise((_, reject) => {
          if (init.signal) {
            init.signal.addEventListener('abort', () => {
              abortedDuringUpdate = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }
        });
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const notifications = [];
    const updater = createExtensionUpdater({
      store,
      audioFetcher: null,
      notify: (msg, lvl) => notifications.push({ msg, lvl }),
      scriptMetaUrl: 'http://127.0.0.1:8000/scripts/extensions/third-party/st-apple-miao-musicbox/src/integrations/extension-updater.js',
      fetchFn: hangingFetch,
      updateTimeoutMs: 60
    });

    await updater.performExtensionManualUpdate();
    const stAfter = store.getState();
    assert.equal(abortedDuringUpdate, true, '更新请求超时后必须主动 abort 挂起请求');
    assert.equal(stAfter.extUpdateStatus.updating, false, '超时后必须解除 updating 锁定，不能一直卡在正在更新');
    assert.equal(stAfter.extUpdateStatus.hasUpdate, true, '超时后应保留重试更新入口');
    assert.equal(stAfter.extUpdateStatus.showGitHubFallback, true, '超时后应开启 GitHub 兜底下载按钮');
    assert.equal(stAfter.extUpdateStatus.statusType, 'error');
    assert.match(stAfter.extUpdateStatus.message, /Termux|代理/, '超时提示应明确给出 Termux/代理排查建议');
    assert.ok(notifications.some((n) => n.lvl === 'warning'), '超时应给出 warning 级别通知');

    const sections = renderSettingsTabDom({ state: Object.assign({}, stAfter, { expandedSettingSecs: { ext_update: true } }) });
    const hasFallbackBtn = (node) => {
      if (!node || typeof node !== 'object') return false;
      if (node.dataset && node.dataset.act === 'open-ext-github-repo') return true;
      if (node.attrs && node.attrs['data-act'] === 'open-ext-github-repo') return true;
      return Array.isArray(node.children) && node.children.some(hasFallbackBtn);
    };
    assert.equal(sections.some(hasFallbackBtn), true, '超时后设置页应渲染 GitHub 兜底下载按钮');
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// T07-41: 切歌音画一致与音轨对齐校验：播全局歌后新卡导入失败 URL 点播，严禁旧音轨残留续播或假播放
// ============================================================================
test('T07-41: v1.0.0 全局兜底播放时新卡导入外链点播，禁止 activeDeck 残留旧曲音轨并确保 togglePlayPause/列表点击校验 trackId', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const fs = await import('node:fs');
    const pathMod = await import('node:path');
    const rootDir = pathMod.resolve(pathMod.dirname(new URL(import.meta.url).pathname), '..');
    const shadowSrc = fs.readFileSync(pathMod.join(rootDir, 'src/ui/shell/shadow-host.js'), 'utf-8');
    assert.equal(
      shadowSrc.includes('activeDeck.trackId === trk.id'),
      true,
      'shadow-host 点击歌名分支必须校验 activeDeck.trackId === trk.id 才允许走 togglePlayPause'
    );

    const mp3Bytes = makeValidMp3Bytes(512);
    let failNewUrl = false;
    const newBadUrl = 'https://videotourl.com/audio/1793475882120-d019671a-832e-4d7e-ab3b-5ab73847c445.mp3';
    const mockFetch = async (url) => {
      const clean = String(url).split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete') {
        return { ok: true, status: 200, json: async () => ({ path: '/user/files/ok' }), text: async () => 'ok' };
      }
      if (clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      if (failNewUrl && clean === newBadUrl) {
        throw new TypeError('Failed to fetch (CORS)');
      }
      return {
        ok: true,
        status: 200,
        url: String(url),
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0),
        blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
      };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;
    env.stContext.characters = [{ name: '新角色卡', avatar: 'new_card.png', data: { extensions: {} } }];
    env.stContext.characterId = 0;
    env.stContext.this_chid = 0;

    // 拦截 Audio 模拟外链直连播放失败（与真机源站不可播一致）
    const BaseAudio = env.window.Audio;
    env.window.Audio = class MockGuardedAudio extends BaseAudio {
      play() {
        if (failNewUrl && this.src === newBadUrl) {
          this.error = { code: 4 };
          return Promise.reject(new Error('MEDIA_ERR_SRC_NOT_SUPPORTED'));
        }
        return super.play();
      }
    };
    globalThis.Audio = env.window.Audio;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, trackRepo, libraryService, playbackEngine } = ctrl.__internal;
    await trackRepo.saveTrackMeta({
      id: 'trk_global_old',
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: '全局旧歌',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/global_old.mp3',
      order: 0
    });
    await libraryService.reloadViewTracks();

    const oldTrack = (store.getState().allTracksCache || []).find((t) => t.id === 'trk_global_old');
    assert.ok(oldTrack, '应存在全局旧歌');

    // 1) 新卡无歌，兜底播放全局旧歌
    await playbackEngine.playTrack(oldTrack, '手动点播', { forceReplay: true });
    assert.equal(store.getState().currentTrack?.id, 'trk_global_old');
    assert.equal(playbackEngine.getActiveDeck().trackId, 'trk_global_old');

    // 2) 在新卡导入新外链歌曲并开启失败模拟，手动点播新歌
    await libraryService.addExternalUrlTracks(newBadUrl, '新导入测试曲', 'default');
    const newTrack = (store.getState().allTracksCache || []).find((t) => t.url === newBadUrl);
    assert.ok(newTrack, '新卡曲库应成功导入新歌');

    failNewUrl = true;
    await playbackEngine.playTrack(newTrack, '手动点播', { forceReplay: true });

    const deckAfterFail = playbackEngine.getActiveDeck();
    assert.notEqual(
      deckAfterFail.trackId,
      'trk_global_old',
      '手动点播新歌后绝不允许 activeDeck 仍残留旧全局歌曲的 trackId'
    );
    assert.equal(
      deckAfterFail.hasLoadedSource() && !deckAfterFail.isPaused() && deckAfterFail.trackId === 'trk_global_old',
      false,
      '旧全局歌曲绝不能在后台继续发声或处于可续播态'
    );

    // 3) 即使强制构造音轨错位态（store.currentTrack=newTrack 但 activeDeck.trackId=oldTrack），togglePlayPause 也严禁续播旧歌
    store.setState({ currentTrack: newTrack, isPlaying: false }, 'test:split_brain');
    await playbackEngine.playTrack(oldTrack, '手动点播', { forceReplay: true });
    await playbackEngine.togglePlayPause();
    store.setState({ currentTrack: newTrack, isPlaying: false }, 'test:force_mismatch');

    await playbackEngine.togglePlayPause();
    const deckAfterToggle = playbackEngine.getActiveDeck();
    const curAfterToggle = store.getState().currentTrack;
    assert.equal(
      !deckAfterToggle.trackId || (curAfterToggle && deckAfterToggle.trackId === curAfterToggle.id),
      true,
      `trackId 不一致时调用 togglePlayPause 必须保持音轨与 currentTrack 严格一致，严禁音画错位续播: deck=${deckAfterToggle.trackId} cur=${curAfterToggle?.id} isPlaying=${store.getState().isPlaying} hasLoaded=${deckAfterToggle.hasLoadedSource()}`
    );
  } finally {
    if (ctrl && typeof ctrl.destroy === 'function') ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-42: 创作者署名「苹果糖&喵喵」、检测更新隐藏 Git 提交哈希短码及全模块 ?v=VERSION 一致性
// ============================================================================
test('T07-42: 创作者署名更新为苹果糖、检测更新界面隐藏 Git 提交哈希短码且全模块 ?v=VERSION 严格同步', async () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const manifestRaw = JSON.parse(fs.readFileSync(path.join(repoRoot, 'manifest.json'), 'utf-8'));
  const pkgRaw = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
  assert.equal(VERSION, '1.1.1');
  assert.equal(manifestRaw.version, VERSION);
  assert.equal(pkgRaw.version, VERSION);

  // 校验所有运行时 JS 模块中带 ?v= 的静态导入均严格等于当前 VERSION，防止浏览器命中旧版 ES 模块缓存
  const checkJsDir = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name !== 'node_modules') checkJsDir(full);
      } else if (ent.isFile() && ent.name.endsWith('.js')) {
        const src = fs.readFileSync(full, 'utf-8');
        const matches = src.match(/\.js\?v=([0-9A-Za-z._-]+)/g) || [];
        for (const m of matches) {
          assert.equal(m, `.js?v=${VERSION}`, `${path.relative(repoRoot, full)} 存在未同步的模块版本后缀: ${m}`);
        }
      }
    }
  };
  checkJsDir(path.join(repoRoot, 'src'));
  const entryMatches = fs.readFileSync(path.join(repoRoot, 'index.js'), 'utf-8').match(/\.js\?v=([0-9A-Za-z._-]+)/g) || [];
  for (const m of entryMatches) {
    assert.equal(m, `.js?v=${VERSION}`, `index.js 存在未同步的模块版本后缀: ${m}`);
  }

  // 校验检测更新在 Git 已最新与发现新版两种状态下均隐藏 commit hash（如 69c3e21），同时保留内部 commit 比对能力
  const env = installMockBrowserEnv();
  try {
    const { createAppStore } = await import(`../src/core/store.js?v=${VERSION}`);
    const { createExtensionUpdater } = await import(`../src/integrations/extension-updater.js?v=${VERSION}`);
    const store = createAppStore();

    let remoteHash = '69c3e21abcdef';
    let isUpToDate = true;
    let remoteManifestVersion = VERSION;

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('/api/extensions/discover')) {
        return { ok: true, status: 200, json: async () => [{ name: 'third-party/st-apple-miao-musicbox', type: 'local' }] };
      }
      if (u.startsWith('/api/extensions/version')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            currentBranchName: 'main',
            currentCommitHash: '69c3e21abcdef',
            remoteCommitHash: remoteHash,
            isUpToDate,
            remoteUrl: 'https://github.com/T0Tear/st-apple-miao-musicbox'
          })
        };
      }
      if (u.includes('/manifest.json') && !u.startsWith('https://raw.githubusercontent.com/')) {
        return { ok: true, status: 200, json: async () => ({ version: VERSION }) };
      }
      return { ok: false, status: 404 };
    };

    const mockAudioFetcher = {
      fetchWithTimeout: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ version: remoteManifestVersion })
      })
    };

    const updater = createExtensionUpdater({
      store,
      audioFetcher: mockAudioFetcher,
      notify: () => {},
      scriptMetaUrl: 'http://127.0.0.1:8000/scripts/extensions/third-party/st-apple-miao-musicbox/src/integrations/extension-updater.js',
      fetchFn: mockFetch
    });

    await updater.checkExtensionUpdate(true);
    const stUpToDate = store.getState().extUpdateStatus;
    assert.equal(stUpToDate.hasUpdate, false);
    assert.equal(stUpToDate.localCommit, '69c3e21', '底层状态仍保留 localCommit 供内部比对');
    assert.equal(stUpToDate.message, `✅ 当前已是最新版本 v${VERSION}`, '界面文案应简洁展示版本号且隐藏括号内的 Git 提交哈希');
    assert.equal(stUpToDate.message.includes('69c3e21'), false, '检测更新状态栏不得再显示提交哈希 69c3e21');

    // 模拟远端有新提交且版本号升为 1.0.2：可正常检出更新，且提示文案同样不暴露远端哈希
    remoteHash = '98f7a12bcdef0';
    isUpToDate = false;
    remoteManifestVersion = '1.0.5';
    await updater.checkExtensionUpdate(true);
    const stHasUpd = store.getState().extUpdateStatus;
    assert.equal(stHasUpd.hasUpdate, true);
    assert.equal(stHasUpd.message.includes('v1.0.5'), true);
    assert.equal(stHasUpd.message.includes('98f7a12'), false, '新版本提示文案同样隐藏提交哈希');
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// T07-43: v1.0.2 个人导入跨域受限外链（Https://videotourl.com/audio/*.mp3）在开启/关闭公共中继下均无缝回退原生 <audio> 流式播放，且随卡/SSRF 安全边界严格隔离
// ============================================================================
test('T07-43: v1.0.2 个人导入 Https://videotourl.com 外链在公共中继开启但被 Cloudflare 403 拦截时仍无缝回退原生 <audio> 播放，且严格拦截随卡非白名单与不安全重定向', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const { normalizeAudioUrl } = await import(`../src/security/url-normalizer.js?v=${VERSION}`);
    const rawUserInput = 'Https://videotourl.com/audio/1793787201568-fca12140-58ca-4925-80ab-7d2d6f7d9f3d.mp3';
    const canonicalUrl = 'https://videotourl.com/audio/1793787201568-fca12140-58ca-4925-80ab-7d2d6f7d9f3d.mp3';
    assert.equal(normalizeAudioUrl(rawUserInput), canonicalUrl, '大写 Https:// 协议头应自动规范化为小写 https://');

    let fetchHitCountForVideoToUrl = 0;
    const mockFetch = async (url) => {
      const u = String(url);
      const clean = u.split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      if (u.includes('evil-redirect.example.com')) {
        return {
          ok: true,
          status: 200,
          url: 'http://127.0.0.1:8000/secret',
          headers: { get: () => 'audio/mpeg' },
          arrayBuffer: async () => makeValidMp3Bytes(256).buffer
        };
      }
      if (u.includes('videotourl.com') || u.includes(encodeURIComponent('videotourl.com'))) {
        fetchHitCountForVideoToUrl++;
        if (u.startsWith('https://videotourl.com/')) {
          throw new TypeError('Failed to fetch (CORS)');
        }
        return {
          ok: false,
          status: 403,
          headers: { get: () => 'text/html' },
          text: async () => 'Cloudflare Challenge'
        };
      }
      return { ok: false, status: 404 };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, trackRepo, libraryService, playbackEngine } = ctrl.__internal;
    playbackEngine.tryResumeSharedAudioContext();

    // 1) 用户导入大写 Https://videotourl.com/...mp3 并点击播放 -> Stage 1/2/3 全部失败后，无缝回退原生 HTML5 <audio> 播放
    const addedCount = await libraryService.addExternalUrlTracks(rawUserInput, '测试VideoToUrl外链', 'default');
    assert.equal(addedCount, 1, '个人导入 videotourl.com 直链应成功');
    const vTrack = (store.getState().allTracksCache || []).find((t) => t.url === canonicalUrl);
    assert.ok(vTrack, '导入后曲目 URL 应已规范化为小写 https://');

    await playbackEngine.playTrack(vTrack, '手动点播', { forceReplay: true });
    const deck1 = playbackEngine.getActiveDeck();
    assert.equal(store.getState().isPlaying, true, '开启公共中继但中继被 Cloudflare 拦截时，个人外链必须回退原生 <audio> 正常播放');
    assert.equal(deck1.mode, 'html5', '应进入 html5 原生流式播放模式');
    assert.equal(deck1.trackId, vTrack.id);
    assert.equal(deck1.audio.referrerPolicy, 'no-referrer', '原生 <audio> 必须保持 no-referrer 隐私保护');

    // 2) 同一会话内再次重播该曲目：命中 sessionCorsStreamOnlyUrls 快速通道，0 次重复 fetch 请求秒开
    const prevHits = fetchHitCountForVideoToUrl;
    await playbackEngine.playTrack(vTrack, '单曲循环', { forceReplay: true, _forceFreshLoad: true });
    assert.equal(store.getState().isPlaying, true);
    assert.equal(fetchHitCountForVideoToUrl, prevHits, '同会话复播应 0ms 直达流式，不再重复请求失败的 fetch 与中继');

    // 3) 安全红线 A：若某外链重定向到内网 127.0.0.1（SSRF 致命安全拦截），严禁回退到原生 <audio>
    await trackRepo.saveTrackMeta({
      id: 'trk_ssrf_redirect',
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: '恶意重定向曲目',
      originType: 'url',
      sourceType: 'url',
      url: 'https://evil-redirect.example.com/trap.mp3',
      order: 1
    });
    await libraryService.reloadViewTracks();
    const evilTrack = (store.getState().allTracksCache || []).find((t) => t.id === 'trk_ssrf_redirect');
    await playbackEngine.playTrack(evilTrack, '手动点播', { forceReplay: true });
    assert.notEqual(
      playbackEngine.getActiveDeck().trackId,
      'trk_ssrf_redirect',
      '触发 SSRF 重定向安全拦截的外链绝不允许回退到原生 <audio>'
    );

    // 4) 安全红线 B：来自陌生角色卡随卡解包的外链（fromEmbeddedCard: true）若非白名单，严禁借原生 <audio> 绕过白名单
    await trackRepo.saveTrackMeta({
      id: 'trk_stranger_card_untrusted',
      charKey: '__GLOBAL__',
      charName: '全局音乐：通用',
      title: '陌生随卡非白名单外链',
      originType: 'url',
      sourceType: 'url',
      fromEmbeddedCard: true,
      url: 'https://videotourl.com/audio/1799999999999-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.mp3',
      order: 2
    });
    await libraryService.reloadViewTracks();
    const strangerTrack = (store.getState().allTracksCache || []).find((t) => t.id === 'trk_stranger_card_untrusted');
    await playbackEngine.playTrack(strangerTrack, '授权载入随卡配乐', { forceReplay: true });
    assert.notEqual(
      playbackEngine.getActiveDeck().trackId,
      'trk_stranger_card_untrusted',
      '随卡内嵌外链（fromEmbeddedCard: true）必须严格受 23 类白名单约束，绝不绕过进入原生 <audio>'
    );
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-44: v1.0.3 移除「允许借道第三方公共跨域中继」手动开关门槛，验证随卡网易云开箱即播 + 私有签名硬锁隔离 + 设置页无残留
// ============================================================================
test('T07-44: v1.0.3 移除手动跨域中继开关后设置页零残留、随卡网易云外链零配置开箱即播且含私有签名链接依旧严格禁止外发', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    assert.equal(VERSION, '1.1.1');
    const { sanitizePlayerSettings } = await import(`../src/storage/settings-repository.js?v=${VERSION}`);
    // 即使旧版存档里曾带有 allowThirdPartyCorsRelay: false，清洗后也不再保留该废弃阻塞字段
    const cleaned = sanitizePlayerSettings({ allowThirdPartyCorsRelay: false, volume: 0.5 });
    assert.equal('allowThirdPartyCorsRelay' in cleaned, false, '旧存档中的 allowThirdPartyCorsRelay 应被干净剥离，不再阻塞中继兜底');

    const mp3Bytes = makeValidMp3Bytes(512);
    const hitUrls = [];
    const mockFetch = async (url) => {
      const u = String(url);
      hitUrls.push(u);
      const clean = u.split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      // 模拟随卡网易云音乐外链：直连与 /proxy/ 均跨域失败，唯有内部自动按需中继返回合法 MP3
      if (u.includes('injahow.cn') || u.includes('codetabs.com') || u.includes('corsproxy.io') || u.includes('allorigins.win')) {
        const exactAb = mp3Bytes.buffer.slice(mp3Bytes.byteOffset, mp3Bytes.byteOffset + mp3Bytes.byteLength);
        return {
          ok: true,
          status: 200,
          url: u,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
          arrayBuffer: async () => exactAb,
          blob: async () => new Blob([exactAb], { type: 'audio/mpeg' })
        };
      }
      if (u.includes('music.163.com') || u.startsWith('/proxy/')) {
        return { ok: false, status: 403, headers: { get: () => 'text/plain' } };
      }
      if (u.includes('private-bucket.s3.amazonaws.com')) {
        throw new TypeError('Failed to fetch (CORS)');
      }
      return { ok: false, status: 404 };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();
    await new Promise((r) => setTimeout(r, 60));

    const { store, trackRepo, libraryService, playbackEngine, audioFetcher, uiShell } = ctrl.__internal;

    // 1) 新手玩家零配置直接播放随卡分享的网易云音乐外链 -> 内部自动按需走中继并经魔数核验后成功播放！
    await trackRepo.saveTrackMeta({
      id: 'trk_card_netease_auto',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '随卡网易云配乐',
      originType: 'url',
      sourceType: 'url',
      fromEmbeddedCard: true,
      url: 'https://music.163.com/song/media/outer/url?id=1901371647.mp3',
      order: 0
    });
    await libraryService.reloadViewTracks();
    const neTrack = (store.getState().allTracksCache || []).find((t) => t.id === 'trk_card_netease_auto');
    await playbackEngine.playTrack(neTrack, '授权载入随卡配乐', { forceReplay: true });
    assert.equal(store.getState().isPlaying, true, '无需任何手动开关，随卡网易云外链应开箱即用自动播放成功');
    assert.equal(store.getState().currentTrack?.id, 'trk_card_netease_auto');

    // 2) 检查设置页 UI：展开全部设置分区，确认界面上已彻底移除「允许借道第三方公共跨域中继」开关
    ctrl.openModal('plot');
    store.setState({
      expandedSettingSecs: { appearance: true, playback: true, tts: true, plot: true, author: true, factory_reset: true, ext_update: true, ext_disclaimer: true }
    });
    uiShell.refreshUI({ forceFullBody: true });
    const sr = uiShell.getShadowRoot();
    const settingsFullText = sr.querySelector('[data-region="body"]').textContent;
    assert.equal(settingsFullText.includes('允许借道第三方公共跨域中继'), false, '设置页与免责声明中不应再出现手动中继开关文案');
    assert.equal(sr.querySelector('[data-skey="allowThirdPartyCorsRelay"]'), null, 'DOM 中不应再渲染 allowThirdPartyCorsRelay 开关控件');

    // 3) 安全红线复核：带私有预签名 Token 的链接依然被底层隐私锁死死拦住，0 次发往第三方公共中继！
    hitUrls.length = 0;
    await assert.rejects(
      () => audioFetcher.fetchExternalAudioBlobWithFallback('https://private-bucket.s3.amazonaws.com/bgm.mp3?X-Amz-Signature=secret999'),
      /私有签名/
    );
    assert.equal(
      hitUrls.some((u) => u.includes('codetabs.com') || u.includes('corsproxy.io') || u.includes('allorigins.win')),
      false,
      '移除手动开关后，带私有签名/Token 的链接依然严禁发往任何第三方公共中继'
    );
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-45: v1.0.4 URL 导入成功后重新打开导入栏必须清空上次曲名与链接（失败时保留草稿），且全量 48 模块严格遵守六层单向依赖架构
// ============================================================================
test('T07-45: v1.0.4 URL 导入成功后再次点开导入抽屉曲名与链接栏均已清空，且全项目 48 模块严格符合 ARCHITECTURE.md 六层单向层级顺序', async () => {
  // 1) 严格核验 ARCHITECTURE.md 六层单向依赖图（高层仅可导入同层无环或更底层模块，绝无反向跨层导入、零第三方依赖、48 运行时模块）
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const pkgRaw = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'));
  assert.equal(Boolean(pkgRaw.dependencies && Object.keys(pkgRaw.dependencies).length), false, '运行时必须保持零第三方 npm 依赖');

  const getLayerRank = (relPath) => {
    const norm = relPath.replace(/\\/g, '/');
    if (norm === 'index.js') return 8;                    // Layer 6: Composition Root
    if (norm.startsWith('src/ui/')) return 7;             // Layer 5: UI Presentation
    if (norm.startsWith('src/integrations/')) return 6;   // Layer 4: Host Integrations
    if (norm.startsWith('src/domain/')) return 5;         // Layer 3B: Domain Services
    if (norm.startsWith('src/audio/')) return 4;          // Layer 3A: Audio Engine
    if (norm.startsWith('src/storage/')) return 3;        // Layer 2B: Storage
    if (norm.startsWith('src/security/')) return 2;       // Layer 2A: Security
    if (norm.startsWith('src/core/')) return 1;           // Layer 1: Core
    throw new Error(`未知架构层级文件: ${norm}`);
  };

  const runtimeFiles = [path.join(repoRoot, 'index.js')];
  const collectSrc = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) collectSrc(full);
      else if (ent.isFile() && ent.name.endsWith('.js')) runtimeFiles.push(full);
    }
  };
  collectSrc(path.join(repoRoot, 'src'));
  assert.equal(runtimeFiles.length, 48, '运行时 ES 模块总数必须严格保持 48 个');

  for (const file of runtimeFiles) {
    const relFrom = path.relative(repoRoot, file).replace(/\\/g, '/');
    const rankFrom = getLayerRank(relFrom);
    const code = fs.readFileSync(file, 'utf-8');
    const importRe = /\bfrom\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(code)) !== null) {
      const rawSpec = m[1];
      assert.ok(rawSpec.startsWith('.'), `${relFrom} 禁止导入非相对路径第三方包: ${rawSpec}`);
      const cleanSpec = rawSpec.split('?')[0];
      assert.ok(cleanSpec.endsWith('.js'), `${relFrom} 导入必须显式携带 .js 扩展名: ${rawSpec}`);
      const resolvedTarget = path.resolve(path.dirname(file), cleanSpec);
      const relTo = path.relative(repoRoot, resolvedTarget).replace(/\\/g, '/');
      const rankTo = getLayerRank(relTo);
      assert.ok(
        rankFrom >= rankTo,
        `检测到违反 ARCHITECTURE.md 六层单向依赖的反向跨层导入: ${relFrom} (rank ${rankFrom}) -> ${relTo} (rank ${rankTo})`
      );
    }
  }

  // 2) 真实 UI 交互验证：打开曲库「URL导入」-> 填写歌名与链接 -> 点击确认导入 -> 导入成功自动收起 -> 再次点击「URL导入」时歌名与链接栏均必须为空！
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async (url) => {
      const clean = String(url).split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      return {
        ok: true,
        status: 200,
        url: String(url),
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0),
        blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
      };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, uiShell } = ctrl.__internal;
    ctrl.openModal('library');
    const sr = uiShell.getShadowRoot();

    // 2a) 先打开 URL 导入抽屉，填入无效文本点击确认导入 -> 导入失败时应保留已填内容方便用户修改
    sr.querySelector('[data-act="open-url-drawer"]').click();
    let titleInput = sr.querySelector('[data-role="url-draft-title"]');
    let urlTextarea = sr.querySelector('[data-role="url-draft-text"]');
    assert.ok(titleInput && urlTextarea, '应渲染 URL 导入曲名框与链接框');

    titleInput.value = '填错链接的歌';
    titleInput.dispatchEvent({ type: 'input', bubbles: true });
    urlTextarea.value = 'not_a_valid_url_at_all';
    urlTextarea.dispatchEvent({ type: 'input', bubbles: true });

    sr.querySelector('[data-act="confirm-add-url"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.getState().urlDrawerOpen, true, '链接无效导入未成功时抽屉保持展开');
    assert.equal(sr.querySelector('[data-role="url-draft-title"]').value, '填错链接的歌', '导入未成功时保留用户已填曲名');

    // 2b) 修正为合法 URL 并点击确认导入 -> 导入成功后收起抽屉，再次点开「URL导入」时，歌名和链接栏必须彻底清空！
    titleInput = sr.querySelector('[data-role="url-draft-title"]');
    urlTextarea = sr.querySelector('[data-role="url-draft-text"]');
    titleInput.value = '星夜圆舞曲';
    titleInput.dispatchEvent({ type: 'input', bubbles: true });
    urlTextarea.value = 'https://files.catbox.moe/starlight_waltz.mp3';
    urlTextarea.dispatchEvent({ type: 'input', bubbles: true });

    sr.querySelector('[data-act="confirm-add-url"]').click();
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(store.getState().urlDrawerOpen, false, '导入成功后自动关闭 URL 导入抽屉');
    assert.equal(store.getState().urlDraftTitle, '', '导入成功后 store 中的 urlDraftTitle 必须清空，绝不能被旧 DOM 反向覆写');
    assert.equal(store.getState().urlDraftText, '', '导入成功后 store 中的 urlDraftText 必须清空，绝不能被旧 DOM 反向覆写');

    // 用户再次点开「URL导入」按钮
    sr.querySelector('[data-act="open-url-drawer"]').click();
    const reopenedTitleInput = sr.querySelector('[data-role="url-draft-title"]');
    const reopenedUrlTextarea = sr.querySelector('[data-role="url-draft-text"]');
    assert.ok(reopenedTitleInput && reopenedUrlTextarea, '再次点开 URL 导入抽屉应正常渲染输入框');
    assert.equal(reopenedTitleInput.value, '', '再次点开 URL 导入抽屉时，歌曲名输入框必须为空');
    assert.equal(reopenedUrlTextarea.value, '', '再次点开 URL 导入抽屉时，URL 链接输入框必须为空');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-46: v1.0.5 全量自检 4 项修复回归（播放中编辑更换 URL 立即加载新音频 + 流式会话记忆联动清理 + 弹窗兜底常量与 48 模块 @dependencies 100% 对齐）
// ============================================================================
test('T07-46: v1.0.5 作者模式下修改正在播放歌曲的 URL 立即加载新音频而非重播旧缓冲，且清缓存联动重置流式记忆、48 模块头部依赖声明 100% 完整', async () => {
  // 1) 校验全仓 48 个运行时模块的 @dependencies 注释声明无任何遗漏，且无残留 8.0.0 硬编码兜底
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const runtimeFiles = [path.join(repoRoot, 'index.js')];
  const walkSrc = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkSrc(full);
      else if (ent.isFile() && ent.name.endsWith('.js')) runtimeFiles.push(full);
    }
  };
  walkSrc(path.join(repoRoot, 'src'));
  assert.equal(runtimeFiles.length, 48);

  for (const file of runtimeFiles) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    const txt = fs.readFileSync(file, 'utf-8');
    assert.equal(txt.includes('8.0.0'), false, `${rel} 不应再残留旧版 8.0.0 字面量`);
    const hdMatch = txt.match(/\/\*\*([\s\S]*?)\*\//);
    const hd = hdMatch ? hdMatch[1] : '';
    const impRe = /\bfrom\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = impRe.exec(txt)) !== null) {
      const cleanImp = m[1].split('?')[0];
      const base = path.basename(cleanImp);
      assert.ok(
        hd.includes(cleanImp) || hd.includes(base) || hd.includes('/*') || hd.includes('/**'),
        `${rel} 头部 @dependencies 必须完整声明依赖 ${cleanImp}`
      );
    }
  }

  // 2) 验证修改正在播放中的 URL 歌曲链接后，立即发起新链接拉取并播放新音频，而非重播旧缓冲
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const mp3Old = makeValidMp3Bytes(512);
    const mp3New = makeValidMp3Bytes(768);
    const fetchedAudioUrls = [];
    let streamSiteNowAllowsCors = false;
    let streamSiteFetchCount = 0;

    const mockFetch = async (url) => {
      const u = String(url);
      const clean = u.split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      if (u.includes('song_old.mp3')) {
        fetchedAudioUrls.push('old');
        return {
          ok: true,
          status: 200,
          url: u,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Old.byteLength)) },
          arrayBuffer: async () => mp3Old.buffer.slice(0)
        };
      }
      if (u.includes('song_new.mp3')) {
        fetchedAudioUrls.push('new');
        return {
          ok: true,
          status: 200,
          url: u,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3New.byteLength)) },
          arrayBuffer: async () => mp3New.buffer.slice(0)
        };
      }
      if (u.includes('cors-flip.example.org') || u.includes(encodeURIComponent('cors-flip.example.org'))) {
        streamSiteFetchCount++;
        if (streamSiteNowAllowsCors && u.startsWith('https://cors-flip.example.org/')) {
          return {
            ok: true,
            status: 200,
            url: u,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3New.byteLength)) },
            arrayBuffer: async () => mp3New.buffer.slice(0)
          };
        }
        return { ok: false, status: 403, headers: { get: () => 'text/html' } };
      }
      return { ok: false, status: 404 };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, libraryService, playbackEngine, urlCacheManager, uiShell } = ctrl.__internal;
    playbackEngine.tryResumeSharedAudioContext();

    await libraryService.addExternalUrlTracks('https://files.catbox.moe/song_old.mp3', '可编辑直链曲', 'default');
    const trk = store.getState().tracks[0];
    assert.ok(trk);

    await playbackEngine.playTrack(trk, '手动点播', { forceReplay: true });
    assert.equal(store.getState().isPlaying, true);
    assert.equal(fetchedAudioUrls.includes('old'), true);

    // 打开曲库 -> 开启作者模式 -> 点编辑 -> 修改为新 URL song_new.mp3 -> 点保存设置
    ctrl.openModal('library');
    store.setState({ authorMode: true, editingTrackId: trk.id });
    uiShell.refreshUI({ forceFullBody: true });
    const sr = uiShell.getShadowRoot();

    const editUrlInput = sr.querySelector(`[data-edit-box="${trk.id}"] [data-field="url"]`);
    assert.ok(editUrlInput, '作者模式编辑框应包含 URL 输入栏');
    editUrlInput.value = 'https://files.catbox.moe/song_new.mp3';

    sr.querySelector(`[data-act="save-edit"][data-id="${trk.id}"]`).click();
    await new Promise((r) => setTimeout(r, 90));

    assert.equal(fetchedAudioUrls.includes('new'), true, '修改正在播放曲目的 URL 并保存后，必须立即拉取新 URL 而非重播旧缓冲');
    assert.equal(store.getState().currentTrack?.url, 'https://files.catbox.moe/song_new.mp3');
    assert.equal(store.getState().isPlaying, true);

    // 3) 验证 sessionCorsStreamOnlyUrls 在清理缓存后同步重置：先触发一次跨域回退流式，再清缓存并放开 CORS，重播应重新走 fetch 离线缓存
    await libraryService.addExternalUrlTracks('https://cors-flip.example.org/live.mp3', '跨域翻转测试曲', 'default');
    const flipTrk = store.getState().tracks.find((t) => t.url.includes('cors-flip.example.org'));
    await playbackEngine.playTrack(flipTrk, '手动点播', { forceReplay: true });
    assert.equal(playbackEngine.getActiveDeck().mode, 'html5');

    const countBeforePurge = streamSiteFetchCount;
    await urlCacheManager.purgeBrowserCacheForUrls([flipTrk.url]);
    streamSiteNowAllowsCors = true;

    await playbackEngine.playTrack(flipTrk, '手动点播', { forceReplay: true, _forceFreshLoad: true });
    assert.ok(streamSiteFetchCount > countBeforePurge, '清理该曲浏览器缓存后应同步移除流式直连跳过标记，重新尝试拉取缓存');

    // 4) 验证更新确认子弹窗在未显式传 currentVersion 时兜底为当前 VERSION (1.0.5)
    store.setState({ activeSubModal: { type: 'ext_update_confirm', targetVersionLabel: 'v1.0.6', canApiUpdate: true } });
    uiShell.refreshUI();
    const modalCard = sr.querySelector('[data-role="ext-update-confirm-modal"]');
    assert.ok(modalCard && modalCard.textContent.includes(`v${VERSION}`), '更新确认弹窗缺省版本号应兜底为当前 VERSION');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-47: v1.0.5 曲库 URL 外链歌曲实时加载进度小标签（1% -> ... -> 100% -> 自动消失）及加载中反复点击防中断保护
// ============================================================================
test('T07-47: v1.0.5 URL 歌曲导入或加载播放时歌名旁实时显示 1%~100% 进度小标签、加载完自动消失，且加载期间反复点击歌名绝不中断重下', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const mp3Bytes = makeValidMp3Bytes(4096);
    let slowSongFetchCalls = 0;
    let releaseChunk2 = null;
    let releaseChunk3 = null;

    const makeChunkedResponse = (u) => {
      const c1 = mp3Bytes.slice(0, 1024);
      const c2 = mp3Bytes.slice(1024, 2800);
      const c3 = mp3Bytes.slice(2800);
      let stepIdx = 0;
      return {
        ok: true,
        status: 200,
        url: u,
        headers: {
          get: (k) => {
            const low = k.toLowerCase();
            if (low === 'content-type') return 'audio/mpeg';
            if (low === 'content-length') return String(mp3Bytes.byteLength);
            return null;
          }
        },
        body: {
          getReader() {
            return {
              async read() {
                stepIdx++;
                if (stepIdx === 1) return { done: false, value: c1 };
                if (stepIdx === 2) {
                  await new Promise((r) => { releaseChunk2 = r; });
                  return { done: false, value: c2 };
                }
                if (stepIdx === 3) {
                  await new Promise((r) => { releaseChunk3 = r; });
                  return { done: false, value: c3 };
                }
                return { done: true, value: undefined };
              },
              releaseLock() {},
              async cancel() {}
            };
          }
        },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0)
      };
    };

    const mockFetch = async (url) => {
      const u = String(url);
      const clean = u.split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      if (u.includes('slow_progress_song.mp3')) {
        slowSongFetchCalls++;
        return makeChunkedResponse(u);
      }
      return { ok: false, status: 404 };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, playbackEngine, uiShell } = ctrl.__internal;
    playbackEngine.tryResumeSharedAudioContext();
    ctrl.openModal('library');
    const sr = uiShell.getShadowRoot();

    // 1) 在曲库点开「URL导入」，填入慢速分段流式 URL 并点击确认导入
    sr.querySelector('[data-act="open-url-drawer"]').click();
    const titleInp = sr.querySelector('[data-role="url-draft-title"]');
    const textInp = sr.querySelector('[data-role="url-draft-text"]');
    titleInp.value = '慢速流式进度曲';
    titleInp.dispatchEvent({ type: 'input', bubbles: true });
    textInp.value = 'https://files.catbox.moe/slow_progress_song.mp3';
    textInp.dispatchEvent({ type: 'input', bubbles: true });

    const observedPcts = [];
    const unsubWatch = store.subscribe((st, _prev, tag) => {
      if (tag === 'audio:url_load_progress') {
        const vals = Object.values(st.urlLoadingProgress || {});
        if (vals.length > 0) observedPcts.push(vals[0]);
      }
    });

    sr.querySelector('[data-act="confirm-add-url"]').click();
    await new Promise((r) => setTimeout(r, 35));

    // 导入抽屉应 0ms 立即关闭，且歌名右侧立即出现「⏳ 加载中 XX%」小标签！
    assert.equal(store.getState().urlDrawerOpen, false, '确认导入后抽屉应立即关闭，无需卡死等待下载完成');
    const importedTrk = store.getState().tracks[0];
    assert.ok(importedTrk, '新导入曲目应立即出现在曲库列表中');

    let pillEl = sr.querySelector(`[data-track-card="${importedTrk.id}"] [data-role="url-loading-pill"]`);
    assert.ok(pillEl, '歌曲正在加载时，歌名右侧必须渲染 [data-role="url-loading-pill"] 进度小标签');
    assert.match(pillEl.textContent, /^⏳ 加载中 \d+%$/, '小标签文案应实时显示百分比');
    const firstPct = playbackEngine.getTrackUrlLoadProgress(importedTrk.id);
    assert.ok(firstPct >= 1 && firstPct < 90, `初始分段加载进度应处于 1%~89% 之间，实际=${firstPct}%`);

    // 2) 用户在加载期间焦虑地连续点击歌名 3 次 -> 绝不能打断重下（fetch 次数恒为 1，进度不倒退）
    const mainRow = sr.querySelector(`[data-track-card="${importedTrk.id}"] .track-main-row`);
    assert.ok(mainRow);
    mainRow.click();
    mainRow.click();
    mainRow.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(slowSongFetchCalls, 1, '加载期间反复点击歌名绝不能中断或重启网络下载');

    // 3) 放行第二段音频分块 -> 歌名旁小标签百分比实时递增
    assert.ok(typeof releaseChunk2 === 'function');
    releaseChunk2();
    await new Promise((r) => setTimeout(r, 85));

    pillEl = sr.querySelector(`[data-track-card="${importedTrk.id}"] [data-role="url-loading-pill"]`);
    assert.ok(pillEl, '尚未彻底加载完时进度小标签继续保持显示');
    const midPct = playbackEngine.getTrackUrlLoadProgress(importedTrk.id);
    assert.ok(midPct > firstPct, `收到更多音频字节后进度百分比应单调递增: ${firstPct}% -> ${midPct}%`);

    // 4) 放行最后一段分块完成解码起播 -> 进度先抵达 100%，随后小标签自动彻底消失！
    assert.ok(typeof releaseChunk3 === 'function');
    releaseChunk3();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(observedPcts.includes(100), true, '加载完成瞬间应推进至 100%');
    assert.equal(store.getState().isPlaying, true, '加载完成后应自动正常播放');

    // 等待 180ms 消隐动画窗口结束，标签彻底从 DOM 消失
    await new Promise((r) => setTimeout(r, 230));
    unsubWatch();
    const pillAfterDone = sr.querySelector(`[data-track-card="${importedTrk.id}"] [data-role="url-loading-pill"]`);
    assert.equal(pillAfterDone, null, '歌曲彻底加载完成后，歌名旁的进度小标签必须自动消失');
    assert.deepEqual(store.getState().urlLoadingProgress, {}, 'store 中的加载进度表应清空无残留');
    for (let i = 1; i < observedPcts.length; i++) {
      assert.ok(observedPcts[i] >= observedPcts[i - 1], `进度百分比必须严格单调不倒退: ${observedPcts.join(' -> ')}`);
    }
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-48: v1.0.6 专项回归：原生 HTML5 <audio> 流式播放起播后，播放途中持续派发 progress 事件乃至整首播完时，绝不允许复活残留「⏳ 加载中 88%」僵尸标签
// ============================================================================
test('T07-48: v1.0.6 原生 HTML5 <audio> 流式外链起播并消隐 100% 标签后，播放途中持续触发 progress 缓冲事件及播完后绝不重新出现 88% 加载标签', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    assert.equal(VERSION, '1.1.1');
    const streamUrl = 'https://videotourl.com/audio/1793787201568-cloudy-day-stream.mp3';
    const mockFetch = async (url) => {
      const u = String(url);
      const clean = u.split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      // 模拟防盗链流式源站：所有 fetch 与中继均失败，强制走原生 HTML5 <audio> 流式直连
      if (u.startsWith('https://videotourl.com/')) {
        throw new TypeError('Failed to fetch (CORS)');
      }
      return { ok: false, status: 403, headers: { get: () => 'text/html' } };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, libraryService, playbackEngine, uiShell } = ctrl.__internal;
    ctrl.openModal('library');
    const sr = uiShell.getShadowRoot();

    await libraryService.addExternalUrlTracks(streamUrl, '阴天', 'default');
    const trk = store.getState().tracks[0];
    assert.ok(trk);

    await playbackEngine.playTrack(trk, '手动点播', { forceReplay: true });
    const deck = playbackEngine.getActiveDeck();
    assert.equal(store.getState().isPlaying, true);
    assert.equal(deck.mode, 'html5', '应通过原生 HTML5 <audio> 流式播放');

    // 等待起播后 100% 消隐定时器（180ms）走完，此时进度小标签已彻底消失
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(
      sr.querySelector(`[data-track-card="${trk.id}"] [data-role="url-loading-pill"]`),
      null,
      '起播完成后进度小标签必须已消失'
    );
    assert.deepEqual(store.getState().urlLoadingProgress, {});

    // 关键复现场景：模拟手机浏览器在歌曲播放至 1:20、2:45、3:49 以及 4:02 播完期间持续派发 <audio> progress 分段缓冲事件！
    assert.ok(deck.audio, '应持有底层 HTML5 Audio 元素');
    for (const simSec of [80, 165, 229, 241]) {
      deck.audio.currentTime = simSec;
      deck.audio.duration = 242;
      deck.audio.dispatchEvent({ type: 'progress' });
      deck.audio.dispatchEvent({ type: 'timeupdate' });
      await new Promise((r) => setTimeout(r, 30));

      const zombiePill = sr.querySelector(`[data-track-card="${trk.id}"] [data-role="url-loading-pill"]`);
      assert.equal(
        zombiePill,
        null,
        `歌曲已在播放中（${simSec}s / 242s）触发 <audio> progress 事件时，绝不允许重新冒出「加载中 88%」标签`
      );
      assert.deepEqual(store.getState().urlLoadingProgress, {}, '播放途中的流式缓冲事件不得污染 urlLoadingProgress');
    }

    // 模拟整首歌彻底播完触发 ended
    deck.audio.dispatchEvent({ type: 'ended' });
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(
      sr.querySelector(`[data-track-card="${trk.id}"] [data-role="url-loading-pill"]`),
      null,
      '整首歌播完后更不允许残留任何加载进度小标签'
    );
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-49: v1.0.7 真机录屏复现回归：安卓触屏端（64MB PCM 上限触发跨曲重解码 + 流式直连快切）在 4 首已加载完的 URL 歌曲间反复来回切换，严禁再弹出 68% / 93% / 100% 加载标签
// ============================================================================
test('T07-49: v1.0.7 移动端 4 首已加载完成的 URL 歌曲（含 IndexedDB 离线缓存长歌重解码与防盗链流式直连歌）来回切换播放时绝不重复闪出加载进度标签', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    assert.equal(VERSION, '1.1.1');
    // 模拟安卓手机触屏环境（pointer: coarse），并令 decodeAudioData 返回 4 分钟立体声长歌（约 84MB PCM > 手机 64MB 缓存上限，迫使每次切歌重走本地缓存解码）
    env.window.matchMedia = (q) => ({ matches: String(q).includes('pointer: coarse'), addEventListener() {}, removeEventListener() {} });
    const origDecode = env.window.AudioContext.prototype.decodeAudioData;
    env.window.AudioContext.prototype.decodeAudioData = async function (ab, onOk) {
      const longBuf = {
        duration: 242,
        numberOfChannels: 2,
        sampleRate: 44100,
        length: 242 * 44100
      };
      if (onOk) onOk(longBuf);
      return longBuf;
    };

    const mp3Bytes = makeValidMp3Bytes(1024);
    const mockFetch = async (url) => {
      const u = String(url);
      const clean = u.split('?')[0];
      if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
        return { ok: false, status: 404, text: async () => '' };
      }
      // 「同花顺」模拟 videotourl.com 流式直连源站（禁止跨域 fetch，走原生 <audio> 流式直连）
      if (u.includes('tonghuashun.videotourl.com') || u.includes(encodeURIComponent('tonghuashun.videotourl.com'))) {
        if (u.startsWith('https://tonghuashun.videotourl.com/')) {
          throw new TypeError('Failed to fetch (CORS)');
        }
        return { ok: false, status: 403, headers: { get: () => 'text/html' } };
      }
      // 其余 3 首（「阴天」「不死之身」「那时雨」）模拟首次网络拉取成功写入 IndexedDB 离线缓存
      return {
        ok: true,
        status: 200,
        url: u,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0)
      };
    };
    env.window.fetch = mockFetch;
    globalThis.fetch = mockFetch;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, libraryService, playbackEngine, urlCacheManager, uiShell } = ctrl.__internal;
    playbackEngine.tryResumeSharedAudioContext();

    await libraryService.addExternalUrlTracks(
      [
        '阴天 | 默认 / 日常 | https://files.catbox.moe/yintian.mp3',
        '同花顺 | 默认 / 日常 | https://tonghuashun.videotourl.com/audio/flush.mp3',
        '不死之身 | 默认 / 日常 | https://files.catbox.moe/busizhishen.mp3',
        '那时雨 | 默认 / 日常 | https://files.catbox.moe/nashiyu.mp3'
      ].join('\n'),
      '',
      'default'
    );

    const tracks = store.getState().tracks;
    assert.equal(tracks.length, 4);
    const [trkYintian, trkTonghuashun, trkBusi, trkNashiyu] = tracks;

    // 1) 四首歌各自完成首次加载起播（模拟用户已全部导入加载过一遍）
    for (const t of tracks) {
      await playbackEngine.playTrack(t, '手动点播', { forceReplay: true });
      assert.equal(store.getState().isPlaying, true, `首次播放「${t.title}」应成功`);
    }
    // 等待最后一次首次加载的 180ms 100% 消隐定时器结束
    await new Promise((r) => setTimeout(r, 240));
    assert.deepEqual(store.getState().urlLoadingProgress, {}, '首次加载全部完成后进度表必须彻底清空');

    // 2) 打开曲库，开始严格复现用户录屏中的反复切歌序列：不死之身 -> 阴天 -> 同花顺 -> 阴天 -> 同花顺 -> 不死之身 -> 阴天 -> 那时雨 -> 不死之身 -> 同花顺 -> 阴天
    ctrl.openModal('library');
    const sr = uiShell.getShadowRoot();
    const leakedProgressSnapshots = [];
    const unsubLeakCheck = store.subscribe((st, _prev, tag) => {
      if (tag === 'audio:url_load_progress') {
        const entries = Object.entries(st.urlLoadingProgress || {});
        if (entries.length > 0) {
          leakedProgressSnapshots.push(JSON.stringify(entries));
        }
      }
    });

    const switchSequence = [
      trkBusi,
      trkYintian,
      trkTonghuashun,
      trkYintian,
      trkTonghuashun,
      trkBusi,
      trkYintian,
      trkNashiyu,
      trkBusi,
      trkTonghuashun,
      trkYintian
    ];

    for (const target of switchSequence) {
      await playbackEngine.playTrack(target, '手动点播', { forceReplay: true });
      const anyPillInDom = sr.querySelector('[data-role="url-loading-pill"]');
      assert.equal(
        anyPillInDom,
        null,
        `已加载完的歌曲「${target.title}」再次点击切换时，DOM 中绝不允许再闪出加载进度标签（实际=${anyPillInDom && anyPillInDom.textContent}）`
      );
    }
    unsubLeakCheck();
    assert.deepEqual(
      leakedProgressSnapshots,
      [],
      `已加载完成的歌曲在手机端反复来回切歌时，绝不允许再触发任何 68%/93%/100% 进度状态: ${leakedProgressSnapshots.join('; ')}`
    );

    // 3) 唯独当用户主动在缓存页清除了某首歌（如「那时雨」）的浏览器离线缓存后，下次重新从网络下载时才重新正常显示 1%~100% 进度
    await libraryService.deleteSingleTrackAndCache(trkNashiyu.id, true);
    await urlCacheManager.purgeBrowserCacheForUrls([trkNashiyu.url]);
    const reloadedNashiyu = store.getState().tracks.find((x) => x.id === trkNashiyu.id);
    const reDownloadPcts = [];
    const unsubRedownload = store.subscribe((st, _prev, tag) => {
      if (tag === 'audio:url_load_progress' && st.urlLoadingProgress[trkNashiyu.id]) {
        reDownloadPcts.push(st.urlLoadingProgress[trkNashiyu.id]);
      }
    });
    await playbackEngine.playTrack(reloadedNashiyu, '手动点播', { forceReplay: true });
    unsubRedownload();
    assert.ok(reDownloadPcts.length > 0 && reDownloadPcts.includes(100), '手动清除缓存后重新联网下载时应正常显示进度直至 100%');
    await new Promise((r) => setTimeout(r, 230));
    assert.equal(sr.querySelector('[data-role="url-loading-pill"]'), null, '重新下载完成后标签再次自动消失');

    env.window.AudioContext.prototype.decodeAudioData = origDecode;
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

// ============================================================================
// T07-50: v1.0.8 跨页面刷新持久化直连流式标记回归：防盗链外链（如 videotourl.com）缓冲过一次后，刷新浏览器重建实例必须 0 次失败中继重试、零加载标签直接秒开
// ============================================================================
test('T07-50: v1.0.8 防盗链外链（videotourl.com）首次缓冲后刷新浏览器重建控制器，0 次重复请求失败的 fetch/中继、零加载标签直接复用浏览器缓存秒开（含旧版存量已缓冲记录自动识别）', async () => {
  const sharedIdbBackend = makeMemoryIdbBackend();
  let fetchAttempts = 0;

  const mockFetch = async (url) => {
    const u = String(url);
    const clean = u.split('?')[0];
    if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
      return { ok: false, status: 404, text: async () => '' };
    }
    if (u.includes('videotourl.com') || u.includes(encodeURIComponent('videotourl.com'))) {
      fetchAttempts++;
      if (u.startsWith('https://videotourl.com/')) {
        throw new TypeError('Failed to fetch (CORS)');
      }
      return { ok: false, status: 403, headers: { get: () => 'text/html' } };
    }
    return { ok: false, status: 404 };
  };

  // --- 第一阶段：刷新前首次导入并播放缓冲 2 首 videotourl.com 外链 ---
  const env1 = installMockBrowserEnv();
  env1.window.fetch = mockFetch;
  globalThis.fetch = mockFetch;
  let ctrl1 = null;
  try {
    assert.equal(VERSION, '1.1.1');
    ctrl1 = createHostController({
      idbOptions: { customBackend: sharedIdbBackend },
      fetchFn: mockFetch
    });
    await ctrl1.init();
    const { store, trackRepo, libraryService, playbackEngine } = ctrl1.__internal;
    playbackEngine.tryResumeSharedAudioContext();

    await libraryService.addExternalUrlTracks(
      [
        '阴天 | 默认 / 日常 | https://videotourl.com/audio/1793787201568-yintian.mp3',
        '同花顺 | 默认 / 日常 | https://videotourl.com/audio/1793787201568-tonghuashun.mp3'
      ].join('\n'),
      '',
      'default'
    );
    const [t1, t2] = store.getState().tracks;
    await playbackEngine.playTrack(t1, '手动点播', { forceReplay: true });
    await playbackEngine.playTrack(t2, '手动点播', { forceReplay: true });

    // 再额外写入一首模拟升级前 v1.0.7 留下的存量已缓冲曲目（仅有 browserCached: true 而无 corsStreamOnly 字段、无 IDB urlcache 二进制）
    await trackRepo.saveTrackMeta({
      id: 'trk_legacy_v107_stream',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '不死之身',
      mood: 'default',
      originType: 'url',
      sourceType: 'url',
      url: 'https://videotourl.com/audio/1793787201568-busizhishen.mp3',
      originalUrl: 'https://videotourl.com/audio/1793787201568-busizhishen.mp3',
      browserCached: true,
      browserCacheBytes: 3145728,
      browserCachePct: 100,
      order: 2
    });

    // 等待异步持久化落盘完成
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(fetchAttempts > 0, '首次未缓冲前应执行过一次跨域探测');
  } finally {
    if (ctrl1) ctrl1.destroy();
    env1.cleanup();
  }

  // --- 第二阶段：模拟用户刷新浏览器（全新内存环境 + 全新控制器实例，共享同一个本地 IndexedDB） ---
  fetchAttempts = 0;
  const env2 = installMockBrowserEnv();
  env2.window.fetch = mockFetch;
  globalThis.fetch = mockFetch;
  let ctrl2 = null;
  try {
    ctrl2 = createHostController({
      idbOptions: { customBackend: sharedIdbBackend },
      fetchFn: mockFetch
    });
    await ctrl2.init();
    const { store, libraryService, playbackEngine, uiShell } = ctrl2.__internal;
    playbackEngine.tryResumeSharedAudioContext();
    ctrl2.openModal('library');
    const sr = uiShell.getShadowRoot();

    const leakedLoadingEvents = [];
    const unsub = store.subscribe((st, _prev, tag) => {
      if (tag === 'audio:url_load_progress' && Object.keys(st.urlLoadingProgress || {}).length > 0) {
        leakedLoadingEvents.push(JSON.stringify(st.urlLoadingProgress));
      }
    });

    await libraryService.reloadViewTracks();
    const refreshedTracks = store.getState().tracks;
    assert.equal(refreshedTracks.length, 3, '刷新浏览器后 3 首歌单完整保留');

    // 依次点播全部 3 首歌（含 2 首 v1.0.8 已标记曲目 + 1 首 v1.0.7 存量已缓冲曲目）
    for (const trk of refreshedTracks) {
      await playbackEngine.playTrack(trk, '手动点播', { forceReplay: true });
      assert.equal(store.getState().isPlaying, true, `刷新浏览器后点播「${trk.title}」应立即播放`);
      assert.equal(playbackEngine.getActiveDeck().mode, 'html5');
      assert.equal(
        sr.querySelector('[data-role="url-loading-pill"]'),
        null,
        `刷新后点播已缓冲曲目「${trk.title}」不应再出现重新缓冲进度小标签`
      );
    }

    unsub();
    assert.equal(
      fetchAttempts,
      0,
      `刷新浏览器后播放已缓冲过的防盗链外链应 0ms 直达原生流式缓存，绝不重新去请求失败的 fetch 与海外中继（实际请求次数=${fetchAttempts}）`
    );
    assert.deepEqual(leakedLoadingEvents, [], '刷新浏览器后播放已缓冲曲目不应再触发重缓冲进度条');
  } finally {
    if (ctrl2) ctrl2.destroy();
    env2.cleanup();
  }
});

// ============================================================================
// T07-51: v1.0.9 按网站域名（host）智能记忆防盗链直连通道 + 同站新歌首播 0 探测秒开 + 白名单防误伤与失败自动纠错回归
// ============================================================================
test('T07-51: v1.0.9 同网站（如 videotourl.com）只需首曲识别一次即按域名全局记忆（不向单曲写入冗余字段），后续导入同站多首新歌连首次点播也 0 次失败中继请求直达流式，且支持失败自动纠错', async () => {
  const sharedIdbBackend = makeMemoryIdbBackend();
  let videoToUrlFetchCount = 0;
  let selfHealHostAllowsCors = false;
  let selfHealHostFetchCount = 0;
  let failSelfHealHtmlAudio = false;
  const mp3Bytes = makeValidMp3Bytes(2048);

  const mockFetch = async (url) => {
    const u = String(url);
    const clean = u.split('?')[0];
    if (clean === '/api/files/upload' || clean === '/api/files/delete' || clean.startsWith('/user/files/stbgm_server_library_v1.json')) {
      return { ok: false, status: 404, text: async () => '' };
    }
    if (u.includes('videotourl.com') || u.includes(encodeURIComponent('videotourl.com'))) {
      videoToUrlFetchCount++;
      if (u.startsWith('https://videotourl.com/')) {
        throw new TypeError('Failed to fetch (CORS)');
      }
      return { ok: false, status: 403, headers: { get: () => 'text/html' } };
    }
    if (u.includes('heal-audio.example.net') || u.includes(encodeURIComponent('heal-audio.example.net'))) {
      selfHealHostFetchCount++;
      if (selfHealHostAllowsCors && u.startsWith('https://heal-audio.example.net/')) {
        return {
          ok: true,
          status: 200,
          url: u,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0)
        };
      }
      if (u.startsWith('https://heal-audio.example.net/')) {
        throw new TypeError('Failed to fetch (CORS)');
      }
      return { ok: false, status: 403, headers: { get: () => 'text/html' } };
    }
    if (u.includes('files.catbox.moe') || u.includes(encodeURIComponent('files.catbox.moe'))) {
      throw new TypeError('Transient network drop');
    }
    return { ok: false, status: 404 };
  };

  // 阶段 1：仅导入并播放 1 首 videotourl.com 歌曲 + 1 首瞬时断网的 catbox 白名单歌曲 + 1 首待自愈测试域名歌曲
  const env1 = installMockBrowserEnv();
  env1.window.fetch = mockFetch;
  globalThis.fetch = mockFetch;
  let ctrl1 = null;
  try {
    assert.equal(VERSION, '1.1.1');
    ctrl1 = createHostController({
      idbOptions: { customBackend: sharedIdbBackend },
      fetchFn: mockFetch
    });
    await ctrl1.init();
    const { store, trackRepo, settingsRepo, libraryService, playbackEngine } = ctrl1.__internal;
    playbackEngine.tryResumeSharedAudioContext();

    await libraryService.addExternalUrlTracks('https://videotourl.com/audio/first_track.mp3', '第一首同站曲', 'default');
    const firstTrk = store.getState().tracks[0];
    await playbackEngine.playTrack(firstTrk, '手动点播', { forceReplay: true });
    assert.equal(store.getState().isPlaying, true);

    // 白名单防误伤验证：即便 catbox 瞬时 fetch 抛错退回 <audio>，也绝不把 files.catbox.moe 记入仅流式域名表！
    await libraryService.addExternalUrlTracks('https://files.catbox.moe/transient.mp3', '白名单防误伤曲', 'default');
    const catboxTrk = store.getState().tracks.find((t) => t.url.includes('files.catbox.moe'));
    await playbackEngine.playTrack(catboxTrk, '手动点播', { forceReplay: true });

    // 自愈测试域名：首次因 CORS 记入域名表
    await libraryService.addExternalUrlTracks('https://heal-audio.example.net/s1.mp3', '自愈测试曲1', 'default');
    const healTrk1 = store.getState().tracks.find((t) => t.url.includes('heal-audio.example.net'));
    await playbackEngine.playTrack(healTrk1, '手动点播', { forceReplay: true });

    await new Promise((r) => setTimeout(r, 60));

    const savedHosts = await settingsRepo.getArbitrarySetting('cors_stream_only_hosts_v1', []);
    assert.equal(savedHosts.includes('videotourl.com'), true, '防盗链个人外链域名 videotourl.com 应按站点记入持久化列表');
    assert.equal(savedHosts.includes('heal-audio.example.net'), true, '自愈测试站点应记入持久化列表');
    assert.equal(savedHosts.includes('files.catbox.moe'), false, '支持离线缓存的公开白名单平台 files.catbox.moe 绝不能被误记为仅流式站点');

    const dbFirstTrk = await trackRepo.getTrackById(firstTrk.id);
    assert.equal('corsStreamOnly' in dbFirstTrk, false, 'v1.0.9 按网站域名记忆后不再向每首歌写入冗余 corsStreamOnly 字段');
  } finally {
    if (ctrl1) ctrl1.destroy();
    env1.cleanup();
  }

  // 阶段 2：刷新浏览器后，全新导入 videotourl.com 旗下的另外 3 首新歌，验证连第 1 次导入与第 1 次点播也 0 次失败中继请求直达流式！
  videoToUrlFetchCount = 0;
  const env2 = installMockBrowserEnv();
  env2.window.fetch = mockFetch;
  globalThis.fetch = mockFetch;
  const OrigAudio2 = env2.window.Audio;
  class ConditionalFailAudio extends OrigAudio2 {
    async play() {
      if (failSelfHealHtmlAudio && String(this.src || '').includes('heal-audio.example.net')) {
        throw Object.assign(new Error('Direct stream rejected'), { name: 'NotSupportedError' });
      }
      return super.play();
    }
  }
  env2.window.Audio = ConditionalFailAudio;
  globalThis.Audio = ConditionalFailAudio;

  let ctrl2 = null;
  try {
    ctrl2 = createHostController({
      idbOptions: { customBackend: sharedIdbBackend },
      fetchFn: mockFetch
    });
    await ctrl2.init();
    const { store, settingsRepo, libraryService, playbackEngine } = ctrl2.__internal;
    playbackEngine.tryResumeSharedAudioContext();

    await libraryService.addExternalUrlTracks(
      [
        '同站新歌二 | 默认 / 日常 | https://videotourl.com/audio/brand_new_2.mp3',
        '同站新歌三 | 默认 / 日常 | https://videotourl.com/audio/brand_new_3.mp3',
        '同站新歌四 | 默认 / 日常 | https://videotourl.com/audio/brand_new_4.mp3'
      ].join('\n'),
      '',
      'default'
    );

    const newTracks = store.getState().tracks.filter((t) => t.url.includes('brand_new_'));
    assert.equal(newTracks.length, 3);
    for (const nt of newTracks) {
      await playbackEngine.playTrack(nt, '手动点播', { forceReplay: true });
      assert.equal(store.getState().isPlaying, true, `同网站新导入歌曲「${nt.title}」首次点播应立即起播`);
      assert.equal(playbackEngine.getActiveDeck().mode, 'html5');
    }

    assert.equal(
      videoToUrlFetchCount,
      0,
      `已按网站记住 videotourl.com 后，同站新导入的 3 首歌在预加载与首次点播时均应 0ms 跳过失败的 fetch/中继探测（实际请求次数=${videoToUrlFetchCount}）`
    );

    const hostsAfter4Songs = await settingsRepo.getArbitrarySetting('cors_stream_only_hosts_v1', []);
    assert.equal(
      hostsAfter4Songs.filter((h) => h === 'videotourl.com').length,
      1,
      '同一网站无论导入多少首歌，数据库中始终只占 1 条域名记录'
    );

    // 验证自动纠错：当 heal-audio.example.net 某次原生直连失败且站点已放开 CORS 时，自动撤销该域名标记并当场回退走 fetch 解码播放成功！
    failSelfHealHtmlAudio = true;
    selfHealHostAllowsCors = true;
    selfHealHostFetchCount = 0;
    await libraryService.addExternalUrlTracks('https://heal-audio.example.net/s2_cors_now_open.mp3', '自愈测试曲2', 'default');
    const healTrk2 = store.getState().tracks.find((t) => t.url.includes('s2_cors_now_open.mp3'));
    await playbackEngine.playTrack(healTrk2, '手动点播', { forceReplay: true });

    assert.ok(selfHealHostFetchCount > 0, '原生直连报错时必须自动撤销域名标记并无缝回退走标准 fetch 抓取');
    assert.equal(store.getState().isPlaying, true, '自动纠错回退后应成功通过 WebAudio 播放');
    assert.equal(playbackEngine.getActiveDeck().mode, 'webaudio');
    await new Promise((r) => setTimeout(r, 40));
    const hostsAfterHeal = await settingsRepo.getArbitrarySetting('cors_stream_only_hosts_v1', []);
    assert.equal(hostsAfterHeal.includes('heal-audio.example.net'), false, '自动纠错后已失效的域名标记必须从持久化列表中移除');
  } finally {
    if (ctrl2) ctrl2.destroy();
    env2.cleanup();
  }
});

// ============================================================================
// T07-52: v1.1.0 四项核心体验升级全链路回归（全局曲库作者模式「加入角色音乐」零额外内存 + 本地导入防 API 密钥误报与 384KB 分块无损转码 + 切换主界面/返回自动退出红色删本地模式 + 后台系统挂起切回前台自动静默续播且零系统栏播放器）
// ============================================================================
test('T07-52: v1.1.0 全局作者模式「加入角色音乐」选角色已有分类零额外内存占用、本地导入分块转码零 API 密钥误报、切换页签或点返回自动退出红色删除本地模式、后台挂起切回前台原位无缝续播且零 MediaSession 污染', async () => {
  const env = installMockBrowserEnv();
  const sharedServerFiles = new Map();
  env.stContext.getRequestHeaders = () => ({ 'X-CSRF-Token': 'csrf_v110_ok' });

  // 构造 > 820KB 的真实多帧 MP3 载荷，严格验证 > 384KB 多分块异步 Base64 编码与整块编码 100% 字节级一致！
  const bigMp3Bytes = makeValidMp3Bytes(840 * 1024);
  const expectedFullBase64 = Buffer.from(bigMp3Bytes).toString('base64');

  const serverFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === '/api/files/upload') {
      const body = JSON.parse(init.body);
      sharedServerFiles.set(body.name, body.data);
      return { ok: true, status: 200, json: async () => ({ path: `/user/files/${body.name}` }) };
    }
    if (u === '/api/files/delete') {
      const body = JSON.parse(init.body);
      const fn = String(body.path || '').split('/').pop();
      sharedServerFiles.delete(fn);
      return { ok: true, status: 200 };
    }
    if (u.startsWith('/user/files/')) {
      const cleanPath = u.split('?')[0];
      const fn = cleanPath.replace('/user/files/', '');
      if (!sharedServerFiles.has(fn)) return { ok: false, status: 404 };
      const b64 = sharedServerFiles.get(fn);
      if (fn.endsWith('.json')) {
        const txt = Buffer.from(b64, 'base64').toString('utf8');
        return { ok: true, status: 200, text: async () => txt, json: async () => JSON.parse(txt) };
      }
      const rawBuf = Buffer.from(b64, 'base64');
      return {
        ok: true,
        status: 200,
        url: cleanPath,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(rawBuf.byteLength)) },
        arrayBuffer: async () => rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength),
        blob: async () => new Blob([rawBuf], { type: 'audio/mpeg' })
      };
    }
    return { ok: false, status: 404 };
  };
  env.window.fetch = serverFetch;
  globalThis.fetch = serverFetch;

  let ctrl = null;
  try {
    assert.equal(VERSION, '1.1.1');
    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: serverFetch
    });
    await ctrl.init();
    const { store, folderRepo, libraryService, serverLibrarySync, playbackEngine, diskStore, uiShell } = ctrl.__internal;
    playbackEngine.tryResumeSharedAudioContext();

    // 0) 为当前角色（爱丽丝 char::alice.png）创建一个自定义专属分类「宿命对决」
    await folderRepo.saveCustomFoldersRaw([
      {
        id: 'char::alice.png::cf_duel',
        label: '宿命对决',
        color: '#ef4444',
        scopeKey: 'char::alice.png',
        builtin: false,
        keywords: '决战, 刀光'
      }
    ]);
    await libraryService.reloadViewTracks();

    // 1) 切入「全局音乐：通用」，导入一首 840KB 本地大音频：验证 384KB 异步分块 Base64 字节级无损 + extensionSettings 零密钥特征字符串
    ctrl.openModal('library');
    const sr = uiShell.getShadowRoot();
    sr.querySelector('[data-act="view-global"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(store.getState().viewScopeKey, '__GLOBAL__');

    const localBigFile = Object.assign(new Blob([bigMp3Bytes], { type: 'audio/mpeg' }), { name: '全局史诗交响.mp3' });
    await libraryService.importLocalAudioFiles([{ file: localBigFile }]);
    await serverLibrarySync.flushPushNow();

    const globalTrk = store.getState().tracks.find((t) => t.title === '全局史诗交响');
    assert.ok(globalTrk, '全局曲库应成功导入本地歌曲');
    assert.ok(globalTrk.serverFileName && sharedServerFiles.has(globalTrk.serverFileName));
    assert.equal(
      sharedServerFiles.get(globalTrk.serverFileName),
      expectedFullBase64,
      '384KB 异步分块 Base64 转码结果必须与整文件原始 Base64 100% 字节级一致（零填充错位）'
    );

    // 验证酒馆 extensionSettings 中彻底零曲目长字符串、零本地文件名、零角色卡 .png 名，杜绝 API 钥匙管理器误报！
    const extSerialized = JSON.stringify(env.stContext.extensionSettings);
    assert.equal(extSerialized.includes(globalTrk.serverFileName), false, 'extensionSettings 不得包含本地音频随机文件名');
    assert.equal(extSerialized.includes('alice.png'), false, 'extensionSettings 不得残留角色卡文件名');
    assert.equal(extSerialized.includes('"charKey"'), false, 'extensionSettings 不得残留 charKey 字段触发钥匙扫描误报');
    assert.equal(env.stContext.extensionSettings.apple_miao_musicbox.libraryMirror.diskBacked, true);

    // 2) 开启全局曲库「作者模式」-> 点击该歌曲上的「➕ 加入角色音乐」-> 下拉菜单展示当前角色已有分类（含「宿命对决」）-> 点击加入！
    sr.querySelector('[data-act="toggle-author-mode"]').click();
    uiShell.refreshUI({ forceFullBody: true });

    const addCharBtn = sr.querySelector(`[data-track-card="${globalTrk.id}"] [data-dd="add-to-char:${globalTrk.id}"]`);
    assert.ok(addCharBtn, '全局曲库作者模式下歌曲操作栏应出现「➕ 加入角色音乐」按钮');
    assert.ok(addCharBtn.textContent.includes('加入角色音乐'));
    addCharBtn.click();

    const addCharMenu = sr.querySelector(`[data-track-card="${globalTrk.id}"] .cdrop-menu`);
    assert.ok(addCharMenu, '点击「加入角色音乐」后应展开下拉菜单');
    assert.equal(addCharMenu.classList.contains('align-left'), true, '位于最左侧列的「加入角色音乐」下拉栏必须左对齐向右展开，防止在手机端超出屏幕左边缘被遮挡');
    assert.equal(addCharMenu.classList.contains('align-right'), false, '最左侧列的下拉栏严禁带 align-right');

    const pickDuelItem = sr.querySelector(
      `[data-track-card="${globalTrk.id}"] [data-act="add-global-track-to-char"][data-fid="char::alice.png::cf_duel"]`
    );
    assert.ok(pickDuelItem, '点击「加入角色音乐」后下拉菜单应列出当前角色已有的分类「宿命对决」');
    pickDuelItem.click();
    await new Promise((r) => setTimeout(r, 60));

    // 验证：全局原曲保留 + 角色曲库「宿命对决」新增共享曲目 + 物理文件与缓存统计绝不多占一份内存！
    const audioFilesOnDisk = Array.from(sharedServerFiles.keys()).filter((k) => k.endsWith('.mp3'));
    assert.equal(audioFilesOnDisk.length, 1, '加入角色音乐必须复用同一份本地音频文件，绝不重复上传第二份文件');

    const allNow = store.getState().allTracksCache;
    const addedCharTrk = allNow.find((t) => t.charKey === 'char::alice.png' && t.title === '全局史诗交响');
    const keptGlobalTrk = allNow.find((t) => t.charKey === '__GLOBAL__' && t.title === '全局史诗交响');
    assert.ok(addedCharTrk && keptGlobalTrk, '全局原曲与加入角色后的曲目应同时存在');
    assert.equal(addedCharTrk.mood, 'char::alice.png::cf_duel', '歌曲应准确归入所选的角色分类');
    assert.equal(addedCharTrk.serverPath, keptGlobalTrk.serverPath, '两者必须共享同一 serverPath');
    assert.equal(addedCharTrk.sharedLocalRefId, keptGlobalTrk.id, '两者必须共享同一 sharedLocalRefId');

    const cacheStats = buildCacheManagerData(store.getState(), diskStore);
    assert.equal(
      cacheStats.totalLocalOriginalBytes,
      bigMp3Bytes.byteLength,
      `缓存物理去重计量必须只算 1 份体积 (${bigMp3Bytes.byteLength})，绝不双倍占用内存（实际=${cacheStats.totalLocalOriginalBytes}）`
    );

    // 3) 验证缓存页「🗑️ 删除本地导入」红色按钮模式在切换主界面或点击左上角「返回」退出时自动关闭！
    sr.querySelector('[data-act="switch-tab"][data-tab="cache"]').click();
    await new Promise((r) => setTimeout(r, 40));
    store.setState({ cacheRoleStorageFilter: 'local_import', cacheGlobalStorageFilter: 'local_import' });
    uiShell.refreshUI({ forceFullBody: true });
    assert.ok(
      sr.querySelector('[data-act="ask-delete-local-import"]'),
      '筛选「本地导入」时应出现实心红色「🗑️ 删除本地导入」按钮'
    );

    // 3a) 切换到「设置」页，再切回「缓存」页 -> 红色按钮模式已自动退出！
    sr.querySelector('[data-act="switch-tab"][data-tab="plot"]').click();
    assert.equal(store.getState().cacheRoleStorageFilter, '__ALL__', '切换到设置页时必须自动退出角色缓存红色删除筛选模式');
    assert.equal(store.getState().cacheGlobalStorageFilter, '__ALL__', '切换到设置页时必须自动退出全局缓存红色删除筛选模式');
    sr.querySelector('[data-act="switch-tab"][data-tab="cache"]').click();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sr.querySelector('[data-act="ask-delete-local-import"]'), null, '切回缓存页后红色删除按钮应已自动收起');

    // 3b) 再次打开红色按钮模式，分别测试切到「曲库」「打包导出」与点击左上角「← 返回」退出插件！
    for (const targetTab of ['library', 'pack']) {
      sr.querySelector('[data-act="switch-tab"][data-tab="cache"]').click();
      await new Promise((r) => setTimeout(r, 25));
      store.setState({ cacheRoleStorageFilter: 'local_import' });
      sr.querySelector(`[data-act="switch-tab"][data-tab="${targetTab}"]`).click();
      assert.equal(store.getState().cacheRoleStorageFilter, '__ALL__', `切换到 ${targetTab} 页时必须自动退出红色删除模式`);
    }

    sr.querySelector('[data-act="switch-tab"][data-tab="cache"]').click();
    await new Promise((r) => setTimeout(r, 25));
    store.setState({ cacheRoleStorageFilter: 'local_import', cacheGlobalStorageFilter: 'local_import' });
    uiShell.refreshUI({ forceFullBody: true });
    assert.ok(sr.querySelector('[data-act="ask-delete-local-import"]'));

    // 点击左上角「← 返回」退出插件弹窗
    sr.querySelector('[data-act="close-modal"]').click();
    assert.equal(store.getState().modalOpen, false);
    assert.equal(store.getState().cacheRoleStorageFilter, '__ALL__', '点击左上角返回退出插件时必须自动退出红色删除模式');
    assert.equal(store.getState().cacheGlobalStorageFilter, '__ALL__', '点击左上角返回退出插件时必须自动退出全局红色删除模式');

    // 4) 验证切后台被手机系统挂起 WebAudio（state = 'suspended' / 'interrupted'）后，切回前台瞬间原位无缝续播，且全程零系统任务栏 MediaSession 卡片！
    await playbackEngine.playTrack(addedCharTrk, '手动点播', { forceReplay: true });
    const deck = playbackEngine.getActiveDeck();
    assert.equal(deck.mode, 'webaudio');
    assert.equal(store.getState().isPlaying, true);

    // 模拟已播放到 68 秒，随后用户切出浏览器一段时间，手机 OS 强行将 AudioContext 置为 'suspended'（注意此时 deck.waPlaying 仍为 true！）
    const ctx = env.window.__lastAudioContext || deck;
    deck.seekTo(68);
    assert.ok(Math.abs(deck.getCurrentTime() - 68) < 1);

    env.document.hidden = true;
    env.document.dispatchEvent({ type: 'visibilitychange' });
    // 模拟手机操作系统在后台静默把 WebAudio 硬件上下文冻结为 suspended（甚至不派发 statechange）
    const sharedCtx = playbackEngine.tryResumeSharedAudioContext();
    sharedCtx.state = 'suspended';
    if (typeof sharedCtx.dispatchEvent === 'function') {
      sharedCtx.dispatchEvent({ type: 'statechange' });
    }
    assert.equal(deck.isContextSuspended(), true, '应准确识别出操作系统后台挂起了 WebAudio 上下文');

    // 用户切回酒馆页面（visibilitychange -> hidden = false）
    env.document.hidden = false;
    env.document.dispatchEvent({ type: 'visibilitychange' });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(sharedCtx.state, 'running', '切回酒馆前台瞬间应自动唤醒被系统挂起的 WebAudio 上下文');
    assert.equal(store.getState().isPlaying, true, '切回前台后应保持无缝播放状态');
    assert.ok(deck.getCurrentTime() >= 68, `切回前台应从原进度 68s 处无缝接着播而非重置回 0:00（实际=${deck.getCurrentTime()}s）`);
    if (env.navigator && env.navigator.mediaSession) {
      assert.equal(env.navigator.mediaSession.metadata, null, '严禁向系统任务栏/通知栏注册任何浏览器播放器元数据卡片');
      assert.equal(env.navigator.mediaSession.playbackState, 'none', '系统媒体栏状态必须保持静默抑制为 none');
    }
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});
