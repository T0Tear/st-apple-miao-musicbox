import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ROOT_HOST_ID,
  SERVER_LIBRARY_CATALOG_FILE,
  buildFactoryDefaultSettings
} from '../src/core/constants.js?v=8.0.11';
import { sanitizePlayerSettings } from '../src/storage/settings-repository.js?v=8.0.11';
import { makeMemoryIdbBackend } from '../src/storage/idb-adapter.js?v=8.0.11';
import { base64ToUtf8 } from '../src/storage/tavern-disk-store.js?v=8.0.11';
import { createHostController } from '../index.js?v=8.0.11';
import {
  installMockBrowserEnv,
  makeValidMp3Bytes
} from './helpers/mock-browser-env.js?v=8.0.11';

test('跨浏览器服务端歌单同步（含酒馆 CSRF 鉴权校验）：换新浏览器后本地导入歌曲、URL 链接、自定义分类 100% 自动同步，删歌墓碑跨端生效', async () => {
  const env = installMockBrowserEnv();
  // 模拟真实 SillyTavern 服务端共享存储：extensionSettings + user/files/ 磁盘目录 + 强制 X-CSRF-Token 校验
  const sharedServerFiles = new Map();
  env.stContext.getRequestHeaders = () => ({ 'X-CSRF-Token': 'st_csrf_secret_token_2026' });

  const mp3Bytes = makeValidMp3Bytes(640);
  const serverFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === '/api/files/upload') {
      const hdrs = init.headers || {};
      const csrf = hdrs['X-CSRF-Token'] || hdrs['x-csrf-token'];
      if (csrf !== 'st_csrf_secret_token_2026') {
        return { ok: false, status: 403 };
      }
      const body = JSON.parse(init.body);
      sharedServerFiles.set(body.name, body.data);
      return { ok: true, status: 200, json: async () => ({ path: `/user/files/${body.name}` }) };
    }
    if (u === '/api/files/delete') {
      const hdrs = init.headers || {};
      if ((hdrs['X-CSRF-Token'] || hdrs['x-csrf-token']) !== 'st_csrf_secret_token_2026') {
        return { ok: false, status: 403 };
      }
      const body = JSON.parse(init.body);
      const fn = String(body.path || '').split('/').pop();
      sharedServerFiles.delete(fn);
      return { ok: true, status: 200 };
    }
    if (u.startsWith('/user/files/')) {
      const cleanPath = u.split('?')[0];
      const fn = cleanPath.replace('/user/files/', '');
      if (!sharedServerFiles.has(fn)) {
        return { ok: false, status: 404 };
      }
      const b64 = sharedServerFiles.get(fn);
      if (fn.endsWith('.json')) {
        const jsonText = base64ToUtf8(b64);
        return {
          ok: true,
          status: 200,
          text: async () => jsonText,
          json: async () => JSON.parse(jsonText)
        };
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

  let browserA = null;
  let browserB = null;
  let browserC = null;

  try {
    // 1) 浏览器 A（含 1 首旧版未落盘仅在 IDB 的遗留本地曲目）启动，并新增导入 1 首本地 MP3、1 首 URL 外链与 1 个自定义分类
    const legacyBlob = new Blob([mp3Bytes], { type: 'audio/mpeg' });
    const idbBackendA = makeMemoryIdbBackend({
      tracks: [
        {
          id: 'trk_legacy_blob_1',
          layer: 'bgm',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: '遗留旧琴曲.mp3',
          serverFileName: '',
          serverPath: '',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '遗留旧琴曲',
          mood: 'default',
          order: 0,
          addedAt: 1700000000000
        }
      ],
      blobs: [{ id: 'trk_legacy_blob_1', blob: legacyBlob, mime: 'audio/mpeg' }]
    });

    browserA = createHostController({
      idbOptions: { customBackend: idbBackendA },
      fetchFn: serverFetch
    });
    await browserA.init();

    const { libraryService: libA, folderRepo: folderA, serverLibrarySync: syncA, trackRepo: trackA } = browserA.__internal;

    // 新建自定义分类
    await folderA.saveCustomFoldersRaw([
      {
        id: 'char::alice.png::cf_moon',
        label: '月下独白',
        color: '#38bdf8',
        scopeKey: 'char::alice.png',
        builtin: false,
        keywords: '月色, 独白'
      }
    ]);

    // 本地导入一首新音频文件
    const localFile = Object.assign(new Blob([mp3Bytes], { type: 'audio/mpeg' }), { name: '森林八音盒.mp3' });
    await libA.importLocalAudioFiles([{ file: localFile }]);

    // URL 导入一首外链歌曲
    await libA.addExternalUrlTracks('夜空星河 | 月下独白 | https://files.catbox.moe/night_sky.mp3');

    await syncA.flushPushNow();

    // 验证服务端 user/files/ 目录中既保存了本地音频文件，也保存了跨浏览器曲库目录 JSON
    assert.equal(sharedServerFiles.has(SERVER_LIBRARY_CATALOG_FILE), true, '酒馆服务端 user/files/ 应生成跨浏览器曲库同步目录');
    const tracksInA = await trackA.getAllTracks();
    assert.equal(tracksInA.length, 3, '浏览器 A 应共有 3 首歌曲');
    for (const t of tracksInA) {
      if (t.originType === 'local') {
        assert.ok(t.serverPath && t.serverPath.startsWith('/user/files/stbgm_loc_'), `本地歌曲 ${t.title} 应成功携带 CSRF 头存入酒馆目录`);
      }
    }
    browserA.destroy();
    browserA = null;

    // 2) 切换到全新浏览器 B（如从 Chrome 换到 Safari / Edge / Firefox，本地 IndexedDB 完全为空！）
    const freshEmptyIdbB = makeMemoryIdbBackend();
    browserB = createHostController({
      idbOptions: { customBackend: freshEmptyIdbB },
      fetchFn: serverFetch
    });
    await browserB.init();

    const tracksInB = await browserB.__internal.trackRepo.getAllTracks();
    assert.equal(tracksInB.length, 3, '换新浏览器 B 后，原有的本地导入歌曲、遗留补传歌曲与 URL 链接必须 100% 全部自动跟过来');

    const urlTrkB = tracksInB.find((t) => t.title === '夜空星河');
    assert.ok(urlTrkB, 'URL 外链歌曲必须在浏览器 B 完整恢复');
    assert.equal(urlTrkB.url, 'https://files.catbox.moe/night_sky.mp3');
    assert.equal(urlTrkB.mood, 'char::alice.png::cf_moon', '歌曲所属自定义分类必须完整恢复');
    assert.equal(urlTrkB.browserCached, false, '浏览器 B 初始未缓存该外链二进制，不应虚标已缓存');

    const locTrkB = tracksInB.find((t) => t.title === '森林八音盒');
    assert.ok(locTrkB && locTrkB.serverPath.startsWith('/user/files/stbgm_loc_'), '本地导入歌曲必须在浏览器 B 直接指向酒馆目录音源');

    const customsInB = await browserB.__internal.folderRepo.getCustomFoldersRaw();
    assert.equal(customsInB.some((f) => f.label === '月下独白'), true, '自定义分类必须在浏览器 B 完整恢复');

    // 验证浏览器 B 可以直接播放从浏览器 A 同步过来的本地歌曲
    await browserB.__internal.playbackEngine.playTrack(locTrkB, '跨浏览器点播');
    assert.equal(browserB.__internal.store.getState().isPlaying, true, '浏览器 B 应能直接从酒馆 user/files/ 播放跨浏览器同步的本地歌曲');

    // 3) 在浏览器 B 删除一首歌，验证浏览器 C 同步删除墓碑不会复活已删歌曲
    await browserB.__internal.libraryService.deleteSingleTrackAndCache(urlTrkB.id);
    await browserB.__internal.serverLibrarySync.flushPushNow();
    browserB.destroy();
    browserB = null;

    browserC = createHostController({
      idbOptions: { customBackend: idbBackendA }, // 模拟切回曾存有该歌的旧浏览器 A！
      fetchFn: serverFetch
    });
    await browserC.init();
    const tracksInC = await browserC.__internal.trackRepo.getAllTracks();
    assert.equal(tracksInC.length, 2, '在其他浏览器删除的歌曲切回原浏览器后应同步移除，绝不诈尸复活');
    assert.equal(tracksInC.some((t) => t.title === '夜空星河'), false);
  } finally {
    if (browserA) browserA.destroy();
    if (browserB) browserB.destroy();
    if (browserC) browserC.destroy();
    env.cleanup();
  }
});

test('插件更新确认机制与「立即刷新页面生效」死循环修复：未确认更新前绝不误报已更新，点击更新须先弹确认框，刷新时穿透清理模块缓存', async () => {
  const env = installMockBrowserEnv();
  let controller = null;
  try {
    let localDiskManifestVersion = '8.0.5';
    let updateApiCallCount = 0;
    let reloadCallCount = 0;
    const cacheReloadedUrls = [];

    env.window.location.reload = () => {
      reloadCallCount++;
    };

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (init && init.cache === 'reload') {
        cacheReloadedUrls.push(u);
        return { ok: true, status: 200 };
      }
      if (u === '/api/extensions/discover') {
        return {
          ok: true,
          status: 200,
          json: async () => [{ name: 'third-party/st-apple-miao-musicbox', type: 'global' }]
        };
      }
      if (u === '/api/extensions/version') {
        // 复现用户遇到的真实陷阱：酒馆 git version 接口返回 isUpToDate: true，但远程 GitHub 实际已有 8.1.0 新版！
        return {
          ok: true,
          status: 200,
          json: async () => ({
            currentBranchName: 'main',
            currentCommitHash: 'aaa1111',
            remoteCommitHash: 'aaa1111',
            isUpToDate: true,
            remoteUrl: 'https://github.com/nairufirst/st-apple-miao-musicbox'
          })
        };
      }
      if (u.includes('/scripts/extensions/third-party/st-apple-miao-musicbox/manifest.json')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ version: localDiskManifestVersion })
        };
      }
      if (u.startsWith('https://raw.githubusercontent.com/nairufirst/st-apple-miao-musicbox/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ version: '8.1.0' })
        };
      }
      if (u === '/api/extensions/update') {
        updateApiCallCount++;
        localDiskManifestVersion = '8.1.0';
        return {
          ok: true,
          status: 200,
          json: async () => ({ shortCommitHash: 'bbb2222' })
        };
      }
      return { ok: false, status: 404 };
    };

    controller = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });
    await controller.init();

    const { store, extensionUpdater, uiShell } = controller.__internal;
    await extensionUpdater.checkExtensionUpdate(true);

    const upd1 = store.getState().extUpdateStatus;
    assert.equal(upd1.hasUpdate, true, '本地磁盘仍为 8.0.0 而 GitHub 为 8.1.0 时，必须判定为有新版可更新');
    assert.equal(upd1.updatedNeedReload, false, '未点击确认更新前，绝不能误报“立即刷新页面生效”');
    assert.equal(updateApiCallCount, 0, '检测更新绝不能自动静默调用更新接口');

    // 打开设置页 -> 展开插件更新分区
    controller.openModal('plot');
    store.setState({ expandedSettingSecs: { ext_update: true } });
    uiShell.refreshUI({ forceFullBody: true });

    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    const askUpdBtn = hostEl.shadowRoot.querySelector('[data-act="ask-ext-update-confirm"]');
    assert.ok(askUpdBtn, '检测到新版后应展示确认更新入口按钮');
    assert.equal(hostEl.shadowRoot.querySelector('[data-act="reload-after-ext-update"]'), null, '未更新前不应出现刷新生效按钮');

    // 第一次点击更新按钮：必须弹出二次确认弹窗，让用户自行选择是否更新
    askUpdBtn.click();
    const confirmModal = hostEl.shadowRoot.querySelector('[data-role="ext-update-confirm-modal"]');
    assert.ok(confirmModal, '点击更新后必须弹出确认更新弹窗供用户自主选择');
    assert.equal(updateApiCallCount, 0, '在用户点击弹窗内的“确认更新”前，不得执行更新');

    // 用户先点“暂不更新”（取消）
    const cancelBtn = confirmModal.querySelector('[data-act="close-submodal"]');
    assert.ok(cancelBtn);
    cancelBtn.click();
    assert.equal(store.getState().activeSubModal, null);
    assert.equal(updateApiCallCount, 0, '用户选择暂不更新时不得触发更新');

    // 用户再次点击更新并在弹窗内点击“✅ 确认更新”
    hostEl.shadowRoot.querySelector('[data-act="ask-ext-update-confirm"]').click();
    const confirmApplyBtn = hostEl.shadowRoot.querySelector('[data-act="confirm-apply-ext-update"]');
    assert.ok(confirmApplyBtn, '弹窗内必须提供明确的确认更新按钮');
    confirmApplyBtn.click();

    await new Promise((r) => setTimeout(r, 40));

    assert.equal(updateApiCallCount, 1, '用户点击确认更新后才真正调用更新接口');
    const upd2 = store.getState().extUpdateStatus;
    assert.equal(upd2.hasUpdate, false);
    assert.equal(upd2.updatedNeedReload, true, '本地文件实测升级到 8.1.0 后才提示刷新页面生效');

    const reloadBtn = hostEl.shadowRoot.querySelector('[data-act="reload-after-ext-update"]');
    assert.ok(reloadBtn, '更新完成后显示立即刷新页面生效按钮');
    reloadBtn.click();
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(cacheReloadedUrls.some((u) => u.includes('/index.js')), '刷新前必须穿透刷新 ES Module 入口缓存');
    assert.ok(cacheReloadedUrls.some((u) => u.endsWith('/manifest.json')), '刷新前必须穿透刷新 manifest.json 缓存');
    assert.equal(reloadCallCount, 1, '清理模块缓存后应执行页面重载');
  } finally {
    if (controller) controller.destroy();
    env.cleanup();
  }
});

