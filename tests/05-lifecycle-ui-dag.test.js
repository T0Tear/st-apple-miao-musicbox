import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ROOT_HOST_ID, VALID_PALETTE_IDS, VALID_ICON_IDS } from '../src/core/constants.js?v=8.0.11';
import { THEME_PALETTES, APP_ICON_PRESETS } from '../src/ui/theme/palettes.js?v=8.0.11';
import { makeMemoryIdbBackend } from '../src/storage/idb-adapter.js?v=8.0.11';
import { createHostController } from '../index.js?v=8.0.11';
import {
  installMockBrowserEnv,
  makeValidMp3Bytes
} from './helpers/mock-browser-env.js?v=8.0.11';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('架构与静态安全审计：全项目 ES Modules 零循环依赖（DAG）、零动态代码执行、15 款配色与 16 款图标契约完整', () => {
  assert.equal(Object.keys(THEME_PALETTES).length, 15);
  assert.equal(APP_ICON_PRESETS.length, 16);
  for (const pid of VALID_PALETTE_IDS) {
    assert.ok(THEME_PALETTES[pid], `缺少主题配色: ${pid}`);
  }
  for (const iid of VALID_ICON_IDS) {
    assert.ok(APP_ICON_PRESETS.some((p) => p.id === iid), `缺少预设图标: ${iid}`);
  }

  const srcFiles = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === 'tests' || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.js')) srcFiles.push(full);
    }
  };
  walk(PROJECT_ROOT);
  assert.ok(srcFiles.length >= 38, `模块化文件数异常: ${srcFiles.length}`);

  const adj = new Map();
  for (const file of srcFiles) {
    const rel = path.relative(PROJECT_ROOT, file);
    const code = fs.readFileSync(file, 'utf8');

    // 禁止 eval / new Function
    assert.equal(/\beval\s*\(/.test(code), false, `禁止使用 eval(): ${rel}`);
    assert.equal(/\bnew\s+Function\s*\(/.test(code), false, `禁止使用 new Function(): ${rel}`);

    // UI 视图层禁止拼接 innerHTML（仅 dom.js 内受脚本正则拦截的静态内置 <svg> template 允许）
    if (rel.startsWith('src/ui/views/') || rel.startsWith('src/ui/shell/')) {
      assert.equal(/\.innerHTML\s*=/.test(code), false, `UI 视图/外壳层严禁使用 innerHTML 赋值: ${rel}`);
    }

    const deps = [];
    const re = /\bfrom\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(code)) !== null) {
      const cleanSpec = m[1].split('?')[0];
      const target = path.resolve(path.dirname(file), cleanSpec);
      assert.equal(fs.existsSync(target), true, `找不到导入模块 ${rel} -> ${m[1]}`);
      deps.push(path.relative(PROJECT_ROOT, target));
    }
    adj.set(rel, deps);
  }

  const visiting = new Set();
  const visited = new Set();
  const checkCycle = (node, chain) => {
    if (visiting.has(node)) {
      assert.fail(`检测到循环依赖: ${[...chain, node].join(' -> ')}`);
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const d of adj.get(node) || []) checkCycle(d, [...chain, node]);
    visiting.delete(node);
    visited.add(node);
  };
  for (const k of adj.keys()) checkCycle(k, []);
});

