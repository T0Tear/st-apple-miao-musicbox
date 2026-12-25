import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { VERSION, ROOT_HOST_ID, EMBED_VAR_KEY } from '../src/core/constants.js?v=1.2.19';
import { extractTitleFromUrl } from '../src/core/utils.js?v=1.2.19';
import { normalizeAudioUrl } from '../src/security/url-normalizer.js?v=1.2.19';
import { classifyCardShareAudioUrl } from '../src/security/url-policy-guard.js?v=1.2.19';
import { createAudioFetcher } from '../src/audio/audio-fetcher.js?v=1.2.19';
import { parseBatchUrlInputDetailed } from '../src/domain/library-service.js?v=1.2.19';
import { makeMemoryIdbBackend } from '../src/storage/idb-adapter.js?v=1.2.19';
import { createHostController } from '../index.js?v=1.2.19';
import { installMockBrowserEnv, makeValidMp3Bytes } from './helpers/mock-browser-env.js?v=1.2.19';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('T08-01: Bug 1 修复验证 —— 第三方非白名单 HTTP 外链随卡打包自动实测升级 HTTPS（含降级重定向与内网重定向硬拦截）', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const mp3Bytes = makeValidMp3Bytes(512);
    const probedUrls = [];

    const mockFetch = async (url, init = {}) => {
      const u = String(url || '');
      probedUrls.push(u);
      if (u === 'https://cdn.indie-ost.example.com/bgm/opening.mp3') {
        return {
          ok: true,
          status: 206,
          url: u,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : '512') },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0)
        };
      }
      if (u === 'https://downgrade.indie-ost.example.com/bgm/song.mp3') {
        // 模拟服务端把 HTTPS 降级重定向回明文 HTTP -> 必须拦截不予升级
        return {
          ok: true,
          status: 200,
          url: 'http://downgrade.indie-ost.example.com/bgm/song.mp3',
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : '512') },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0)
        };
      }
      if (u === 'https://ssrf-redirect.indie-ost.example.com/bgm/song.mp3') {
        // 模拟重定向到内网地址 -> 必须硬拦截
        return {
          ok: true,
          status: 200,
          url: 'https://127.0.0.1/secret.mp3',
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : '512') },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0)
        };
      }
      if (u.includes('/api/characters/merge-attributes')) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, text: async () => '' };
    };

    // 1) 单元级验证 verifyUpgradedHttpsAudioReachable({ allowCustomPublic: true })
    const fetcher = createAudioFetcher({ fetchFn: mockFetch });
    const clsHttp = classifyCardShareAudioUrl('http://cdn.indie-ost.example.com/bgm/opening.mp3');
    assert.equal(clsHttp.canAuthorForcePack, true);
    assert.equal(clsHttp.httpsUpgradeCandidateUrl, 'https://cdn.indie-ost.example.com/bgm/opening.mp3');

    const okUpgrade = await fetcher.verifyUpgradedHttpsAudioReachable(clsHttp.httpsUpgradeCandidateUrl, {
      allowCustomPublic: true
    });
    assert.equal(okUpgrade.ok, true, '支持 HTTPS 的第三方公网音频源必须通过实测探测');
    assert.equal(okUpgrade.httpsUrl, 'https://cdn.indie-ost.example.com/bgm/opening.mp3');

    const badDowngrade = await fetcher.verifyUpgradedHttpsAudioReachable(
      'https://downgrade.indie-ost.example.com/bgm/song.mp3',
      { allowCustomPublic: true }
    );
    assert.equal(badDowngrade.ok, false, '重定向降级回明文 HTTP 的第三方链接严禁误判为 HTTPS 升级成功');

    const badSsrfRedirect = await fetcher.verifyUpgradedHttpsAudioReachable(
      'https://ssrf-redirect.indie-ost.example.com/bgm/song.mp3',
      { allowCustomPublic: true }
    );
    assert.equal(badSsrfRedirect.ok, false, '重定向至内网地址的链接必须被硬拦截');

    // 2) 全链路验证作者随卡打包预检自动将第三方 http:// 升级为 https:// 并写入角色卡
    env.stContext.characters = [{ name: '测试作者卡', avatar: 'author_card.png', data: { extensions: {} } }];
    env.stContext.characterId = 0;
    env.window.this_chid = 0;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();
    const { libraryService, cardBundleService, trackRepo, store } = ctrl.__internal;

    await libraryService.addExternalUrlTracks(
      '自建站明文曲 | 默认 / 日常 | http://cdn.indie-ost.example.com/bgm/opening.mp3',
      '',
      'default'
    );
    const firstTry = await cardBundleService.bundleIntoCharacterCard();
    assert.equal(firstTry, false, '第三方公网外链首次打包应弹分级确认窗');
    const sub = store.getState().activeSubModal;
    assert.equal(sub && sub.type, 'pack_check');
    assert.equal(sub.autoUpgradedItems.length, 1, '第三方明文 HTTP 外链应实测自动无损升级为 HTTPS');
    assert.equal(sub.autoUpgradedItems[0].toUrl, 'https://cdn.indie-ost.example.com/bgm/opening.mp3');

    const updatedTracks = await trackRepo.getTracksByChar('char::author_card.png', '');
    assert.equal(updatedTracks[0].url, 'https://cdn.indie-ost.example.com/bgm/opening.mp3', '曲库记录同步升级为 HTTPS');

    const packOk = await cardBundleService.bundleIntoCharacterCard({ allowCustomPublicUrls: true });
    assert.equal(packOk, true);
    const writtenPack = env.stContext.characters[0].data.extensions[EMBED_VAR_KEY];
    assert.equal(writtenPack.tracks[0].url, 'https://cdn.indie-ost.example.com/bgm/opening.mp3');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('T08-02: Bug 2 修复验证 —— Google Drive 直链转换（保留 resourcekey）与歌名提取、.php 接口默认命名及含竖线《歌名 | Live》分享话术无损解析', () => {
  // 1) Google Drive 多形态链接归一化与 resourcekey 保留
  const gdLegacy =
    'https://drive.google.com/file/d/0B9xYzAbCdEfGhIjKlMnOpQrStUv/view?usp=sharing&resourcekey=0-rkPublicKey99';
  const normGdLegacy = normalizeAudioUrl(gdLegacy);
  assert.equal(
    normGdLegacy,
    'https://drive.google.com/uc?export=download&id=0B9xYzAbCdEfGhIjKlMnOpQrStUv&resourcekey=0-rkPublicKey99',
    'Google Drive 旧版分享链转换必须保留 resourcekey 参数防止 403'
  );
  assert.equal(
    extractTitleFromUrl(normGdLegacy, 1),
    'Google云盘_0B9xYzAb',
    '未填曲名导入 Google Drive 链接时默认歌名不得再误设为 "uc"'
  );

  const gdOpen = 'https://drive.google.com/open?id=1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs';
  assert.equal(
    normalizeAudioUrl(gdOpen),
    'https://drive.google.com/uc?export=download&id=1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs'
  );

  // 2) 动态音频脚本接口默认歌名提取
  assert.equal(
    extractTitleFromUrl('https://music.example.org/api.php?id=998&type=mp3', 2),
    '外链音频_998',
    '通用 api.php 接口应提取参数标识作为默认歌名而非全部叫 "api"'
  );
  assert.equal(
    extractTitleFromUrl('https://music.example.org/stream/moonlight_sonata.php', 3),
    'moonlight_sonata',
    '具名动态脚本仍保留语义化文件名'
  );

  // 3) 歌名含竖线 `|` 的 App 分享文案 vs 批量三列竖线语法互不干扰
  const folders = [
    { id: 'default', label: '默认 / 日常', keywords: '' },
    { id: 'romance', label: '浪漫 / 暧昧', keywords: '' }
  ];
  const batchInput = [
    '分享歌手的单曲《星茶会 | Live版》: https://files.catbox.moe/star_tea.mp3 (来自@音乐客户端)',
    '片尾主题曲 | 浪漫 / 暧昧 | 分享单曲《夜航星 | Acoustic》: https://y.music.163.com/m/song?id=1931154980',
    'https://drive.google.com/file/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs/view?usp=sharing'
  ].join('\n');

  const parsed = parseBatchUrlInputDetailed(batchInput, '', 'auto', folders);
  assert.equal(parsed.failedItems.length, 0);
  assert.equal(parsed.validItems.length, 3);
  assert.equal(parsed.validItems[0].title, '星茶会 | Live版', '书名号内的竖线不得被误当作批量列分隔符截断');
  assert.equal(parsed.validItems[0].url, 'https://files.catbox.moe/star_tea.mp3');
  assert.equal(parsed.validItems[1].title, '片尾主题曲', '书名号外的顶层三列竖线批量格式依然精准生效');
  assert.equal(parsed.validItems[1].mood, 'romance');
  assert.equal(parsed.validItems[1].url, 'https://music.163.com/song/media/outer/url?id=1931154980.mp3');
  assert.equal(parsed.validItems[2].title, 'Google云盘_1BxiMVs0');
});

