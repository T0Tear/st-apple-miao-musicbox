import test from 'node:test';
import assert from 'node:assert/strict';

import { createEventBus } from '../src/core/event-bus.js?v=8.0.11';
import { createAppStore } from '../src/core/store.js?v=8.0.11';
import { createIdbAdapter, makeMemoryIdbBackend } from '../src/storage/idb-adapter.js?v=8.0.11';
import { createTavernDiskStore } from '../src/storage/tavern-disk-store.js?v=8.0.11';
import { createTrackRepository } from '../src/storage/track-repository.js?v=8.0.11';
import { createSettingsRepository } from '../src/storage/settings-repository.js?v=8.0.11';
import { createAudioFetcher } from '../src/audio/audio-fetcher.js?v=8.0.11';
import { createUrlCacheManager } from '../src/audio/url-cache-manager.js?v=8.0.11';
import { createAudioDeck } from '../src/audio/audio-deck.js?v=8.0.11';
import { createPlaybackEngine } from '../src/audio/playback-engine.js?v=8.0.11';
import {
  evaluateTrackSceneRule,
  createPlotDirectorService
} from '../src/domain/plot-director.js?v=8.0.11';
import { createFloorHistoryService } from '../src/domain/floor-history.js?v=8.0.11';
import {
  installMockBrowserEnv,
  MockAudioContext,
  makeValidMp3Bytes
} from './helpers/mock-browser-env.js?v=8.0.11';

test('Bug 1 回归测试：AudioDeck 快速跨曲切换必须清理旧曲预解码缓冲，绝不允许旧歌缓冲劫持新歌', async () => {
  const env = installMockBrowserEnv();
  try {
    const audioCtx = new MockAudioContext();
    const deck = createAudioDeck({
      getSharedAudioCtx: () => audioCtx,
      tryResumeSharedAudioCtx: () => {}
    });

    deck.loadTrackSource('https://files.catbox.moe/songA.mp3', 1.0, 0);
    deck.pendingWaUpgradeBuffer = audioCtx.createBuffer(2, 44100, 44100);
    deck.pendingWaSrcLabel = 'https://files.catbox.moe/songA.mp3';
    deck.pendingWaTrackId = 'trk_A';

    deck.loadTrackSource('https://files.catbox.moe/songB.mp3', 1.0, 0);

    assert.equal(deck.pendingWaUpgradeBuffer, null, '切歌时必须清空旧曲预解码缓冲区');
    assert.equal(deck.pendingWaSrcLabel, '', '切歌时必须清空旧曲源标签');
    assert.equal(deck.pendingWaTrackId, '', '切歌时必须清空旧曲 Track ID');
    deck.releaseBuffer();
  } finally {
    env.cleanup();
  }
});

test('Bug 2 回归测试：删除正在播放的歌曲自动平滑续播下一首；暂停时删歌绝不误锁启动自播', async () => {
  const env = installMockBrowserEnv();
  let engine = null;
  try {
    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      url: 'https://files.catbox.moe/demo.mp3',
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
      arrayBuffer: async () => mp3Bytes.buffer.slice(0),
      blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
    });

    const store = createAppStore({ key: 'char::alice.png', name: '爱丽丝', isCharacter: true });
    store.updateSettings({ crossfadeSec: 0 });
    const eventBus = createEventBus();
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend() });
    const diskStore = createTavernDiskStore({ getSTContext: () => env.stContext, fetchFn: mockFetch });
    const trackRepo = createTrackRepository({ idb, diskStore });
    const settingsRepo = createSettingsRepository({ idb });
    const audioFetcher = createAudioFetcher({ fetchFn: mockFetch });
    const urlCacheManager = createUrlCacheManager({ store, idb, trackRepo, notify: () => {} });

    const trk1 = {
      id: 'trk_1',
      charKey: 'char::alice.png',
      title: '第一首星夜',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/1.mp3',
      order: 0
    };
    const trk2 = {
      id: 'trk_2',
      charKey: 'char::alice.png',
      title: '第二首晨曦',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/2.mp3',
      order: 1
    };
    await trackRepo.saveTrackMeta(trk1);
    await trackRepo.saveTrackMeta(trk2);
    let livePool = [trk1, trk2];

    engine = createPlaybackEngine({
      store,
      eventBus,
      trackRepo,
      settingsRepo,
      diskStore,
      audioFetcher,
      urlCacheManager,
      getEffectivePoolSync: () => livePool,
      getEffectivePoolAsync: async () => livePool,
      notify: () => {},
      fetchFn: mockFetch
    });
    engine.mount();

    await engine.playTrack(trk1, '测试起播');
    assert.equal(store.getState().currentTrack.id, 'trk_1');
    assert.equal(store.getState().isPlaying, true);
    assert.equal(engine.hasUserManuallyStoppedSinceBoot(), false);

    await trackRepo.deleteTrackWithRefCleanup('trk_1');
    livePool = [trk2];
    await engine.handleActiveTracksDeleted(new Set(['trk_1']));

    assert.equal(store.getState().currentTrack.id, 'trk_2');
    assert.equal(store.getState().isPlaying, true);
    assert.equal(engine.hasUserManuallyStoppedSinceBoot(), false);

    await trackRepo.deleteTrackWithRefCleanup('trk_2');
    livePool = [];
    await engine.handleActiveTracksDeleted(new Set(['trk_2']));
    assert.equal(store.getState().currentTrack, null);
    assert.equal(store.getState().isPlaying, false);
    assert.equal(engine.hasUserManuallyStoppedSinceBoot(), false);
  } finally {
    if (engine) engine.destroy();
    env.cleanup();
  }
});