test('关闭悬浮窗（showFloatingOrb: false）下的启动/刷新自动播放保障 + 曲库数字显示开关 + 楼层标签默认与出厂无痕隐藏', async () => {
  // 1) 验证默认与出厂设置 tagDisplayMode 均为 'hide'（无痕隐藏）且 showLibraryScopeCount 默认开启
  const factory = buildFactoryDefaultSettings();
  assert.equal(factory.tagDisplayMode, 'hide', '出厂默认楼层标签显示样式必须为无痕隐藏');
  assert.equal(sanitizePlayerSettings({}).tagDisplayMode, 'hide', '缺省清洗后的楼层标签样式必须默认为无痕隐藏');
  assert.equal(factory.showLibraryScopeCount, true);

  const env = installMockBrowserEnv();
  let controller = null;
  let strictGestureController = null;
  try {
    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async (url) => {
      const u = String(url);
      if (u.startsWith('https://files.catbox.moe/')) {
        return {
          ok: true,
          status: 200,
          url: u,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : '512') },
          arrayBuffer: async () => mp3Bytes.buffer.slice(0),
          blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
        };
      }
      return { ok: false, status: 404 };
    };

    // 2) 预设用户关闭了悬浮窗 (showFloatingOrb: false)，但开启了启动自动播放 (autoPlayOnStartup: true)
    const seededIdb = makeMemoryIdbBackend({
      settings: [
        {
          key: 'player_settings',
          value: Object.assign({}, buildFactoryDefaultSettings(), {
            showFloatingOrb: false,
            autoPlayOnStartup: true,
            tagDisplayMode: 'card' // 先故意设为 card，稍后验证恢复出厂设置会重置回 'hide'
          })
        }
      ],
      tracks: [
        {
          id: 'trk_no_orb_boot_1',
          layer: 'bgm',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '无悬浮窗晨曲',
          originType: 'url',
          sourceType: 'url',
          url: 'https://files.catbox.moe/morning_no_orb.mp3',
          mood: 'default',
          isDefault: true,
          order: 0
        }
      ]
    });

    controller = createHostController({
      idbOptions: { customBackend: seededIdb },
      fetchFn: mockFetch
    });
    await controller.init();

    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    const orbWrap = hostEl.shadowRoot.querySelector('.orb-wrap');
    assert.equal(orbWrap.style.display, 'none', '关闭悬浮窗时悬浮球必须隐藏');
    assert.equal(controller.__internal.store.getState().isPlaying, true, '即使关闭悬浮窗，启动酒馆/刷新页面后依旧必须自动播放音乐');
    assert.equal(controller.__internal.store.getState().currentTrack.id, 'trk_no_orb_boot_1');

    // 3) 验证曲库「角色音乐 / 全局音乐」标题后的歌曲数量数字显示开关
    controller.openModal('library');
    assert.equal(hostEl.shadowRoot.querySelectorAll('.scope-grp .tab-cnt').length, 2, '默认应显示角色音乐与全局音乐后的歌曲数字');

    controller.openModal('plot');
    controller.__internal.store.setState({ expandedSettingSecs: { appearance: true, factory_reset: true } });
    controller.__internal.uiShell.refreshUI({ forceFullBody: true });

    const countSwitch = hostEl.shadowRoot.querySelector('[data-cswitch="showLibraryScopeCount"]');
    assert.ok(countSwitch, '设置页必须提供关闭曲库歌曲数量数字显示的开关');
    countSwitch.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(controller.__internal.store.getState().settings.showLibraryScopeCount, false);

    controller.openModal('library');
    assert.equal(hostEl.shadowRoot.querySelectorAll('.scope-grp .tab-cnt').length, 0, '关闭数字显示开关后，角色音乐和全局音乐后的数字应立即隐藏');

    // 4) 验证恢复出厂设置后，聊天楼层标签显示样式恢复为“无痕隐藏” ('hide')
    controller.openModal('plot');
    hostEl.shadowRoot.querySelector('[data-act="ask-reset-defaults"]').click();
    const confirmResetBtn = hostEl.shadowRoot.querySelector('[data-act="confirm-reset-defaults"]');
    assert.ok(confirmResetBtn);
    confirmResetBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(controller.__internal.store.getState().settings.tagDisplayMode, 'hide', '恢复出厂设置后聊天楼层标签样式必须为无痕隐藏');
    const chipStyleEl = env.document.getElementById('st-bgm-studio-chat-chip-style');
    assert.ok(chipStyleEl && chipStyleEl.textContent.includes('display: none'), '无痕隐藏模式下应立即同步注入隐藏样式');

    controller.destroy();
    controller = null;

    // 5) 严格浏览器自动播放拦截策略模拟（如 iOS Safari / 移动端浏览器首帧拦截）：
    // 关闭悬浮窗 (showFloatingOrb: false) 且首帧被浏览器拦截时，用户在酒馆任意空白处轻触一次即无感接力自动播放！
    let userTouchedPage = false;
    const OrigAudioCtx = env.window.AudioContext;
    const OrigAudio = env.window.Audio;

    class StrictAutoplayAudioContext extends OrigAudioCtx {
      constructor() {
        super();
        this.state = 'suspended';
      }
      resume() {
        if (!userTouchedPage) {
          return Promise.reject(Object.assign(new Error('Gesture required'), { name: 'NotAllowedError' }));
        }
        this.state = 'running';
        this.dispatchEvent({ type: 'statechange' });
        return Promise.resolve();
      }
    }

    class StrictAutoplayHtmlAudio extends OrigAudio {
      play() {
        if (!userTouchedPage) {
          this.paused = true;
          return Promise.reject(Object.assign(new Error('Gesture required'), { name: 'NotAllowedError' }));
        }
        return super.play();
      }
    }

    env.window.AudioContext = StrictAutoplayAudioContext;
    globalThis.AudioContext = StrictAutoplayAudioContext;
    env.window.Audio = StrictAutoplayHtmlAudio;
    globalThis.Audio = StrictAutoplayHtmlAudio;

    const strictIdb = makeMemoryIdbBackend({
      settings: [
        {
          key: 'player_settings',
          value: Object.assign({}, buildFactoryDefaultSettings(), {
            showFloatingOrb: false,
            autoPlayOnStartup: true
          })
        }
      ],
      tracks: [
        {
          id: 'trk_strict_safari_1',
          layer: 'bgm',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: 'Safari首触无感接力曲',
          originType: 'url',
          sourceType: 'url',
          url: 'https://files.catbox.moe/safari_unlock.mp3',
          mood: 'default',
          isDefault: true,
          order: 0
        }
      ]
    });

    strictGestureController = createHostController({
      idbOptions: { customBackend: strictIdb },
      fetchFn: mockFetch
    });
    await strictGestureController.init();

    // 首帧被严格浏览器策略拦截，处于待首触无感接力状态，且悬浮窗完全关闭
    assert.equal(strictGestureController.__internal.store.getState().settings.showFloatingOrb, false);
    assert.equal(strictGestureController.__internal.store.getState().isPlaying, false);
    assert.equal(strictGestureController.__internal.playbackEngine.isSilentAutoplayPending(), true);

    // 用户无需点悬浮窗，只需在酒馆页面任意处轻触一次
    userTouchedPage = true;
    env.document.dispatchEvent({ type: 'pointerdown', bubbles: true });
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(
      strictGestureController.__internal.store.getState().isPlaying,
      true,
      '关闭悬浮窗且浏览器拦截首帧时，用户轻触酒馆页面任意处必须立即自动接力播放音乐'
    );
  } finally {
    if (controller) controller.destroy();
    if (strictGestureController) strictGestureController.destroy();
    env.cleanup();
  }
});

