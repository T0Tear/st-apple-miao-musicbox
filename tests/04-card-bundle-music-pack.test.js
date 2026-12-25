import test from 'node:test';
import assert from 'node:assert/strict';

import { EMBED_VAR_KEY, PACK_FORMAT_SIGNATURE } from '../src/core/constants.js?v=1.2.17';
import { createAppStore } from '../src/core/store.js?v=1.2.17';
import { createIdbAdapter, makeMemoryIdbBackend } from '../src/storage/idb-adapter.js?v=1.2.17';
import { createTavernDiskStore, blobToBase64 } from '../src/storage/tavern-disk-store.js?v=1.2.17';
import { createTrackRepository } from '../src/storage/track-repository.js?v=1.2.17';
import { createFolderRepository } from '../src/storage/folder-repository.js?v=1.2.17';
import { createSettingsRepository } from '../src/storage/settings-repository.js?v=1.2.17';
import { createAudioFetcher } from '../src/audio/audio-fetcher.js?v=1.2.17';
import { createUrlCacheManager } from '../src/audio/url-cache-manager.js?v=1.2.17';
import {
  resolveActiveTargetScope,
  createLibraryService
} from '../src/domain/library-service.js?v=1.2.17';
import { createCardBundleService } from '../src/domain/card-bundle-service.js?v=1.2.17';
import {
  parseLargeBgmPackStreaming,
  createMusicPackService
} from '../src/domain/music-pack-service.js?v=1.2.17';
import {
  installMockBrowserEnv,
  makeValidMp3Bytes
} from './helpers/mock-browser-env.js?v=1.2.17';

test('Bug 5 回归测试：从缓存页跨角色检视编辑（inspectCharOverride）时，URL 导入与新建分类作用于目标被检视角色', async () => {
  const env = installMockBrowserEnv();
  try {
    const store = createAppStore({ key: 'char::alice.png', name: '爱丽丝', isCharacter: true });
    // 模拟用户在爱丽丝聊天窗口中，从缓存页点击跳转检视「塞拉菲娜」歌单
    store.setState({
      viewScopeKey: null,
      inspectCharOverride: {
        key: 'char::seraphina.png',
        name: '塞拉菲娜',
        isCharacter: true
      }
    });

    const target = resolveActiveTargetScope(store.getState());
    assert.equal(target.key, 'char::seraphina.png');
    assert.equal(target.name, '塞拉菲娜');

    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend() });
    const diskStore = createTavernDiskStore({ getSTContext: () => env.stContext, fetchFn: async () => ({ ok: false }) });
    const trackRepo = createTrackRepository({ idb, diskStore });
    const folderRepo = createFolderRepository({ idb, trackRepo });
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

    await libService.reloadViewTracks();
    store.setState({
      folderDraftLabel: '塞拉菲娜圣歌',
      folderDraftColor: '#38bdf8',
      folderDraftKeywords: '圣歌, 祈祷'
    });
    const newFolderId = await libService.saveCustomOrEditedFolder(false);
    assert.ok(newFolderId.startsWith('char::seraphina.png::'), `分类 ID 应绑定到被检视角色: ${newFolderId}`);

    const added = await libService.addExternalUrlTracks(
      'https://files.catbox.moe/seraphina_theme.mp3',
      '圣洁咏叹调',
      newFolderId
    );
    assert.equal(added, 1);

    const seraTracks = await trackRepo.getTracksByChar('char::seraphina.png', '塞拉菲娜');
    const aliceTracks = await trackRepo.getTracksByChar('char::alice.png', '爱丽丝');
    assert.equal(seraTracks.length, 1);
    assert.equal(seraTracks[0].title, '圣洁咏叹调');
    assert.equal(aliceTracks.length, 0, '后台正在聊天的爱丽丝曲库绝不能被误写入');
  } finally {
    env.cleanup();
  }
});