test('T08-03: Bug 3 修复验证 —— 后端 413 写卡失败走客户端直写导出兜底时：导出文件完整含歌、内存零残留 Base64、状态诚实提示且可一键清除', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  const origCreateObjUrl = globalThis.URL.createObjectURL;
  const exportedBlobs = [];
  globalThis.URL.createObjectURL = (b) => {
    exportedBlobs.push(b);
    return origCreateObjUrl ? origCreateObjUrl(b) : 'blob:mock-export';
  };

  try {
    const mp3Bytes = makeValidMp3Bytes(16384);
    const uploadedFiles = new Map();
    const toasts = [];
    env.window.toastr = {
      info: (m) => toasts.push(String(m)),
      success: (m) => toasts.push(String(m)),
      warning: (m) => toasts.push(String(m)),
      error: (m) => toasts.push(String(m))
    };

    env.stContext.characters = [{ name: '大音频测试卡', avatar: 'big_audio_card.png', data: { extensions: {} } }];
    env.stContext.characterId = 0;
    env.window.this_chid = 0;
    env.stContext.writeExtensionField = undefined;

    const mockFetch = async (url, init = {}) => {
      const u = String(url || '');
      if (u === '/api/files/upload') {
        const body = JSON.parse(init.body || '{}');
        const p = `/user/files/${body.name}`;
        uploadedFiles.set(p, body.data);
        return { ok: true, status: 200, json: async () => ({ path: p }) };
      }
      if (u.startsWith('/user/files/')) {
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0),
          blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
        };
      }
      if (u.includes('/api/characters/merge-attributes')) {
        return { ok: false, status: 413 };
      }
      if (u.includes('/api/characters/export')) {
        const bareJson = JSON.stringify({
          name: '大音频测试卡',
          spec: 'chara_card_v2',
          spec_version: '2.0',
          data: { name: '大音频测试卡', extensions: {} }
        });
        return { ok: true, status: 200, blob: async () => new Blob([bareJson], { type: 'application/json' }) };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, text: async () => '' };
    };

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();
    const { libraryService, cardBundleService, store, uiShell } = ctrl.__internal;

    const locFile = Object.assign(new Blob([mp3Bytes], { type: 'audio/mpeg' }), { name: '剧场主题曲.mp3' });
    await libraryService.importLocalAudioFiles([{ handle: null, file: locFile }]);

    const expOk = await cardBundleService.bundleAndExportCharacterCard('json', false, { embedLocalFiles: true });
    assert.equal(expOk, true);
    assert.equal(exportedBlobs.length, 1);

    // 1) 导出的本地下载文件必须完整携带内嵌 Base64 音频
    const downloadedObj = JSON.parse(await exportedBlobs[0].text());
    assert.equal(downloadedObj.data.extensions[EMBED_VAR_KEY].tracks.length, 1);
    assert.ok(downloadedObj.data.extensions[EMBED_VAR_KEY].tracks[0].b64.length > 20000);

    // 2) 酒馆内存原始角色对象不得被虚假塞入未落盘的 packObj，且 bundledInfoCache 中不得驻留多 MB Base64 字符串
    assert.equal(
      env.stContext.characters[0].data.extensions[EMBED_VAR_KEY],
      undefined,
      '服务端写入失败时不得污染宿主内存角色卡 data.extensions'
    );
    const memSummary = store.getState().bundledInfoCache;
    assert.ok(memSummary && memSummary._clientExportOnly === true, '应标记为仅写入导出文件状态');
    assert.equal(
      memSummary.tracks.some((t) => Boolean(t.b64)),
      false,
      '内存摘要必须立即剥离并释放大体积 Base64 字符串防止内存常驻膨胀'
    );

    // 3) 作者专区界面诚实提示“已写入导出文件 · 酒馆本地原卡保持轻量未改动”，且点击清除可干净重置状态而不报错
    ctrl.openModal('pack');
    uiShell.refreshUI({ forceFullBody: true });
    const sr = env.document.getElementById(ROOT_HOST_ID).shadowRoot;
    const overviewTxt = sr.querySelector('[data-role="author-pack-char-overview"]').textContent;
    assert.ok(
      overviewTxt.includes('已写入导出文件 1 首随卡配乐') && overviewTxt.includes('酒馆本地原卡保持轻量未改动'),
      `界面应如实说明酒馆本地原卡未改动，实际: ${overviewTxt}`
    );

    const clearRes = await cardBundleService.clearBundledCardData();
    assert.equal(clearRes, true, '即使后端 merge-attributes 返回 413，仅客户端导出摘要也应支持一键清除重置');
    assert.equal(store.getState().bundledInfoCache, null);
  } finally {
    globalThis.URL.createObjectURL = origCreateObjUrl;
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('T08-04: 玩家进卡分级安全闭环回归 —— 默认首次确认下混合卡（白名单 + 第三方公网外链 + 内网攻击链）零偷跑与分级授权验证', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    const mp3Bytes = makeValidMp3Bytes(512);
    const networkHits = [];
    const mockFetch = async (url) => {
      const u = String(url || '');
      if (u.startsWith('http://') || u.startsWith('https://')) {
        networkHits.push(u);
      }
      if (
        u === 'https://files.catbox.moe/safe_whitelist.mp3' ||
        u === 'https://audio.custom-studio.example.net/ost.mp3'
      ) {
        return {
          ok: true,
          status: 200,
          url: u,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'audio/mpeg' : '512') },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0)
        };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, text: async () => '' };
    };

    env.stContext.characters = [
      {
        name: '分级解包角色',
        avatar: 'tiered_unpack.png',
        create_date: '2026-12-25',
        data: {
          extensions: {
            [EMBED_VAR_KEY]: {
              packId: 'pk_tiered_1218',
              tracks: [
                { title: '白名单配乐', mood: 'default', sourceType: 'url', url: 'https://files.catbox.moe/safe_whitelist.mp3' },
                { title: '第三方自建站配乐', mood: 'default', sourceType: 'url', url: 'https://audio.custom-studio.example.net/ost.mp3' },
                { title: '恶意内网探测链', mood: 'default', sourceType: 'url', url: 'http://192.168.1.1/admin.mp3' }
              ]
            }
          }
        }
      }
    ];
    env.stContext.characterId = 0;
    env.window.this_chid = 0;

    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await ctrl.init();
    const { store, cardBundleService, libraryService, playbackEngine } = ctrl.__internal;

    // 1) 未点击确认前：0 外网请求、0 曲目入库
    assert.deepEqual(networkHits, [], '玩家未点确认前严禁发出任何外网请求');
    assert.equal(store.getState().tracks.length, 0);
    assert.equal(store.getState().pendingCardPackConsent?.status, 'pending');

    // 2) 玩家点击首次「载入」(approve)：仅白名单曲目入库，第三方外链进入 risky_confirm 待知情确认，内网链被硬拦截
    const step1 = await cardBundleService.checkAndUnpackEmbedded(store.getState().currentChar, { action: 'approve' });
    await libraryService.reloadViewTracks();
    assert.equal(store.getState().tracks.length, 1);
    assert.equal(store.getState().tracks[0].title, '白名单配乐');
    assert.equal(step1.consentState?.status, 'risky_confirm');
    assert.equal(step1.consentState?.riskyUrlItems.length, 1);
    assert.equal(step1.consentState?.hardBlockedItems.length, 1);

    // 3) 玩家知情确认载入第三方公网外链 (approve_with_risky)：第三方公网外链入库并可正常播放，恶意内网探测链永久丢弃且 0 请求
    const step2 = await cardBundleService.checkAndUnpackEmbedded(store.getState().currentChar, {
      action: 'approve_with_risky'
    });
    await libraryService.reloadViewTracks();
    assert.equal(step2.consentState, null);
    assert.equal(store.getState().tracks.length, 2);
    const customTrk = store.getState().tracks.find((t) => t.title === '第三方自建站配乐');
    assert.ok(customTrk);
    await playbackEngine.playTrack(customTrk, '手动点播', { forceReplay: true });
    assert.equal(store.getState().isPlaying, true);
    assert.equal(
      networkHits.some((u) => u.includes('192.168.1.1')),
      false,
      '内网 SSRF 地址在任何确认阶段均严禁发起请求'
    );
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('T08-05: 应用内全界面中文说明与实际功能一致性巡检（缓存页 🛠️/🗑️ 说明、说明书瘦身指引、出厂重置描述、TTS 25% 默认值与导入占位提示）', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: async () => ({ ok: false, status: 404 })
    });
    await ctrl.init();
    const { store, uiShell } = ctrl.__internal;
    const sr = env.document.getElementById(ROOT_HOST_ID).shadowRoot;

    // 1) 核验缓存页展开说明：准确描述每首歌右侧 🛠️ 跳回编辑 + 🗑️ 单次确认删除/免确认清缓存，无旧版“统一在作者模式删除”误导文案
    ctrl.openModal('cache');
    store.setState({ activeSubModal: null, cacheOverviewDetailOpen: true });
    uiShell.refreshUI({ forceFullBody: true });
    const cacheFullDesc = sr.querySelector('[data-role="cache-overview-full-desc"]');
    assert.ok(cacheFullDesc, '缓存总览展开说明应正常渲染');
    assert.ok(
      cacheFullDesc.textContent.includes('🛠️') &&
        cacheFullDesc.textContent.includes('🗑️') &&
        cacheFullDesc.textContent.includes('单次确认'),
      '缓存总览说明必须与下方曲目行实际提供的 🛠️ + 🗑️ 按钮行为完全一致'
    );
    assert.equal(
      cacheFullDesc.textContent.includes('统一在作者模式删除'),
      false,
      '缓存总览说明不得残留“统一在作者模式删除”过期表述'
    );

    // 2) 核验设置页详细说明模式、说明书、TTS 默认 25% 显示与出厂重置确认框文案
    ctrl.openModal('plot');
    store.setState({
      settings: Object.assign({}, store.getState().settings, { showDetailedHints: true }),
      expandedSettingSecs: {
        appearance: true,
        playback: true,
        factory_reset: true,
        guide_docs: true,
        ext_user_manual: true
      }
    });
    uiShell.refreshUI({ forceFullBody: true });
    const settingsTxt = sr.querySelector('[data-region="body"]').textContent;
    assert.ok(
      settingsTxt.includes('查看卡库中已写入音乐的角色卡') && settingsTxt.includes('自动同步瘦身'),
      '设置页使用说明书第 5 条应同步包含角色卡删歌自动瘦身与全卡库扫描清除指引'
    );
    assert.ok(
      settingsTxt.includes('25%'),
      'TTS 朗读压低比例默认显示应与出厂默认配置 (25%) 严格一致'
    );
    assert.ok(
      settingsTxt.includes('开启屏幕悬浮图标与迷你条'),
      '恢复出厂设置说明应准确写明默认开启屏幕悬浮图标与迷你条，避免误导用户以为悬浮球会被关闭'
    );
    assert.equal(
      settingsTxt.includes('仅在 QR助手 显示快捷按键'),
      false,
      '不得残留容易产生歧义的“仅在 QR助手 显示快捷按键”旧表述'
    );

    // 打开恢复出厂设置确认弹窗核验
    store.setState({ activeSubModal: { type: 'reset_confirm' } });
    uiShell.refreshUI({ forceFullBody: true });
    const resetModal = sr.querySelector('[data-role="reset-confirm-modal"]');
    assert.ok(resetModal && resetModal.textContent.includes('开启屏幕悬浮图标与迷你条'));
    assert.equal(resetModal.textContent.includes('仅显示 QR助手 快捷按键'), false);
    store.setState({ activeSubModal: null });

    // 3) 核验曲库 URL 导入抽屉占位文案、外链规则指南精确表述与作者模式按钮提示
    ctrl.openModal('library');
    store.setState({ urlDrawerOpen: true, urlGuideOpen: true });
    uiShell.refreshUI({ forceFullBody: true });
    const urlTextarea = sr.querySelector('[data-role="url-draft-text"]');
    const urlPh = urlTextarea ? urlTextarea.getAttribute('placeholder') : '';
    assert.ok(urlPh.includes('《星夜序曲》') && urlPh.includes('demo01.mp3'), 'URL 导入占位示例应使用虚构无版权风险示范');
    assert.equal(urlPh.includes('夜航星') || urlPh.includes('1931154980') || urlPh.includes('163.com'), false, '占位示例不得包含真实商业歌曲名或 163.com 示例 ID');
    const guideTxt = sr.querySelector('[data-role="url-import-drawer"]').textContent;
    assert.ok(guideTxt.includes('玩家载入后免额外风险弹窗直接听歌'), '推荐表标题应准确表述免额外风险弹窗');
    assert.ok(guideTxt.includes('填写公网 http:// 打包时会自动实测无损升级为 https://'), '指南应准确说明公网 HTTP 自动实测升级 HTTPS');
    assert.ok(guideTxt.includes('仅试听段或无法播放'), '推荐表应如实说明 VIP 收费曲仅试听段或无法播放');
    const titleInp = sr.querySelector('[data-role="url-draft-title"]');
    assert.ok(
      titleInp && titleInp.getAttribute('placeholder').includes('《歌名》'),
      '单首曲名占位提示应同步体现《歌名》自动提取能力'
    );
    const authorBtn = sr.querySelector('[data-act="toggle-author-mode"]');
    assert.ok(
      authorBtn && authorBtn.getAttribute('title').includes('下载外链'),
      '作者模式按钮悬停提示应准确反映作者模式实际专有功能'
    );
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('T08-06: 全仓版本号 v1.2.19 一致性与配套文档历史残留清零巡检', () => {
  assert.equal(VERSION, '1.2.19');
  const manifest = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'manifest.json'), 'utf8'));
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  assert.equal(manifest.version, '1.2.19');
  assert.equal(pkg.version, '1.2.19');
  assert.equal(pkg.description.includes('1.0.8'), false, 'package.json description 不得残留旧版 1.0.8');
  assert.ok(pkg.description.includes('1.2.19'));

  const readme = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('v1.2.19'), 'README.md 标题与正文须同步为 v1.2.19');
  assert.equal(
    readme.includes('5 处提供实心红色'),
    false,
    'README.md 不得再残留已移除的 5 处实心红批量删本地按钮与两轮确认旧说明'
  );

  const manualGuide = fs.readFileSync(path.join(PROJECT_ROOT, 'tests/MANUAL_ACCEPTANCE_GUIDE.md'), 'utf8');
  assert.ok(manualGuide.includes('v1.2.19'), '人工验收手册须同步更新至 v1.2.19');
  assert.equal(
    manualGuide.includes('5 处实心红'),
    false,
    '人工验收手册不得残留已退役的 5 处批量删除本地导入验收项'
  );
  assert.equal(
    manualGuide.includes('收藏至全局'),
    false,
    '人工验收手册不得残留已退役的收藏至全局验收项'
  );
});