test('Bug 3 / Bug 4 / 音波律动与琉璃色卡渲染 / 生命周期全链路验收：增量列表保留编辑框草稿、Shadow DOM 零 <audio>、destroy() 100% 零监听器泄漏', async () => {
  const env = installMockBrowserEnv();
  let controller = null;
  try {
    const mp3Bytes = makeValidMp3Bytes(512);
    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u === '/api/files/upload') {
        const b = JSON.parse(init.body);
        return { ok: true, status: 200, json: async () => ({ path: `/user/files/${b.name}` }) };
      }
      if (u.startsWith('https://files.catbox.moe/') || u.startsWith('/user/files/')) {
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

    const baselineWinListeners = env.window.totalListenerCount();
    const baselineDocListeners = env.document.totalListenerCount();
    const baselineStListeners = env.eventSource.listenerCount();

    controller = createHostController({
      idbOptions: { customBackend: makeMemoryIdbBackend() },
      fetchFn: mockFetch
    });

    await controller.init();

    // 1) 验证 Shadow DOM 已挂载至 <html>，且整个文档与 Shadow DOM 内零 <audio> 节点
    const hostEl = env.document.getElementById(ROOT_HOST_ID);
    assert.ok(hostEl, 'Shadow Host 必须挂载到 DOM');
    assert.ok(hostEl.shadowRoot, 'ShadowRoot 必须创建');
    assert.equal(env.document.querySelectorAll('audio').length, 0);
    assert.equal(hostEl.shadowRoot.querySelectorAll('audio').length, 0, 'Shadow DOM 内严禁挂载 <audio> 元素');

    // 2) 添加两首角色歌曲（1 首 URL + 1 首本地导入）并打开主弹窗
    const { trackRepo, libraryService, store, playbackEngine, uiShell } = controller.__internal;
    await trackRepo.saveTrackMeta({
      id: 'trk_ui_1',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '星光序曲',
      originType: 'url',
      sourceType: 'url',
      url: 'https://files.catbox.moe/starlight.mp3',
      mood: 'default',
      order: 0
    });
    await trackRepo.saveTrackMeta({
      id: 'trk_ui_loc_2',
      charKey: 'char::alice.png',
      charName: '爱丽丝',
      title: '本地琴音',
      originType: 'local',
      sourceType: 'local_file',
      localFileName: 'piano.mp3',
      serverFileName: 'stbgm_loc_trk_ui_loc_2.mp3',
      serverPath: '/user/files/stbgm_loc_trk_ui_loc_2.mp3',
      size: 4096,
      mood: 'default',
      order: 1
    });
    await libraryService.reloadViewTracks();
    controller.openModal('library');

    // 3) 【Bug 3 回归验证】开启作者模式并打开 trk_ui_1 的编辑框，同时展开 URL 指南，验证增量渲染与指南渲染零报错
    store.setState({ authorMode: true, editingTrackId: 'trk_ui_1', urlGuideOpen: true }, 'test:open_edit');
    uiShell.refreshUI({ forceFullBody: true });

    const editBoxBefore = hostEl.shadowRoot.querySelector('[data-edit-box="trk_ui_1"]');
    assert.ok(editBoxBefore, '作者模式编辑框应成功渲染');
    const titleInputBefore = editBoxBefore.querySelector('[data-field="title"]');
    assert.ok(titleInputBefore);
    titleInputBefore.value = '用户正在输入未保存的新歌名草稿';

    // 此时后台触发自动切歌/播放状态更新，同时验证主播放条与曲库激活行均渲染了 .am-eq-bars.playing 音波动效
    await playbackEngine.playTrack(store.getState().tracks[1], '后台自动切歌');

    const noDisc = hostEl.shadowRoot.querySelector('.player-strip .am-vinyl-disc');
    assert.equal(noDisc, null, '顶部播放栏左侧已按要求移除黑胶唱片');
    const stripEq = hostEl.shadowRoot.querySelector('.player-strip .am-eq-bars.playing');
    assert.ok(stripEq, '顶部播放栏左侧应在播放时显示与歌曲同款的三柱动态音波效果');
    const heroPlayBtn = hostEl.shadowRoot.querySelector('.player-strip .ctrl-btn.play-hero');
    assert.ok(heroPlayBtn, '播放栏中间播放/暂停键应为彩色圆形主按钮');
    const allCtrlBtns = hostEl.shadowRoot.querySelectorAll('.player-strip .ctrl-btn');
    assert.ok(allCtrlBtns.length >= 5, '播放栏控制键应全部为圆形按钮');

    const pillEq = hostEl.shadowRoot.querySelector('.tcard.active .track-play-pill .am-eq-bars.playing');
    assert.ok(pillEq, '曲库正在播放歌曲的左侧圆形状态位应显示跳动音波动效');
    const authorBelowBadges = hostEl.shadowRoot.querySelectorAll('.track-meta [data-role="track-sub-badges"]');
    assert.equal(authorBelowBadges.length, 2, '作者模式下歌曲 Tag 依旧保持在歌名正下方');

    const urlCardAuthorBtns = hostEl.shadowRoot.querySelectorAll('[data-track-card="trk_ui_1"] [data-role="author-actions-grid"] .author-uni-btn');
    assert.equal(urlCardAuthorBtns.length, 6, '作者模式角色 URL 曲目应完整呈现 6 个等宽等高带参考图标的小按键');

    const playingWaves = hostEl.shadowRoot.querySelectorAll('.am-eq-bars.playing');
    assert.ok(playingWaves.length >= 2, '播放时顶部播放栏左侧与曲库当前歌曲左侧均应呈现实时三柱音波动效');

    // 验证「收藏至全局」再次点击可取消收藏
    assert.equal(libraryService.isTrackCollectedInGlobalSync(store.getState().tracks[0]), false);
    await libraryService.collectCharacterTrackToGlobal('trk_ui_1');
    assert.equal(libraryService.isTrackCollectedInGlobalSync(store.getState().tracks[0]), true, '首次点击应收藏至全局');
    await libraryService.collectCharacterTrackToGlobal('trk_ui_1');
    assert.equal(libraryService.isTrackCollectedInGlobalSync(store.getState().tracks[0]), false, '再次点击应可取消全局收藏');

    const editBoxAfter = hostEl.shadowRoot.querySelector('[data-edit-box="trk_ui_1"]');
    assert.equal(editBoxAfter, editBoxBefore, '后台播放状态更新绝不能销毁重建已打开的编辑框 DOM 节点');
    const titleInputAfter = editBoxAfter.querySelector('[data-field="title"]');
    assert.equal(titleInputAfter.value, '用户正在输入未保存的新歌名草稿', '用户未保存的输入草稿必须 100% 原样保留');

    // 验证普通浏览模式下歌曲 Tag 位于歌名这一行的右边 (.track-main-row > .tbadges-right)
    store.setState({ authorMode: false, editingTrackId: null }, 'test:normal_mode');
    uiShell.refreshUI({ forceFullBody: true });
    const normalRightBadges = hostEl.shadowRoot.querySelectorAll('.track-main-row .tbadges-right');
    assert.equal(normalRightBadges.length, 2, '普通模式下每首歌的 Tag 应位于歌名这一行的右边');
    assert.ok(normalRightBadges[0].parentNode.classList.contains('track-main-row'), 'Tag 容器直接并排在歌曲主行右侧');

    // 4) 验证设置页（含舒适分行 .setting-row、外观 15 款双拼胶囊色卡展开、使用说明与免责声明展开）与分享打包页完整渲染零报错
    const settingsTabBtn = hostEl.shadowRoot.querySelector('[data-tab="plot"]');
    assert.ok(settingsTabBtn);
    store.setState({ expandedSettingSecs: { appearance: true, playback: true, ext_update: true, ext_user_manual: true, ext_disclaimer: true } });
    settingsTabBtn.click();
    assert.equal(store.getState().activeTab, 'plot');
    const swatchPairs = hostEl.shadowRoot.querySelectorAll('.pal-swatch-pair');
    assert.equal(swatchPairs.length, 15, '15 款双拼胶囊主题色标应全部正常渲染');
    const settingRows = hostEl.shadowRoot.querySelectorAll('.setting-row');
    assert.ok(settingRows.length >= 10, '设置页每一项开关均应采用独立舒适分行渲染');

    const packTabBtn = hostEl.shadowRoot.querySelector('[data-tab="pack"]');
    assert.ok(packTabBtn);
    packTabBtn.click();
    assert.equal(store.getState().activeTab, 'pack');
    const authorOverview = hostEl.shadowRoot.querySelector('[data-role="author-pack-char-overview"]');
    assert.ok(authorOverview && authorOverview.textContent.includes('共 2 首'), '打包导出作者专区应准确显示当前角色曲库总首数及 URL/本地分项首数');
    const clearBundleBtn = hostEl.shadowRoot.querySelector('[data-act="ask-confirm"][data-cfm-key="clearbundle"]');
    assert.ok(clearBundleBtn, '打包导出作者专区应提供清除已写入随卡配乐的反悔按钮');

    // 5) 验证缓存页：切换进入缓存页时 expandedCacheGroups 默认全部收拢，单行工具栏含无符号「展开/折叠」，且筛选「本地导入」时出现实心红「删除本地导入」按钮
    store.setState({ expandedCacheGroups: { 'char::alice.png': true } });
    const cacheTabBtn = hostEl.shadowRoot.querySelector('[data-tab="cache"]');
    assert.ok(cacheTabBtn);
    cacheTabBtn.click();
    assert.deepEqual(store.getState().expandedCacheGroups, {}, '从其他页签进入缓存页时必须默认收拢所有分组');
    const foldAllBtn = hostEl.shadowRoot.querySelector('[data-role="btn-toggle-all-role-cache"]');
    assert.equal(foldAllBtn && foldAllBtn.textContent, '展开/折叠', '缓存展开按钮文字应为纯文字「展开/折叠」且不带符号');

    store.setState({ cacheRoleStorageFilter: 'local_import' });
    uiShell.refreshUI({ forceFullBody: true });
    const redDelBtns = hostEl.shadowRoot.querySelectorAll('[data-act="ask-delete-local-import"]');
    assert.ok(redDelBtns.length >= 2, '筛选「本地导入」后总览与角色汇总栏必须显示实心红色「删除本地导入」按钮');

    // 6) 【Bug 4 & 生命周期零泄漏验证】调用 destroy() 后检查所有监听器、观察器、DOM 节点全部归零
    controller.destroy();

    assert.equal(env.document.getElementById(ROOT_HOST_ID), null, 'destroy() 后必须移除 Shadow Host');
    assert.equal(controller.__internal.eventBus.listenerCount(), 0, 'EventBus 监听器必须清零');
    assert.equal(controller.__internal.store.subscriberCount(), 0, 'Store 订阅者必须清零');
    assert.equal(env.window.totalListenerCount(), baselineWinListeners, 'window 事件监听器必须零泄漏还原');
    assert.equal(env.document.totalListenerCount(), baselineDocListeners, 'document 事件监听器必须零泄漏还原');
    assert.equal(env.eventSource.listenerCount(), baselineStListeners, 'SillyTavern eventSource 监听器必须零泄漏还原');
  } finally {
    if (controller) controller.destroy();
    env.cleanup();
  }
});