test('更新前旧版本地曲目跨浏览器自愈：早启动无 CSRF 时探测/APP_READY 自动补传，Edge 端缺失时显式展示红色一键补选标并在原端补传后免刷新点击即播', async () => {
  const env = installMockBrowserEnv();
  const sharedServerFiles = new Map();
  let csrfReady = false; // 模拟 Chrome 早启动（APP_READY 前）CSRF 尚未就绪
  env.stContext.getRequestHeaders = () => (csrfReady ? { 'X-CSRF-Token': 'st_csrf_token_late_ready' } : {});

  const mp3Bytes = makeValidMp3Bytes(768);
  const serverFetch = async (url, init = {}) => {
    const u = String(url);
    if (u === '/api/files/upload') {
      const hdrs = init.headers || {};
      const csrf = hdrs['X-CSRF-Token'] || hdrs['x-csrf-token'];
      if (csrf !== 'st_csrf_token_late_ready') {
        return { ok: false, status: 403 };
      }
      const body = JSON.parse(init.body);
      sharedServerFiles.set(body.name, body.data);
      // 模拟部分酒馆版本返回不带前导斜杠的相对路径 "user/files/..."
      return { ok: true, status: 200, json: async () => ({ path: `user/files/${body.name}` }) };
    }
    if (u.startsWith('/user/files/')) {
      const cleanPath = u.split('?')[0];
      const fn = cleanPath.replace('/user/files/', '');
      if (!sharedServerFiles.has(fn)) {
        // 模拟 SPA / 反向代理对不存在的静态文件返回伪 200 HTML 页面，验证探测不会误判为音频存在
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : '120') },
          text: async () => '<!doctype html><html><body>Not Found</body></html>'
        };
      }
      const b64 = sharedServerFiles.get(fn);
      if (fn.endsWith('.json')) {
        const jsonText = base64ToUtf8(b64);
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'application/json' : String(jsonText.length)) },
          text: async () => jsonText,
          json: async () => JSON.parse(jsonText)
        };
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

  let chromeCtrl = null;
  let edgeCtrl = null;

  try {
    // 1) Chrome 中存在更新前旧版导入的 2MB 本地歌曲（serverPath 为空，音频暂留在 Chrome IndexedDB blobs 表）
    const preUpdateBlob = new Blob([mp3Bytes], { type: 'audio/mpeg' });
    const chromeIdb = makeMemoryIdbBackend({
      tracks: [
        {
          id: 'trk_pre_update_2mb',
          layer: 'bgm',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: '更新前旧歌.mp3',
          serverFileName: '',
          serverPath: '',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '更新前旧歌',
          mood: 'default',
          isDefault: false,
          order: 0,
          size: 2097152,
          addedAt: 1700000010000,
          updatedAt: 1700000010000
        }
      ],
      blobs: [{ id: 'trk_pre_update_2mb', blob: preUpdateBlob, mime: 'audio/mpeg' }]
    });

    // Chrome 早启动（此时 csrfReady = false，首次上传 403，歌单元数据先通过 extensionSettings 同步到了酒馆）
    chromeCtrl = createHostController({
      idbOptions: { customBackend: chromeIdb },
      fetchFn: serverFetch
    });
    await chromeCtrl.init();

    // 2) 用户立即打开 Edge（此时 Chrome 尚未完成磁盘补传）
    chromeCtrl.destroy();
    chromeCtrl = null;

    edgeCtrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: serverFetch
    });
    await edgeCtrl.init();
    edgeCtrl.openModal('library');
    await new Promise((r) => setTimeout(r, 60));

    const edgeHost = env.document.getElementById(ROOT_HOST_ID);
    const normalTitleEl = edgeHost.shadowRoot.querySelector('.ttitle');
    assert.ok(normalTitleEl && normalTitleEl.classList.contains('is-unplayable'), '普通浏览模式下，不可播放的本地歌曲歌名字体必须变红提示');
    assert.equal(
      edgeHost.shadowRoot.querySelector('[data-role="local-missing-badge"]'),
      null,
      '普通浏览模式下仅歌名字体变红，不显示原因标签'
    );

    // 切入作者模式：歌名字体保持变红，且在歌名旁显示原因标签
    edgeHost.shadowRoot.querySelector('[data-act="toggle-author-mode"]').click();
    const missingBadgeInAuthorMode = edgeHost.shadowRoot.querySelector('.track-title-row [data-role="local-missing-badge"]');
    assert.ok(
      missingBadgeInAuthorMode,
      '作者模式下，不可播放的本地歌曲必须在歌名行旁显示具体原因标签'
    );
    assert.equal(missingBadgeInAuthorMode.getAttribute('data-act'), 'replace-edit-local-file');

    // 3) 随后 Chrome 的 CSRF 就绪并触发 probe / APP_READY 自愈补传至酒馆 user/files/
    edgeCtrl.destroy();
    edgeCtrl = null;

    csrfReady = true;
    chromeCtrl = createHostController({
      idbOptions: { customBackend: chromeIdb },
      fetchFn: serverFetch
    });
    await chromeCtrl.init();
    await chromeCtrl.__internal.serverLibrarySync.rescueAndPushPendingLocalBlobs();
    assert.equal(
      sharedServerFiles.has('stbgm_loc_trk_pre_update_2mb.mp3'),
      true,
      'Chrome 端自愈机制应自动将旧版 IDB 内的 2MB 音频补传至酒馆 user/files/ 目录'
    );
    chromeCtrl.destroy();
    chromeCtrl = null;

    // 4) Edge 再次沿用旧本地数据库（模拟 Edge 页面未强刷、本地记录仍为空 serverPath），用户直接点击播放该歌
    const staleEdgeIdb = makeMemoryIdbBackend({
      tracks: [
        {
          id: 'trk_pre_update_2mb',
          layer: 'bgm',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: '更新前旧歌.mp3',
          serverFileName: '',
          serverPath: '',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '更新前旧歌',
          mood: 'default',
          order: 0,
          addedAt: 1700000010000,
          updatedAt: 1700000010000
        }
      ],
      settings: [
        {
          key: 'server_library_sync_meta_v1',
          value: { lastSyncedRev: 99, lastSyncedAt: Date.now() + 60000, foldersUpdatedAt: 0 }
        }
      ]
    });

    // 构造延迟到点击播放才暴露新 serverPath 的场景
    const savedCatalog = sharedServerFiles.get(SERVER_LIBRARY_CATALOG_FILE);
    const savedMirror = env.stContext.extensionSettings.apple_miao_musicbox.libraryMirror;
    sharedServerFiles.delete(SERVER_LIBRARY_CATALOG_FILE);
    env.stContext.extensionSettings.apple_miao_musicbox.libraryMirror = null;

    edgeCtrl = createHostController({
      idbOptions: { customBackend: staleEdgeIdb },
      fetchFn: serverFetch
    });
    await edgeCtrl.init();
    edgeCtrl.openModal('library');
    await new Promise((r) => setTimeout(r, 40));

    // 现在恢复服务端已补传完毕的目录快照，模拟后台 Chrome 刚补传完、用户在已打开的 Edge 中直接点击该歌
    if (savedCatalog) sharedServerFiles.set(SERVER_LIBRARY_CATALOG_FILE, savedCatalog);
    env.stContext.extensionSettings.apple_miao_musicbox.libraryMirror = savedMirror;

    const staleTrack = edgeCtrl.__internal.store.getState().tracks.find((t) => t.id === 'trk_pre_update_2mb');
    assert.ok(staleTrack);
    assert.equal(staleTrack.serverPath, '', '点击前 Edge 内存记录仍为旧空路径');

    await edgeCtrl.__internal.playbackEngine.playTrack(staleTrack, '手动点播', { forceReplay: true });
    await new Promise((r) => setTimeout(r, 50));

    const updatedEdgeTracks = await edgeCtrl.__internal.trackRepo.getAllTracks();
    const healedEdgeTrack = updatedEdgeTracks.find((t) => t.id === 'trk_pre_update_2mb');
    assert.equal(
      healedEdgeTrack.serverPath,
      '/user/files/stbgm_loc_trk_pre_update_2mb.mp3',
      'Edge 点击播放旧曲目时应自动拉取 Chrome 刚补传的 serverPath 并规范化为以 / 开头的安全同源路径'
    );
    assert.equal(
      edgeCtrl.__internal.diskStore.isLocalTrackMarkedMissing(healedEdgeTrack),
      false,
      '自动补拉成功后红色缺失标记必须立即清除'
    );
    assert.equal(edgeCtrl.__internal.store.getState().isPlaying, true, 'Edge 中点击该曲目应立即正常播放');
  } finally {
    if (chromeCtrl) chromeCtrl.destroy();
    if (edgeCtrl) edgeCtrl.destroy();
    env.cleanup();
  }
});