test('剧情导演引擎与楼层历史回档：[BGM: 曲名] 标签匹配、状态栏/MVU 规则求值、零 Token 关键词打分与删楼回退配乐', async () => {
  const env = installMockBrowserEnv();
  try {
    const sceneCtx = {
      flatText: '时间:深夜 | 地点:钟楼顶层',
      vars: {
        时间: '深夜',
        地点: '钟楼顶层',
        好感度: 75
      }
    };
    // evaluateTrackSceneRule 返回命中条件权重数（>0 即命中，0 即未命中）
    assert.equal(evaluateTrackSceneRule('时间:深夜 + 好感度>=60', sceneCtx), 2);
    assert.equal(evaluateTrackSceneRule('时间:正午, 好感度>=90', sceneCtx), 0);
    assert.equal(evaluateTrackSceneRule('时间:正午, 地点:钟楼 + 好感度>70', sceneCtx), 2);

    const store = createAppStore({ key: 'char::alice.png', name: '爱丽丝', isCharacter: true });
    store.updateSettings({
      enableKeywordSwitch: true,
      keywordThreshold: 2,
      enableSceneMvuSync: true,
      enableFloorRollback: true
    });
    const idb = createIdbAdapter({ customBackend: makeMemoryIdbBackend() });
    const settingsRepo = createSettingsRepository({ idb });

    const pool = [
      { id: 'trk_calm', title: '午后茶会', mood: 'calm', keywords: '阳光, 红茶, 微笑', sceneRule: '' },
      { id: 'trk_battle', title: '红莲剑舞', mood: 'battle', keywords: '拔剑, 杀气, 决战', sceneRule: '' }
    ];

    let activePlayed = null;
    let floorHist = null;

    const plotDirector = createPlotDirectorService({
      store,
      getChatContext: () => env.stContext,
      getEffectivePoolAsync: async () => pool,
      playTrack: async (track) => {
        activePlayed = track;
        store.setState({ currentTrack: track, isPlaying: true });
        await floorHist.recordFloorAudioState(null, track.id);
      },
      onFloorRollbackNeeded: () => floorHist.handleFloorDeletedOrRollback(),
      onDecorateChatTags: () => {}
    });

    floorHist = createFloorHistoryService({
      store,
      settingsRepo,
      getChatContext: () => env.stContext,
      getEffectivePoolAsync: async () => pool,
      onPlayRestoredTrack: async (track) => {
        activePlayed = track;
        store.setState({ currentTrack: track, isPlaying: true });
      },
      onInspectLatestMessageFallback: () => plotDirector.inspectLatestMessageAndSwitch()
    });

    env.stContext.chat.push({ is_user: false, mes: '阳光洒在桌面上，来喝杯红茶吧。[BGM: 午后茶会]' });
    await plotDirector.inspectLatestMessageAndSwitch();
    assert.equal(activePlayed.id, 'trk_calm');

    env.stContext.chat.push({ is_user: false, mes: '黑影骤然拔剑，凛冽的杀气笼罩了决战之地！' });
    await plotDirector.inspectLatestMessageAndSwitch();
    assert.equal(activePlayed.id, 'trk_battle');

    env.stContext.chat.pop();
    const rolledBack = await floorHist.handleFloorDeletedOrRollback();
    assert.equal(rolledBack, true);
    assert.equal(activePlayed.id, 'trk_calm');
  } finally {
    env.cleanup();
  }
});