test('作者随卡打包预检（HTTP 自动实测升级 HTTPS + 失败跳过）与玩家随卡静默解包（离线剔除非白名单外链零联网）', async () => {
  const env = installMockBrowserEnv();
  try {
    const mp3Bytes = makeValidMp3Bytes(512);
    const networkRequests = [];

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      networkRequests.push(u);
      if (u === 'https://files.catbox.moe/upgradable_song.mp3') {
        return {
          ok: true,
          status: 206,
          url: u,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : '512') },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0),
          blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
        };
      }
      if (u === '/api/files/upload') {
        const body = JSON.parse(init.body);
        return { ok: true, status: 200, json: async () => ({ path: `/user/files/${body.name}` }) };
      }
      return { ok: false, status: 404 };
    };

    const store = createAppStore({ key: 'char::alice.png', name: '爱丽丝', avatar: 'alice.png', isCharacter: true });
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend() });
    const diskStore = createTavernDiskStore({ getSTContext: () => env.stContext, fetchFn: mockFetch });
    const trackRepo = createTrackRepository({ idb, diskStore });
    const folderRepo = createFolderRepository({ idb, trackRepo });
    const settingsRepo = createSettingsRepository({ idb });
    const audioFetcher = createAudioFetcher({ fetchFn: mockFetch });
    const cardService = createCardBundleService({
      store,
      trackRepo,
      folderRepo,
      settingsRepo,
      diskStore,
      audioFetcher,
      getSTContext: () => env.stContext,
      notify: () => {},
      reloadViewTracks: async () => {},
      getEffectiveBgmPool: async () => [],
      onSyncAiDirectorPrompt: () => {},
      fetchFn: mockFetch
    });

    // 1) 作者曲库包含 1 首可无损升级 HTTPS 的 Catbox HTTP 链接 + 1 首非白名单未知域名链接
    await trackRepo.saveTrackMeta({
      id: 'trk_http_catbox',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '可升级直链歌',
      originType: 'url',
      sourceType: 'url',
      url: 'http://files.catbox.moe/upgradable_song.mp3',
      mood: 'default'
    });
    await trackRepo.saveTrackMeta({
      id: 'trk_unlisted',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '陌生私有站歌曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://unknown-personal-blog.example.com/music.mp3',
      mood: 'default'
    });

    // 首次打包应弹出 pack_check 汇总弹窗，且 trk_http_catbox 已自动升级写回 https://
    const firstTry = await cardService.bundleIntoCharacterCard();
    assert.equal(firstTry, false);
    const subModal = store.getState().activeSubModal;
    assert.ok(subModal && subModal.type === 'pack_check');
    assert.equal(subModal.autoUpgradedItems.length, 1);
    assert.equal(subModal.validCount, 1);
    assert.equal(subModal.failedItems.length, 1);

    const upgradedInDb = await trackRepo.getTrackById('trk_http_catbox');
    assert.equal(upgradedInDb.url, 'https://files.catbox.moe/upgradable_song.mp3');

    // 作者选择「跳过失败歌曲继续打包」：成功写入角色卡扩展字段
    const secondTry = await cardService.bundleIntoCharacterCard({ skipFailedTracks: true });
    assert.equal(secondTry, true);
    const embeddedPack = env.stContext.characters[0].data.extensions[EMBED_VAR_KEY];
    assert.ok(embeddedPack);
    assert.equal(embeddedPack.tracks.length, 1);
    assert.equal(embeddedPack.tracks[0].url, 'https://files.catbox.moe/upgradable_song.mp3');

    // 2) 模拟恶意篡改角色卡 JSON，塞入非白名单追踪链接与内网 SSRF 链接，测试玩家端解包零网络请求剔除
    env.stContext.characterId = 1;
    const seraChar = { key: 'char::seraphina.png', name: '塞拉菲娜', avatar: 'seraphina.png', isCharacter: true };
    store.setState({ currentChar: seraChar });
    env.stContext.characters[1].data.extensions[EMBED_VAR_KEY] = {
      format: PACK_FORMAT_SIGNATURE,
      packId: 'pack_test_malicious_mix',
      tracks: [
        { title: '合法白名单曲', mood: 'calm', url: 'https://files.catbox.moe/trusted_ok.mp3' },
        { title: '恶意探针外链', mood: 'calm', url: 'https://evil-ip-logger.example.net/probe.mp3' },
        { title: '内网探测外链', mood: 'calm', url: 'http://192.168.1.1/router.mp3' }
      ]
    };

    // 2a) 若用户显式开启「初次进入新角色卡需手动确认」：首次进卡必须拦截并进入 pending 确认态，且零外部联网
    networkRequests.length = 0;
    const manualConfirmRes = await cardService.checkAndUnpackEmbedded(seraChar, { requireManualUrlConfirm: true });
    assert.equal(manualConfirmRes.unpacked, false, '开启手动确认时首次进新卡不得直接解包外链');
    assert.equal(manualConfirmRes.consentState && manualConfirmRes.consentState.status, 'pending');
    assert.equal(networkRequests.length, 0, '手动确认拦截阶段必须零外部网络请求');

    // 2b) 勾选「以后新卡不再提示」关闭手动确认（requireManualUrlConfirm: false）后：自动离线剔除非白名单/内网外链并解包合法白名单曲目，零外部联网
    const unpackRes = await cardService.checkAndUnpackEmbedded(seraChar, { requireManualUrlConfirm: false });
    assert.equal(unpackRes.unpacked, true, '合法白名单曲目应完成随卡静默解包');
    assert.equal(networkRequests.length, 0, '玩家静默解包阶段必须零外部网络请求');

    const seraImported = await trackRepo.getTracksByChar('char::seraphina.png', '塞拉菲娜');
    assert.equal(seraImported.length, 1);
    assert.equal(seraImported[0].title, '合法白名单曲');
  } finally {
    env.cleanup();
  }
});