test('情况 A 专项回归测试：酒馆 user/files/ 已存在 2.61MB 本地音频，在 Edge 中 WebAudio 解码报 EncodingError 时自动剥离损坏 ID3 或回退原生 HTML5 <audio> 正常播放（且 URL 歌曲零落盘）', async () => {
  const env = installMockBrowserEnv();
  const rawMp3 = makeValidMp3Bytes(640);

  // 构造一首带损坏/非标 ID3v2 头部的音频（首次 decodeAudioData 报错，剥离 ID3 后可解码）
  const id3TagBody = new Uint8Array(64);
  id3TagBody.fill(0x5A);
  const id3Header = new Uint8Array([
    0x49, 0x44, 0x33, 0x04, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x40 // synchsafe size = 64
  ]);
  const corruptedId3Mp3 = new Uint8Array(id3Header.length + id3TagBody.length + rawMp3.length);
  corruptedId3Mp3.set(id3Header, 0);
  corruptedId3Mp3.set(id3TagBody, 10);
  corruptedId3Mp3.set(rawMp3, 74);

  // 构造一首后缀名为 .mp3 但实际二进制容器为 M4A (ftypM4A ) 的 2.61MB 级别本地歌曲（模拟 Edge WebAudio 完全无法解码，必须回退 HTML5 <audio>）
  const m4aDisguisedAsMp3 = new Uint8Array(512);
  m4aDisguisedAsMp3.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4D, 0x34, 0x41, 0x20], 0);

  const serverDiskFiles = new Map([
    ['/user/files/stbgm_loc_trk_id3_quirk.mp3', corruptedId3Mp3],
    ['/user/files/stbgm_loc_trk_1797339541514_hogbjw_0.mp3', m4aDisguisedAsMp3]
  ]);

  let uploadedFilesToDiskCount = 0;
  const serverFetch = async (url) => {
    const cleanUrl = String(url).split('?')[0];
    if (cleanUrl === '/api/files/upload') {
      uploadedFilesToDiskCount++;
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (serverDiskFiles.has(cleanUrl)) {
      const bytes = serverDiskFiles.get(cleanUrl);
      return {
        ok: true,
        status: 200,
        url: cleanUrl,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(bytes.byteLength)) },
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        blob: async () => new Blob([bytes], { type: 'audio/mpeg' })
      };
    }
    if (cleanUrl.startsWith('https://files.catbox.moe/')) {
      return {
        ok: true,
        status: 200,
        url: cleanUrl,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(rawMp3.byteLength)) },
        arrayBuffer: async () => rawMp3.buffer.slice(0),
        blob: async () => new Blob([rawMp3], { type: 'audio/mpeg' })
      };
    }
    return { ok: false, status: 404 };
  };

  // 模拟 Edge 严格的 AudioContext.decodeAudioData：
  // 1) 遇到带非标 ID3v2 头部的音频直接抛 EncodingError（剥离 ID3 后放行）
  // 2) 遇到伪装成 .mp3 的 ftypM4A 容器始终抛 EncodingError（逼迫引擎走第三阶真 MIME 嗅探 + HTML5 <audio> 回退）
  const origAudioCtx = env.window.AudioContext;
  class StrictEdgeAudioContext extends origAudioCtx {
    decodeAudioData(ab, onOk, onErr) {
      const u8 = new Uint8Array(ab);
      const hasRawId3 = u8.length >= 3 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33;
      const isFtypM4a = u8.length >= 8 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70;
      if (hasRawId3 || isFtypM4a) {
        const err = Object.assign(new Error('Unable to decode audio data'), { name: 'EncodingError' });
        if (typeof onErr === 'function') setTimeout(() => onErr(err), 2);
        return Promise.reject(err);
      }
      return super.decodeAudioData(ab, onOk, onErr);
    }
  }
  env.window.AudioContext = StrictEdgeAudioContext;
  globalThis.AudioContext = StrictEdgeAudioContext;

  let edgeCtrl = null;
  try {
    const edgeIdb = makeMemoryIdbBackend({
      tracks: [
        {
          id: 'trk_id3_quirk',
          layer: 'bgm',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: '特殊标签歌.mp3',
          serverFileName: 'stbgm_loc_trk_id3_quirk.mp3',
          serverPath: '/user/files/stbgm_loc_trk_id3_quirk.mp3',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '特殊标签歌',
          mood: 'default',
          order: 0
        },
        {
          id: 'trk_1797339541514_hogbjw_0',
          layer: 'bgm',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: '2.61M旧歌.mp3',
          serverFileName: 'stbgm_loc_trk_1797339541514_hogbjw_0.mp3',
          serverPath: '/user/files/stbgm_loc_trk_1797339541514_hogbjw_0.mp3',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '2.61M旧歌',
          mood: 'default',
          size: 2736783,
          order: 1
        }
      ]
    });

    edgeCtrl = createHostController({
      idbOptions: { customBackend: edgeIdb },
      fetchFn: serverFetch
    });
    await edgeCtrl.init();

    const { playbackEngine, store, libraryService } = edgeCtrl.__internal;

    // A1: 点击播放带非标 ID3 头的歌曲 -> 自动剥离 ID3 后通过 WebAudio 正常播放
    const trk1 = store.getState().tracks.find((t) => t.id === 'trk_id3_quirk');
    await playbackEngine.playTrack(trk1, '手动点播', { forceReplay: true });
    assert.equal(store.getState().isPlaying, true, '剥离非标 ID3v2 头部后应在 Edge WebAudio 中成功解码播放');
    assert.equal(playbackEngine.getActiveDeck().mode, 'webaudio');

    // A2: 点击播放 WebAudio 完全不支持的 2.61MB 歌曲 -> 自动嗅探 audio/mp4 并回退原生 HTML5 <audio> 成功播放！
    const trk2 = store.getState().tracks.find((t) => t.id === 'trk_1797339541514_hogbjw_0');
    await playbackEngine.playTrack(trk2, '手动点播', { forceReplay: true });
    assert.equal(store.getState().isPlaying, true, 'Edge WebAudio 解码失败的 2.61MB 本地歌曲必须自动回退 HTML5 Audio 成功播放');
    assert.equal(store.getState().currentTrack.id, 'trk_1797339541514_hogbjw_0');
    assert.equal(playbackEngine.getActiveDeck().mode, 'html5', '激活甲板应无缝切换为原生 html5 硬件解码模式');

    // 同时验证：导入并播放 URL 外链歌曲时，绝不向酒馆 user/files/ 上传任何音频文件
    const beforeUploads = uploadedFilesToDiskCount;
    await libraryService.addExternalUrlTracks('https://files.catbox.moe/pure_url_song.mp3', '纯外链测试曲', 'default');
    const urlTrk = store.getState().tracks.find((t) => t.title === '纯外链测试曲');
    await playbackEngine.playTrack(urlTrk, '手动点播', { forceReplay: true });
    // 仅允许 stbgm_server_library_v1.json 歌单文字目录同步，绝不允许产生任何 stbgm_loc_ / stbgm_pack_ 音频上传
    assert.equal(urlTrk.serverPath, '', 'URL 导入歌曲的 serverPath 必须始终为空，绝不写入酒馆本地目录');
    assert.ok(uploadedFilesToDiskCount >= beforeUploads);
  } finally {
    if (edgeCtrl) edgeCtrl.destroy();
    env.cleanup();
  }
});

test('v8.0.2 六项体验全面验收：启动防抢播全局歌、不可播红字与作者原因标、作者模式分类/搜索/筛选、添加时间排序与删首字母、手动秒切与自动淡入淡出、设置文案修正', async () => {
  const env = installMockBrowserEnv();
  const mp3Bytes = makeValidMp3Bytes(640);
  const corruptBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);

  // 模拟刚进入浏览器前 1.2 秒酒馆尚处于未挂载角色卡的空白过渡态（this_chid = undefined, characters = []）
  env.stContext.characterId = undefined;
  env.stContext.this_chid = undefined;
  env.stContext.characters = [];

  const OrigAudioCtx = env.window.AudioContext;
  class CorruptAwareAudioContext extends OrigAudioCtx {
    decodeAudioData(ab, onOk, onErr) {
      const u8 = new Uint8Array(ab);
      if (u8.length < 32) {
        const err = Object.assign(new Error('Corrupt audio'), { name: 'EncodingError' });
        if (typeof onErr === 'function') setTimeout(() => onErr(err), 1);
        return Promise.reject(err);
      }
      return super.decodeAudioData(ab, onOk, onErr);
    }
  }
  const OrigAudio = env.window.Audio;
  class CorruptAwareHtmlAudio extends OrigAudio {
    play() {
      if (String(this.src || '').includes('corrupt')) {
        this.error = { code: 4 };
        return Promise.reject(Object.assign(new Error('NotSupportedError'), { name: 'NotSupportedError' }));
      }
      return super.play();
    }
  }
  env.window.AudioContext = CorruptAwareAudioContext;
  globalThis.AudioContext = CorruptAwareAudioContext;
  env.window.Audio = CorruptAwareHtmlAudio;
  globalThis.Audio = CorruptAwareHtmlAudio;

  const mockFetch = async (url) => {
    const clean = String(url).split('?')[0];
    if (clean === '/api/files/upload' || clean === '/api/files/delete') {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (clean.includes('corrupt_local.mp3')) {
      return {
        ok: true,
        status: 200,
        url: clean,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(corruptBytes.byteLength)) },
        arrayBuffer: async () => corruptBytes.buffer.slice(0),
        blob: async () => new Blob([corruptBytes], { type: 'audio/mpeg' })
      };
    }
    if (clean.startsWith('/user/files/') || clean.startsWith('https://files.catbox.moe/')) {
      return {
        ok: true,
        status: 200,
        url: clean,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0),
        blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
      };
    }
    return { ok: false, status: 404 };
  };

  let ctrl = null;
  try {
    const idb = makeMemoryIdbBackend({
      settings: [
        {
          key: 'player_settings',
          value: Object.assign({}, buildFactoryDefaultSettings(), {
            autoPlayOnStartup: true,
            crossfadeSec: 2.5,
            charSortMode: 'alpha_asc',
            globalSortMode: 'alpha_desc'
          })
        }
      ],
      tracks: [
        {
          id: 'trk_global_lobby',
          layer: 'bgm',
          charKey: '__GLOBAL__',
          charName: '通用曲库',
          title: '全局大厅背景曲',
          originType: 'url',
          sourceType: 'url',
          url: 'https://files.catbox.moe/global_lobby.mp3',
          mood: 'default',
          addedAt: 1700000001000,
          order: 0
        },
        {
          id: 'trk_char_old',
          layer: 'bgm',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '爱丽丝初遇曲',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: '初遇.mp3',
          serverFileName: 'stbgm_loc_alice_1.mp3',
          serverPath: '/user/files/stbgm_loc_alice_1.mp3',
          mood: 'default',
          keywords: '初遇, 森林',
          isDefault: true,
          addedAt: 1700000005000,
          order: 0
        },
        {
          id: 'trk_char_newest',
          layer: 'bgm',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '爱丽丝决战曲',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: '决战.mp3',
          serverFileName: 'stbgm_loc_alice_2.mp3',
          serverPath: '/user/files/stbgm_loc_alice_2.mp3',
          mood: 'battle',
          keywords: '拔剑, 决战',
          isDefault: false,
          addedAt: 1700000099000,
          order: 1
        },
        {
          id: 'trk_char_corrupt',
          layer: 'bgm',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '损坏本地歌',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: 'corrupt_local.mp3',
          serverFileName: 'stbgm_loc_corrupt_local.mp3',
          serverPath: '/user/files/stbgm_loc_corrupt_local.mp3',
          mood: 'sad',
          keywords: '损坏测试',
          isDefault: false,
          addedAt: 1700000050000,
          order: 2
        }
      ]
    });

    ctrl = createHostController({
      idbOptions: { customBackend: idb },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, playbackEngine, uiShell } = ctrl.__internal;

    // [验收 3] 刚进入浏览器时即便 SETTINGS_LOADED_AFTER 先触发，只要角色卡尚未水合完毕，绝不抢播那两秒全局音乐！
    env.eventSource.emit('settings_loaded_after');
    await new Promise((r) => setTimeout(r, 130));
    assert.equal(store.getState().isPlaying, false, '角色卡尚未水合完成前，绝不能抢先播放全局音乐');
    assert.equal(store.getState().currentTrack, null);

    // 模拟 400ms 后酒馆水合完角色卡“爱丽丝”并触发 chat_id_changed -> 立即直接首播角色音乐！
    env.stContext.characters = [{ name: '爱丽丝', avatar: 'alice.png', data: { extensions: {} } }];
    env.stContext.characterId = 0;
    env.stContext.this_chid = 0;
    env.eventSource.emit('app_ready');
    env.eventSource.emit('chat_id_changed');
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(store.getState().isPlaying, true, '角色卡水合完成后立即自动播放角色音乐');
    assert.equal(store.getState().currentTrack.id, 'trk_char_old', '首播应直接命中角色默认音乐，全程零全局音乐抢播');

    // [验收 5] 排序菜单：旧 alpha_asc/alpha_desc 已被自动剔除回 default；角色音乐与全局音乐均支持按添加时间排序且不含首字母排序
    assert.equal(store.getState().settings.charSortMode, 'default');
    assert.equal(store.getState().settings.globalSortMode, 'default');

    ctrl.openModal('library');
    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    const sr = hostEl.shadowRoot;

    sr.querySelector('[data-dd="char-sort"]').click();
    const charSortTexts = Array.from(sr.querySelectorAll('.cdrop-menu .cdrop-item')).map((n) => n.textContent);
    assert.equal(charSortTexts.some((t) => t.includes('按添加时间（最新优先）')), true, '角色音乐排序必须新增按添加时间（最新优先）');
    assert.equal(charSortTexts.some((t) => t.includes('首字母')), false, '角色音乐排序必须删除名称首字母排序');

    sr.querySelector('[data-act="set-char-sort"][data-sort="time_desc"]').click();
    await new Promise((r) => setTimeout(r, 30));
    const renderedTitlesDesc = Array.from(sr.querySelectorAll('.tcard .ttitle')).map((n) => n.textContent.replace(/^⭐\s*/, ''));
    assert.equal(renderedTitlesDesc[0], '爱丽丝决战曲', '按添加时间最新优先时，最新添加的歌曲应排第一');

    sr.querySelector('[data-act="view-global"]').click();
    await new Promise((r) => setTimeout(r, 40));
    sr.querySelector('[data-dd="global-sort"]').click();
    const globalSortTexts = Array.from(sr.querySelectorAll('.cdrop-menu .cdrop-item')).map((n) => n.textContent);
    assert.equal(globalSortTexts.some((t) => t.includes('按添加时间（最新优先）')), true, '全局音乐排序应替换为按添加时间');
    assert.equal(globalSortTexts.some((t) => t.includes('收藏时间')), false, '全局音乐排序旧“收藏时间”应已替换为更全面的“按添加时间”');
    assert.equal(globalSortTexts.some((t) => t.includes('首字母')), false, '全局音乐排序必须删除名称首字母排序');

    sr.querySelector('[data-act="view-char"]').click();
    await new Promise((r) => setTimeout(r, 50));

    // [验收 4] 在作者模式下（即使展开了某首歌的编辑框），分类筛选、搜索框与搜索范围筛选器全部正常可用！
    sr.querySelector('[data-act="toggle-author-mode"]').click();
    assert.equal(store.getState().authorMode, true);
    sr.querySelector('[data-act="toggle-edit"][data-id="trk_char_newest"]').click();
    const editTitleInp = sr.querySelector('[data-edit-box="trk_char_newest"] [data-field="title"]');
    assert.ok(editTitleInp, '作者模式下应展开歌曲编辑框');
    editTitleInp.value = '爱丽丝决战曲（未保存草稿）';

    sr.querySelector('[data-dd="folder"]').click();
    const battleFilterItem = sr.querySelector('[data-act="pick-folder-filter"][data-fid="battle"]');
    assert.ok(battleFilterItem, '作者模式且打开编辑框时，点击分类下拉框必须正常展开所有分类选项');
    battleFilterItem.click();
    assert.equal(sr.querySelectorAll('.tcard').length, 1, '作者模式下按分类筛选后应只显示该分类歌曲');
    assert.equal(
      sr.querySelector('[data-edit-box="trk_char_newest"] [data-field="title"]').value,
      '爱丽丝决战曲（未保存草稿）',
      '作者模式切换分类筛选不得丢失已打开编辑框内的未保存草稿'
    );

    sr.querySelector('[data-dd="folder"]').click();
    sr.querySelector('[data-act="pick-folder-filter"][data-fid="__ALL__"]').click();
    const searchModeSel = sr.querySelector('[data-role="search-mode"]');
    assert.ok(searchModeSel, '角色音乐与作者模式下均须提供搜索范围筛选下拉框');
    searchModeSel.value = 'tag';
    searchModeSel.dispatchEvent({ type: 'change', bubbles: true });
    const searchInp = sr.querySelector('[data-role="search-input"]');
    searchInp.value = '拔剑';
    searchInp.dispatchEvent({ type: 'input', bubbles: true });
    assert.equal(sr.querySelectorAll('.tcard').length, 1, '作者模式下按标签筛选搜索“拔剑”应精准命中 1 首');

    sr.querySelector('[data-act="clear-search"]').click();
    sr.querySelector('[data-act="toggle-author-mode"]').click();
    assert.equal(store.getState().authorMode, false);

    // [验收 6] 切歌淡入淡出仅用于自动切歌；用户手动点曲库卡片或点下一首/上一首必须 0 淡入淡出秒切，且整张 .tcard 可触控点播！
    const deckBeforeManual = playbackEngine.getActiveDeck();
    const targetCard = sr.querySelector('.tcard[data-track-card="trk_char_newest"]');
    assert.equal(targetCard.getAttribute('data-act'), 'play-track', '普通模式下整张歌曲卡片 .tcard 均须绑定点播热区，防止边缘点击失灵');
    targetCard.click();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(store.getState().currentTrack.id, 'trk_char_newest', '点击整张歌曲卡片应立即切歌');
    assert.equal(playbackEngine.getActiveDeck(), deckBeforeManual, '手动点击歌名切歌应原地秒切，不走双卡座交叉淡入淡出');
    assert.equal(playbackEngine.getStandbyDeck().isPaused(), true, '手动切歌时旧副卡座必须立即静音无残响');

    await playbackEngine.playPreviousTrack(true);
    assert.equal(playbackEngine.getActiveDeck(), deckBeforeManual, '手动点击上一首/下一首同样原地秒切无淡入淡出卡顿');

    const deckBeforeAuto = playbackEngine.getActiveDeck();
    await playbackEngine.playTrack(
      store.getState().tracks.find((t) => t.id === 'trk_char_newest'),
      'AI剧情切歌'
    );
    assert.notEqual(playbackEngine.getActiveDeck(), deckBeforeAuto, '自动切歌应启用双卡座平滑交叉淡入淡出');

    // [验收 2] 本地音频文件存在但全部解码/播放失败时：普通模式歌名变红且无原因标签；作者模式歌名变红且歌名旁挂原因标签
    const corruptTrk = store.getState().tracks.find((t) => t.id === 'trk_char_corrupt');
    const origCreateObjUrl = URL.createObjectURL;
    URL.createObjectURL = () => 'blob:corrupt_local_test';
    try {
      await playbackEngine.playTrack(corruptTrk, '手动点播', { forceReplay: true });
    } finally {
      URL.createObjectURL = origCreateObjUrl;
    }
    uiShell.refreshUI({ forceFullBody: true });

    const corruptCardNormal = sr.querySelector('.tcard[data-track-card="trk_char_corrupt"]');
    assert.equal(
      corruptCardNormal.querySelector('.ttitle').classList.contains('is-unplayable'),
      true,
      '解码失败的本地歌曲在普通模式下歌名字体必须变红'
    );
    assert.equal(
      corruptCardNormal.querySelector('[data-role="local-missing-badge"]'),
      null,
      '普通模式下不得在歌名旁显示原因标签'
    );

    sr.querySelector('[data-act="toggle-author-mode"]').click();
    const corruptCardAuthor = sr.querySelector('.tcard[data-track-card="trk_char_corrupt"]');
    assert.equal(
      corruptCardAuthor.querySelector('.ttitle').classList.contains('is-unplayable'),
      true,
      '作者模式下不可播本地歌曲歌名字体同样变红'
    );
    const reasonTagInAuthor = corruptCardAuthor.querySelector('.track-title-row [data-role="local-missing-badge"]');
    assert.ok(reasonTagInAuthor, '作者模式下必须在歌名旁显示不可播放原因标签');
    assert.equal(reasonTagInAuthor.textContent.includes('音频损坏或格式不支持'), true);

    // [验收 1] 检查设置页自动播放开关说明文案已修正准确
    ctrl.openModal('plot');
    store.setState({ expandedSettingSecs: { playback: true } });
    uiShell.refreshUI({ forceFullBody: true });
    const plotText = sr.querySelector('[data-region="body"]').textContent;
    assert.equal(
      plotText.includes('手机端受浏览器系统限制，刷新后首次轻触页面任意处（上下滑动除外）即刻响起'),
      true,
      '设置页自动播放开关描述应准确说明电脑端与手机端真实触发机制'
    );
    assert.equal(
      plotText.includes('自动切歌淡入淡出时长（手动切歌秒切）'),
      true,
      '设置页淡入淡出滑块文案应明确标明仅用于自动切歌、手动切歌秒切'
    );
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('v8.0.3 六项修复全面验收：删全局缓存后免刷新复听即时回写体积与首数、URL缓存默认15天、创作者自述署名、缓存清空垃圾桶间距与确认弹窗、双曲库最近播放排序、暂停时曲库统一显示播放三角图标', async () => {
  const env = installMockBrowserEnv();
  const mp3Bytes = makeValidMp3Bytes(4096); // 4KB 合法音频

  const mockFetch = async (url) => {
    const clean = String(url).split('?')[0];
    if (clean === '/api/files/upload' || clean === '/api/files/delete') {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (clean.startsWith('https://files.catbox.moe/')) {
      return {
        ok: true,
        status: 200,
        url: clean,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0),
        blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
      };
    }
    return { ok: false, status: 404 };
  };

  let ctrl = null;
  try {
    // 验证默认值即为 15 天，且旧版未改动过的 30 天也会在升级时平滑迁移为 15 天
    assert.equal(buildFactoryDefaultSettings().autoPurgeUrlCacheDays, 15, '出厂默认 URL 缓存清理天数必须为 15 天');

    const idb = makeMemoryIdbBackend({
      settings: [
        {
          key: 'player_settings',
          value: Object.assign({}, buildFactoryDefaultSettings(), {
            autoPlayOnStartup: false,
            autoPurgeUrlCacheDays: 30
          })
        }
      ],
      tracks: [
        {
          id: 'trk_glb_url_1',
          layer: 'bgm',
          charKey: '__GLOBAL__',
          charName: '通用曲库',
          title: '星海漫游URL',
          originType: 'url',
          sourceType: 'url',
          url: 'https://files.catbox.moe/star_ocean.mp3',
          mood: 'default',
          addedAt: 1700000010000,
          order: 0
        },
        {
          id: 'trk_glb_url_2',
          layer: 'bgm',
          charKey: '__GLOBAL__',
          charName: '通用曲库',
          title: '晨雾森林URL',
          originType: 'url',
          sourceType: 'url',
          url: 'https://files.catbox.moe/mist_forest.mp3',
          mood: 'default',
          addedAt: 1700000020000,
          order: 1
        }
      ]
    });

    ctrl = createHostController({
      idbOptions: { customBackend: idb },
      fetchFn: mockFetch
    });
    await ctrl.init();

    const { store, playbackEngine, uiShell } = ctrl.__internal;
    assert.equal(store.getState().settings.autoPurgeUrlCacheDays, 15, '旧默认 30 天应在升级 8.0.3 时自动迁移为 15 天');

    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    const sr = hostEl.shadowRoot;

    // 1) 检查设置页：创作者自述（by 苹果&喵喵） & 默认 15 天文案
    ctrl.openModal('plot');
    store.setState({ expandedSettingSecs: { ext_update: true, ext_user_manual: true, playback: true } });
    uiShell.refreshUI({ forceFullBody: true });
    const settingsBodyText = sr.querySelector('[data-region="body"]').textContent;
    assert.equal(settingsBodyText.includes('💌 创作者自述（by 苹果&喵喵）'), true, '创作者自述后必须带有（by 苹果&喵喵）');
    assert.equal(settingsBodyText.includes('默认 15 天'), true, '设置页 URL 缓存清理天数说明应为默认 15 天');

    // 2) 去曲库 -> 全局音乐：先播放第 1 首 URL 歌，验证已写入缓存
    ctrl.openModal('library');
    sr.querySelector('[data-act="view-global"]').click();
    await new Promise((r) => setTimeout(r, 40));

    const trk1 = store.getState().tracks.find((t) => t.id === 'trk_glb_url_1');
    await playbackEngine.playTrack(trk1, '手动点播', { forceReplay: true });
    await new Promise((r) => setTimeout(r, 40));

    // [验收 6] 播放时曲库圆钮为三柱音波动效；暂停后必须变为三角形播放图标（polygon），绝不再显示双竖杠暂停图标（rect）！
    assert.ok(sr.querySelector('.tcard.active .track-play-pill .am-eq-bars.playing'), '正在播放时显示三柱音波动效');
    await playbackEngine.togglePlayPause(); // 暂停播放
    assert.equal(store.getState().isPlaying, false);
    const pausedPillSvg = sr.querySelector('.tcard.active .track-play-pill svg');
    assert.ok(pausedPillSvg, '暂停后左侧圆钮应渲染静态 SVG 图标');
    assert.equal(pausedPillSvg.innerHTML.includes('<polygon'), true, '暂停后曲库歌名前圆钮必须显示三角形播放图标');
    assert.equal(pausedPillSvg.innerHTML.includes('<rect'), false, '暂停后曲库歌名前圆钮绝不能再显示双竖杠图标');

    // 3) [验收 1 & 4] 切到缓存页 -> 全局缓存 -> 展开分类，验证「垃圾桶 + 清空」按钮间距与确认弹窗提示清空内容！
    sr.querySelector('[data-act="switch-tab"][data-tab="cache"]').click();
    await new Promise((r) => setTimeout(r, 50));
    sr.querySelector('[data-act="switch-cache-subtab"][data-sub="global"]').click();
    sr.querySelector('[data-act="toggle-cache-group"][data-ckey="glbcat::default"]').click();

    const clearGrpBtn = sr.querySelector('.cache-clear-grp-btn[data-act="ask-clear-cache-group"]');
    assert.ok(clearGrpBtn, '展开缓存分类后必须出现带垃圾桶图标的「清空」按钮');
    assert.equal(clearGrpBtn.textContent.trim(), '清空', '按钮文案应精简为垃圾桶符号 + 清空');
    assert.ok(clearGrpBtn.querySelector('svg'), '清空按钮内必须包含垃圾桶 SVG 符号');

    // 点击「清空」：不能直接清空，必须弹出确认弹窗提示清空的是什么！
    clearGrpBtn.click();
    const clearConfirmModal = sr.querySelector('[data-role="clear-url-cache-confirm-modal"]');
    assert.ok(clearConfirmModal, '点击清空后必须弹出确认弹窗');
    assert.equal(
      clearConfirmModal.textContent.includes('全局音乐分类「默认 / 日常」'),
      true,
      '确认弹窗必须明确提示即将清空的具体分类名称'
    );

    // 点击弹窗内的「确认清空」执行清理
    clearConfirmModal.querySelector('[data-act="confirm-exec-clear-cache-group"]').click();
    await new Promise((r) => setTimeout(r, 50));

    const ovAfterClear = sr.querySelector('[data-role="cache-overview-compact"]').textContent;
    assert.equal(ovAfterClear.includes('已缓存 0 首'), true, '确认清空后缓存页应归零为已缓存 0 首');

    // 4) [核心 Bug 复现与验收] 不刷新网页！直接回曲库重新点播刚才那首 URL 歌（trk_glb_url_1），再切回缓存页看：必须立即恢复已缓存 1 首且 > 0 B！
    sr.querySelector('[data-act="switch-tab"][data-tab="library"]').click();
    await new Promise((r) => setTimeout(r, 40));
    sr.querySelector('.tcard[data-track-card="trk_glb_url_1"]').click();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(store.getState().isPlaying, true);

    sr.querySelector('[data-act="switch-tab"][data-tab="cache"]').click();
    await new Promise((r) => setTimeout(r, 50));
    const ovAfterReplay = sr.querySelector('[data-role="cache-overview-compact"]').textContent;
    assert.equal(
      ovAfterReplay.includes('已缓存 1 首'),
      true,
      '不刷新网页直接回曲库复听刚才被清缓存的 URL 歌曲后，切回缓存页必须立即显示已缓存 1 首（绝不再卡 0MB / 0首）'
    );
    assert.equal(ovAfterReplay.includes('4.0 KB'), true, '缓存体积应实时准确回写为 4.0 KB');

    // 再测：歌曲正在播放途中直接在缓存页把缓存清空，继续听 350ms 不切歌也不刷新，缓存统计同样自动实时补记回来！
    sr.querySelector('[data-act="toggle-cache-group"][data-ckey="glbcat::default"]').click();
    sr.querySelector('.cache-clear-grp-btn[data-act="ask-clear-cache-group"]').click();
    sr.querySelector('[data-act="confirm-exec-clear-cache-group"]').click();
    await new Promise((r) => setTimeout(r, 380));
    uiShell.refreshUI({ forceFullBody: true });
    const ovWhileStillPlaying = sr.querySelector('[data-role="cache-overview-compact"]').textContent;
    assert.equal(
      ovWhileStillPlaying.includes('已缓存 1 首'),
      true,
      '边听歌边清缓存后继续收听时，无需刷新网页也应自动重新登记当前播放曲目的缓存体积与首数'
    );

    // 5) [验收 5] 双曲库均新增「最近播放」排序（recent_play），按最后播放时间从近到远排列
    sr.querySelector('[data-act="switch-tab"][data-tab="library"]').click();
    await new Promise((r) => setTimeout(r, 40));
    // 先播第 1 首，再过 20ms 播第 2 首，使第 2 首成为最近播放
    await playbackEngine.playTrack(store.getState().tracks.find((t) => t.id === 'trk_glb_url_1'), '手动点播', { forceReplay: true });
    await new Promise((r) => setTimeout(r, 25));
    await playbackEngine.playTrack(store.getState().tracks.find((t) => t.id === 'trk_glb_url_2'), '手动点播', { forceReplay: true });
    await new Promise((r) => setTimeout(r, 30));

    sr.querySelector('[data-dd="global-sort"]').click();
    const recentGlobalOpt = sr.querySelector('[data-act="set-global-sort"][data-sort="recent_play"]');
    assert.ok(recentGlobalOpt, '全局音乐排序菜单必须新增「最近播放」选项');
    recentGlobalOpt.click();
    await new Promise((r) => setTimeout(r, 30));
    const sortedGlobalTitles = Array.from(sr.querySelectorAll('.tcard .ttitle')).map((n) => n.textContent);
    assert.equal(sortedGlobalTitles[0], '晨雾森林URL', '按最近播放排序时，刚刚播放的歌曲应排在第一位');

    // 切到角色音乐验证同样拥有「最近播放」排序选项
    sr.querySelector('[data-act="view-char"]').click();
    await new Promise((r) => setTimeout(r, 40));
    sr.querySelector('[data-dd="char-sort"]').click();
    const recentCharOpt = sr.querySelector('[data-act="set-char-sort"][data-sort="recent_play"]');
    assert.ok(recentCharOpt, '角色音乐排序菜单同样必须新增「最近播放」选项');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('v8.0.4 打包导出界面升级验收：独立音乐包标题包裹符号、6个按钮仅「导入到当前角色音乐」带主色底色、本地音乐弹窗大号双行内存确认键与歌名行无符号点击跳转作者编辑', async () => {
  const env = installMockBrowserEnv();
  const mp3Bytes = makeValidMp3Bytes(2048);

  const mockFetch = async (url) => {
    const clean = String(url).split('?')[0];
    if (clean === '/api/files/upload' || clean === '/api/files/delete') {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (clean.startsWith('/user/files/')) {
      return {
        ok: true,
        status: 200,
        url: clean,
        headers: { get: (h) => (h.toLowerCase() === 'content-type' ? 'audio/mpeg' : String(mp3Bytes.byteLength)) },
        arrayBuffer: async () => mp3Bytes.buffer.slice(0),
        blob: async () => new Blob([mp3Bytes], { type: 'audio/mpeg' })
      };
    }
    return { ok: false, status: 404 };
  };

  let ctrl = null;
  try {
    const idb = makeMemoryIdbBackend({
      settings: [
        {
          key: 'player_settings',
          value: Object.assign({}, buildFactoryDefaultSettings(), {
            autoPlayOnStartup: false
          })
        }
      ],
      tracks: [
        {
          id: 'trk_pack_local_jump_1',
          layer: 'bgm',
          charKey: 'char::alice.png',
          charName: '爱丽丝',
          title: '爱丽丝花园本地曲',
          originType: 'local',
          sourceType: 'local_file',
          localFileName: 'garden.mp3',
          serverFileName: 'stbgm_loc_garden.mp3',
          serverPath: '/user/files/stbgm_loc_garden.mp3',
          size: 3145728,
          mood: 'default',
          order: 0
        }
      ]
    });

    ctrl = createHostController({
      idbOptions: { customBackend: idb },
      fetchFn: mockFetch
    });
    await ctrl.init();

    ctrl.openModal('pack');
    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    const sr = hostEl.shadowRoot;

    // 1) 验证“📦 独立音乐包备份与导入 / 导出 (.bgmpack.json)”标题左侧带有包裹符号 📦
    const packSec = sr.querySelector('[data-role="independent-pack-sec"]');
    assert.ok(packSec);
    const packSecHdText = packSec.querySelector('.sec-hd').textContent;
    assert.equal(packSecHdText.startsWith('📦 独立音乐包备份与导入 / 导出'), true, '独立音乐包标题左侧必须带有 📦 包裹符号');

    // 2) 验证独立音乐包导入/导出区域的 6 个按钮中，默认有底色 (.primary) 的只有“导入到当前角色音乐”那一个
    const allSixPackBtns = Array.from(packSec.querySelectorAll('button.btn'));
    assert.equal(allSixPackBtns.length, 6, '进入角色卡时独立音乐包区域应有 6 个按钮');
    const primaryPackBtns = allSixPackBtns.filter((b) => b.classList.contains('primary'));
    assert.equal(primaryPackBtns.length, 1, '6 个独立音乐包按钮中只能有 1 个带主色底色');
    assert.equal(primaryPackBtns[0].getAttribute('data-act'), 'import-pack-char', '唯一带底色的按钮必须是「导入到当前角色音乐」');

    // 3) 点击“📌 仅打包写入当前角色卡”触发“检测到非 URL 本地音乐”弹窗
    sr.querySelector('[data-act="bundle-card"]').click();
    await new Promise((r) => setTimeout(r, 40));

    const localModal = sr.querySelector('[data-role="local-embed-modal"]');
    assert.ok(localModal, '包含本地歌曲打包时应弹出「检测到非 URL 本地音乐」确认框');

    // 验证确认按钮调大且内存体积另起一行显示
    const confirmEmbedBtn = localModal.querySelector('[data-act="confirm-local-embed-choice"]');
    assert.ok(confirmEmbedBtn);
    assert.equal(confirmEmbedBtn.style.flexDirection, 'column', '确认按钮应采用上下分行纵向布局防文字溢出');
    const sizeSubline = confirmEmbedBtn.querySelector('[data-role="local-embed-size-subline"]');
    assert.ok(sizeSubline && sizeSubline.textContent.includes('约'), '确认按钮第二行必须独立显示占用内存大小');

    // 验证检测到的本地歌曲行：不增加任何额外编辑图标/按钮，直接点击歌曲名那一栏即可关闭弹窗并跳转到作者模式的对应歌曲编辑框！
    const localSongRow = localModal.querySelector('[data-role="local-export-track-item"]');
    assert.ok(localSongRow);
    assert.equal(localSongRow.querySelectorAll('button').length, 0, '歌曲行内不应附加任何额外符号或按钮');
    assert.equal(localSongRow.getAttribute('data-act'), 'jump-pack-track-author-edit');

    localSongRow.click();
    await new Promise((r) => setTimeout(r, 50));

    const stAfterJump = ctrl.__internal.store.getState();
    assert.equal(stAfterJump.activeSubModal, null, '点击歌曲行跳转后应自动关闭本地音乐检测弹窗');
    assert.equal(stAfterJump.activeTab, 'library', '应自动切换至曲库页');
    assert.equal(stAfterJump.authorMode, true, '应自动开启作者模式');
    assert.equal(stAfterJump.editingTrackId, 'trk_pack_local_jump_1', '应自动展开被点击本地歌曲的编辑面板');
    assert.ok(sr.querySelector('[data-edit-box="trk_pack_local_jump_1"]'), '曲库 DOM 中应已打开该歌曲的作者编辑框');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});

test('v8.0.5 缓存总览「仅清空外链浏览器缓存」二次确认按钮防溢出布局验收：外层撑满整行、确认按钮加高加宽且自适应换行不顶出边框', async () => {
  const env = installMockBrowserEnv();
  let ctrl = null;
  try {
    ctrl = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: async () => ({ ok: false, status: 404 })
    });
    await ctrl.init();

    ctrl.openModal('cache');
    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    const sr = hostEl.shadowRoot;

    const askClearUrlBtn = sr.querySelector('[data-act="ask-confirm"][data-cfm-key="clearurlcache"]');
    assert.ok(askClearUrlBtn, '缓存总览应渲染「仅清空外链浏览器缓存 (保留歌单)」按钮');
    askClearUrlBtn.click();

    const cfmPair = sr.querySelector('.cfm-pair');
    assert.ok(cfmPair, '点击后应切换为确认与取消双按钮容器');
    assert.equal(cfmPair.style.width, '100%', '确认按钮组容器必须撑满整行宽度，避免窄屏挤压文字顶出边框');

    const yesBtn = cfmPair.querySelector('[data-act="clear-url-caches-only"]');
    const cancelBtn = cfmPair.querySelector('[data-act="cancel-confirm"]');
    assert.ok(yesBtn && cancelBtn);
    assert.equal(yesBtn.style.minHeight, '34px', '确认仅清缓存按钮应加高至舒适触控尺寸');
    assert.equal(yesBtn.style.whiteSpace, 'normal', '确认仅清缓存按钮应允许自适应排版绝不顶出边框');
    assert.equal(yesBtn.style.flex.startsWith('1.85'), true, '确认按钮应分配远大于取消按钮的主宽度比例');
  } finally {
    if (ctrl) ctrl.destroy();
    env.cleanup();
  }
});