test('独立音乐包 (.bgmpack.json) 4MB 分块流式解析器：无损流式解析含多首内嵌 Base64 音频与自定义分类的完整备份包', async () => {
  const b64Audio = await blobToBase64(new Blob([makeValidMp3Bytes(320)], { type: 'audio/mpeg' }));
  const samplePack = {
    format: PACK_FORMAT_SIGNATURE,
    packVersion: '8.0.0',
    packMode: 'all',
    customFolders: [
      { id: '__GLOBAL__::cf_rain', label: '雨夜咖啡馆', color: '#38bdf8', keywords: '雨声, 咖啡', scopeKey: '__GLOBAL__' }
    ],
    playerSettings: {
      theme: 'dark',
      colorPalette: 'vipgold',
      volume: 0.55
    },
    tracks: [
      {
        charKey: '__GLOBAL__',
        charName: '全局音乐：通用',
        title: '流式恢复第一曲',
        mood: '__GLOBAL__::cf_rain',
        url: 'https://files.catbox.moe/rain_cafe.mp3'
      },
      {
        charKey: 'char::alice.png',
        charName: '爱丽丝',
        title: '流式恢复内嵌第二曲',
        mood: 'default',
        mime: 'audio/mpeg',
        localFileName: 'embed2.mp3',
        b64: b64Audio
      }
    ]
  };

  const jsonStr = JSON.stringify(samplePack, null, 2);
  const packBlob = new Blob([jsonStr], { type: 'application/json' });

  let parsedHeader = null;
  const parsedTracks = [];
  await parseLargeBgmPackStreaming(
    packBlob,
    async (hdr) => {
      parsedHeader = hdr;
    },
    async (item, idx) => {
      parsedTracks.push({ idx, title: item.title, hasB64: Boolean(item.b64), url: item.url || '' });
    }
  );

  assert.ok(parsedHeader);
  assert.equal(parsedHeader.format, PACK_FORMAT_SIGNATURE);
  assert.equal(parsedHeader.customFolders.length, 1);
  assert.equal(parsedHeader.playerSettings.colorPalette, 'vipgold');
  assert.equal(parsedTracks.length, 2);
  assert.equal(parsedTracks[0].title, '流式恢复第一曲');
  assert.equal(parsedTracks[1].title, '流式恢复内嵌第二曲');
  assert.equal(parsedTracks[1].hasB64, true);

  // 同时验证通过 musicPackService.importMusicPackFile 完整导入至数据库
  const env = installMockBrowserEnv();
  try {
    const store = createAppStore({ key: 'char::alice.png', name: '爱丽丝', isCharacter: true });
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend() });
    const diskStore = createTavernDiskStore({
      getSTContext: () => env.stContext,
      fetchFn: async (u, init) => {
        if (u === '/api/files/upload') {
          const b = JSON.parse(init.body);
          return { ok: true, status: 200, json: async () => ({ path: `/user/files/${b.name}` }) };
        }
        return { ok: false, status: 404 };
      }
    });
    const trackRepo = createTrackRepository({ idb, diskStore });
    const folderRepo = createFolderRepository({ idb, trackRepo });
    const settingsRepo = createSettingsRepository({ idb });
    const packService = createMusicPackService({
      store,
      trackRepo,
      folderRepo,
      settingsRepo,
      diskStore,
      cardBundleService: null,
      notify: () => {},
      reloadViewTracks: async () => {},
      getEffectiveBgmPool: async () => [],
      onSyncAiDirectorPrompt: () => {}
    });

    const fileLike = new Blob([jsonStr], { type: 'application/json' });
    fileLike.name = 'backup.bgmpack.json';
    const importedCnt = await packService.importMusicPackFile(fileLike, 'keep');
    assert.equal(importedCnt, 2);
    const allTracks = await trackRepo.getAllTracks();
    assert.equal(allTracks.length, 2);
  } finally {
    env.cleanup();
  }
});
