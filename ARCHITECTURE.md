# ARCHITECTURE.md — 苹果喵音乐盒 v8.0.14 软件架构与多 AI 协作契约

> **致后续接手的 AI 助手（Claude / Gemini / ChatGPT 等）**：
> 在修改本项目任何代码之前，请务必完整阅读本文档。本项目由非程序员项目主理人通过多 AI 接力维护，**架构清晰度、历史数据 100% 向后兼容、零构建原生运行（Zero-Build Native ES Modules）以及 96 项既有功能零删减** 是不可逾越的最高工程红线。

## 1. 核心架构铁律（不可违背的 5 条红线）

1. **Zero-Build Native ES Modules（零构建原生模块化）**
   - 严禁引入 TypeScript、JSX、Svelte/Vue 单文件组件或任何必须执行 `npm run build` 才能被浏览器加载的语法与打包流程。
   - 运行时 **零第三方 npm 依赖**。所有 `import` 语句必须写明完整相对路径与 `.js` 扩展名（例如 `import { VERSION } from '../core/constants.js';`），确保用户直接将代码上传至 GitHub 或解压到 SillyTavern `extensions/st-apple-miao-musicbox/` 目录即可原样运行。
2. **严格六层单向无环依赖图（Strict 6-Layer DAG）**
   - 模块间依赖只能自上而下或指向更底层，**绝对禁止任何跨层反向导入或同层循环 `import`**（`tests/05-lifecycle-ui-dag.test.js` 会在每次测试时对全项目执行静态图遍历检测，一旦出现循环依赖或未解析路径直接报错拦截）。
   - 同层或上下层需要双向联动时，统一在顶层 `index.js`（Composition Root）通过构造函数依赖注入回调（`onPlayTrack`、`reloadViewTracks` 等）或 `eventBus` / `store` 解耦。
3. **100% 历史数据契约向后兼容**
   - v7.6.0 的 IndexedDB 库名、版本号、表名、索引名、全部 Settings 键名、酒馆磁盘文件名格式（`stbgm_loc_*` / `stbgm_pack_*` / `stbgm_*`）、角色卡扩展字段 `data.extensions.__st_bgm_embedded_pack__`、`.bgmpack.json` 结构以及 `window.__ST_APPLE_MIAO_BGM_EXT__` 全局桥接接口均属于**永久冻结契约**，只允许向后兼容扩展，严禁破坏性改名或升库删表。
4. **安全 DOM 构建与增量列表更新**
   - `src/ui/views/*` 与 `src/ui/shell/*` **严禁使用 `.innerHTML = ...` 拼接任何动态字符串**（静态安全测试会直接扫描拦截）。所有界面节点必须通过 `src/ui/primitives/dom.js` 提供的 `el()`、`textContent`、`safeCssColor()` 构建；静态受信内置 SVG 图标统一经过 `svgEl()` 的 `<script>/on*` 正则消毒后克隆挂载。
   - 曲库列表必须使用 `patchKeyedList()` 按曲目 ID 增量复用 DOM 节点，当某个曲目处于展开编辑态（`[data-edit-box="<trackId>"]`）时，后台切歌、进度更新或缓存状态变化**绝不能销毁或重置该编辑框内的未保存草稿**。
5. **诚实且严密的三场景安全边界**
   - 严格区分「场景一：个人自用 URL 导入」「场景二：作者随卡打包预检」「场景三：玩家进卡解包」三套策略。
   - 凡携带私有云预签名或鉴权凭证参数（`X-Amz-Signature`、`OSSAccessKeyId`、`q-signature`、`token`、`sig`、`jwt` 等）的 URL，在 `audio-fetcher.js` 中**严禁回退发送至第三方公共 CORS 代理**，且外部请求一律强制 `credentials: 'omit'` 与 `referrerPolicy: 'no-referrer'`。

## 2. 目录结构与六层单向依赖架构

依赖流向（底层在前，高层在后，高层仅允许导入底层模块）：

`Layer 1 (core)` -> `Layer 2A (security)` -> `Layer 2B (storage)` -> `Layer 3A (audio)` -> `Layer 3B (domain)` -> `Layer 4 (integrations)` -> `Layer 5 (ui)` -> `Layer 6 (index.js)`

```text
st-apple-miao-musicbox/
├── manifest.json                         # SillyTavern 官方扩展清单 (js: "index.js", css: "style.css")
├── package.json                          # 仅声明 "type": "module" 与 "test": "node --test"，零 dependencies
├── index.js                              # [Layer 6] 应用组装根 (Composition Root) 与 init/destroy 生命周期引导
├── style.css                             # 酒馆宿主「扩展」抽屉极简样式（主界面完全密封在 Shadow DOM 内）
├── README.md                             # 项目说明与安装指南
├── ARCHITECTURE.md                       # 架构设计与多 AI 协作契约（本文档）
├── FEATURES.md                           # 14 大领域 / 96 项功能全量模块映射表
├── CHANGELOG.md                          # 版本演进记录
├── CONTRIBUTING.md                       # 开发与提交规范
├── src/
│   ├── core/                             # [Layer 1] 零依赖基础设施层
│   │   ├── constants.js                  # 全局常量、数据库契约键名、8 大内置分类、QR 目录、默认设置工厂
│   │   ├── utils.js                      # 纯函数工具（拼音排序、字节/时间格式化、CSS 颜色消毒、防原型污染拷贝）
│   │   ├── event-bus.js                  # 轻量同步/异步事件总线（含 listenerCount 泄漏审计接口）
│   │   ├── store.js                      # 单一响应式状态树（支持动作标签 actionTag 供 UI 按区域精准增量更新）
│   │   └── logger.js                     # 分级日志与双通道 Toast 通知器（Shadow 内置胶囊 + 酒馆 toastr 转义回退）
│   ├── security/                         # [Layer 2A] 独立安全策略与音频内容校验层
│   │   ├── url-normalizer.js             # 多平台分享页（GitHub/GitLab/HF/Dropbox/Vocaroo/网易云等）无损转音频直链
│   │   ├── platform-whitelist.js         # 作者随卡分享 23 类已验证公共音频与云存储 HTTPS 白名单及分类展示元数据
│   │   ├── url-policy-guard.js           # 三场景 URL 安全守卫、SSRF/八进制IP/重绑定/VPC内网拦截、私有签名探测
│   │   └── audio-content-validator.js    # 二进制音频魔数嗅探器（拦截 HTML/JSON/图片/压缩包伪装，校验真实音频帧头）
│   ├── storage/                          # [Layer 2B] 数据访问与无损历史迁移层
│   │   ├── idb-adapter.js                # IndexedDB 事务封装 + 批量微任务 Memory 降级后端（修复 Bug 6 提前完成竞态）
│   │   ├── tavern-disk-store.js          # 酒馆 /api/files/upload 与 /api/files/delete 磁盘读写及本地文件在位探测
│   │   ├── track-repository.js           # 曲目 CRUD、共享音源引用计数安全删除、批量删除本地导入硬安全锁
│   │   ├── folder-repository.js          # 作用域隔离分类管理、内置分类覆盖/隐藏记录与完全一致分类无损合并去重
│   │   ├── settings-repository.js        # 播放器设置读写、出厂重置前全套快照备份与一键后悔还原、备份导入安全锁
│   │   ├── server-library-sync.js        # 跨浏览器酒馆服务端曲库与分类双向自动同步（user/files 目录 + extensionSettings 双通道镜像与删歌墓碑）
│   │   └── migration-manager.js          # v7.6.0 历史数据无损平滑迁移（candy->apple 图标、旧 IDB Blob 自动转存磁盘等）
│   ├── audio/                            # [Layer 3A] 双通道音频引擎与缓存网关层
│   │   ├── audio-deck.js                 # 单卡座封装（纯 Web Audio 优先、零 DOM <audio>、静音保活、切歌清旧预解码缓冲）
│   │   ├── audio-fetcher.js              # 三级外部音频安全拉取网关（直连 -> 酒馆 /proxy/ -> 非签名白名单受控中继）
│   │   ├── url-cache-manager.js          # URL 浏览器缓存读写、超期未听自动清理（默认 15 天）与容量上限 LRU 淘汰
│   │   ├── autoplay-unlock.js            # 顶层窗口与楼层 <iframe srcdoc> 手势捕获解锁器、前后台可见性暂停恢复
│   │   ├── tts-ducking.js                # 外部语音（HTMLMediaElement + speechSynthesis）自动侦测与平滑音量闪避
│   │   └── playback-engine.js            # 双卡座交叉淡入淡出调度、4 种循环模式、单曲锁歌、10 槽 / 180MB PCM 预算缓存与预热、故障自愈看门狗
│   ├── domain/                           # [Layer 3B] 核心业务领域服务层
│   │   ├── library-service.js            # 角色/全局曲库切换、跨角色检视作用域归属（修复 Bug 5）、排序筛选、收藏与下载
│   │   ├── plot-director.js              # 三级剧情配乐导演引擎（[BGM:] 标签 / 状态栏与 MVU 表达式 / 关键词打分）与提示词注入
│   │   ├── floor-history.js              # 楼层 BGM 快照记录与删楼回档自动退回上一幕配乐（40 会话 × 250 层 LRU）
│   │   ├── card-bundle-service.js        # 作者随卡打包全量预检（HTTP 实测自动升 HTTPS）、PNG/JSON 导出与玩家进卡静默解包
│   │   └── music-pack-service.js         # .bgmpack.json 分块导出、4MB 流式分块解析导入、全酒馆备份恢复与孤立歌单迁移
│   ├── integrations/                     # [Layer 4] SillyTavern 宿主集成层
│   │   ├── st-context.js                 # SillyTavern.getContext() 安全封装、角色/群聊唯一键提取、插件目录自动识别
│   │   ├── st-events-bridge.js           # 酒馆事件全托管绑定与解绑（修复 Bug 4 零泄漏）、启动 750ms 防抢播状态机
│   │   ├── chat-chip-decorator.js        # 聊天楼层 [BGM:] 免正则 TreeWalker 迷你黑胶胶囊渲染与点击即时回听
│   │   ├── qr-helper-bridge.js           # TavernHelper 脚本树桥接 (v6) 与原生 #qr--bar 自定义快捷按钮组同步
│   │   ├── ext-panel-wand.js             # 酒馆「扩展」管理抽屉 6 键面板与魔法棒菜单入口挂载
│   │   └── extension-updater.js          # 酒馆 Git API 在线更新与纯本地 ZIP 安装的 GitHub manifest.json 版本比对
│   └── ui/                               # [Layer 5] 统一 Design System 与 Hermetic Shadow DOM 视图层
│       ├── theme/
│       │   ├── palettes.js               # 15 款内置主题调色板、16 款应用 SVG 图标预设、30 个 UI 矢量图标
│       │   ├── theme-sync.js             # 酒馆美化 CSS 自动采样与对比度补偿、--am-* 与兼容变量实时同步
│       │   └── design-tokens.css.js      # Mobile-First 响应式样式表（--am-scale 无偏移比例缩放、.kb-compact 软键盘避让）
│       ├── primitives/
│       │   ├── dom.js                    # el() 纯 DOM 构建器、svgEl() 静态 SVG 消毒克隆器、patchKeyedList() 增量协调器
│       │   ├── controls.js               # 无偏移自定义滑块、开关、两段内联确认键、三场景 URL 规则指南、随卡确认横幅
│       │   └── modal-manager.js          # 子模态框管理器（出厂重置确认、导出格式选择、打包预检汇总、本地嵌入明细、两轮删本地确认）
│       ├── shell/
│       │   ├── floating-orb.js           # 严格圆形几何命中悬浮球、Pointer Capture 拖拽与切歌悬浮气泡
│       │   ├── mini-bar.js               # 常驻迷你悬浮播放条与点击外部空白自动收起控制器
│       │   ├── modal-chrome.js           # 主弹窗顶栏（苹果喵 8.0.0）、快捷缩放抽屉、播放器控制面板与四页签栏
│       │   └── shadow-host.js            # <html> Shadow DOM 挂载根、按 actionTag 分区增量渲染调度与全局委托事件处理器
│       └── views/
│           ├── library-view.js           # 🎧 曲库视图（角色/全局切换、分类管理抽屉、URL 批量导入、>80 首分片渲染与保草稿卡片）
│           ├── settings-view.js          # ⚙️ 设置视图（7 大折叠分区、QR 最多 3 键编排器、完整使用说明书与免责协议）
│           ├── cache-view.js             # 🧹 缓存视图（默认全收拢、物理去重核算、5 处实心红删除本地导入、孤立歌单迁移）
│           └── pack-view.js              # 📦 打包导出视图（直接展开说明文字、随卡写入/导出/瘦身卸载、独立音乐包备份恢复）
└── tests/                                # 独立自动化测试与人工验收目录
    ├── helpers/mock-browser-env.js       # 零依赖 Node 模拟浏览器 DOM / Shadow DOM / Web Audio / SillyTavern 环境
    ├── 01-url-security.test.js           # URL 直链转换、SSRF/重绑定拦截、三场景白名单、私有签名隔离与二进制魔数测试
    ├── 02-storage-migration-cache.test.js# v7.6.0 历史数据迁移、引用计数安全删除、删本地硬安全锁、URL 缓存 TTL/LRU 测试
    ├── 03-playback-engine-plot.test.js   # Bug 1 & Bug 2 回归测试、三级剧情导演引擎、MVU 规则求值与删楼回档测试
    ├── 04-card-bundle-music-pack.test.js        # Bug 5 跨角色检视作用域回归、作者 HTTP->HTTPS 升级预检、玩家零联网剔除与 4MB 流式解包测试
    ├── 05-lifecycle-ui-dag.test.js       # 全项目 DAG 零循环依赖审计、Bug 3 保草稿增量渲染、四大视图渲染与 destroy 零泄漏测试
    ├── 06-cross-browser-sync-updater-autoplay.test.js # 跨浏览器歌单同步、手动确认更新与清缓存刷新、关闭悬浮窗自播、数字角标开关与无痕隐藏默认测试
    └── MANUAL_ACCEPTANCE_GUIDE.md        # 面向非程序员的桌面与 Android 逐项人工验收手册
```

## 3. 冻结的历史数据与外部接口契约（严禁破坏）

### 3.1 IndexedDB 存储契约
- 数据库名：`ST_BGM_Studio_LocalDB_v1`，版本号：`1`（固定为 `1`，所有平滑数据演进通过 `settings` 表内的版本迁移标记在 `migration-manager.js` 中幂等执行，避免浏览器 `onupgradeneeded` 阻塞锁库）。
- Object Stores：
  1. `tracks`（`keyPath: 'id'`，索引 `charKey`）：存储全部角色曲（`char::<avatar>` / `group::<id>`）与全局曲（`__GLOBAL__`）元数据。
  2. `blobs`（`keyPath: 'id'`）：存储 URL 外链浏览器缓存（键前缀 `urlcache::<normalizedUrl>`）及磁盘不可写时的本地音频回退 Blob。
  3. `settings`（`keyPath: 'key'`）：必须保留以下核心历史键名：
     - `player_settings`：用户全部播放器与界面设置对象
     - `custom_folders_v3`：自定义音乐分类列表
     - `builtin_folder_overrides_scoped_v32`（兼容读取旧键 `builtin_folder_overrides_v3`）：按作用域隔离的内置分类改名/改色/改词记录
     - `deleted_builtin_folders_scoped_v1`：按作用域隔离的内置分类隐藏列表
     - `char_bound_folders_v1`：角色卡已显式启用的内置分类绑定表
     - `last_played_track_id_v1`：最近播放曲目 ID（供大厅启动兜底续播）
     - `last_pre_reset_snapshot_v1`：恢复出厂设置前的后悔药完整快照
     - `migrated_default_icon_apple_v590`：v7.6.0 默认图标一次性迁移标记
     - `floor_hist_<chatId>` 与 `floor_hist_chat_lru_v1`：楼层配乐回档快照与会话 LRU 队列
     - `unpacked_<charKey>_<packId>` 与 `card_url_consent_<charKey>_<packId>`：随卡配乐解包幂等戳与外链确认记录

### 3.2 酒馆服务端磁盘与角色卡契约
- 本地导入音频磁盘路径：`/user/files/stbgm_loc_<id>.<ext>`
- 随卡/音乐包落盘音频路径：`/user/files/stbgm_pack_<id>.<ext>`
- 历史旧版只读兼容路径：`/user/files/stbgm_<id>.<ext>`
- 角色卡内嵌配乐扩展字段：`character.data.extensions.__st_bgm_embedded_pack__`
- 独立音乐包文件头标识：`format: "ST_BGM_STUDIO_PACK"`
- 酒馆扩展启用配置：`extensionSettings.apple_miao_musicbox`（自动无缝回退读取历史 `extensionSettings.apple_candy_musicbox`）
- 全局窗口桥接句柄：`window.__ST_APPLE_MIAO_BGM_EXT__`（同时挂载兼容别名 `window.__ST_APPLE_CANDY_BGM_EXT__`），暴露 `openModal`、`openPrimarySurface`、`togglePlayPause`、`playNextTrack`、`playPreviousTrack`、`cycleLoopMode`、`toggleFloatingOrbVisibility`、`toggleMute`、`resetFloatingPosition`、`init`、`destroy`，供 `TavernHelper` 脚本 `st-apple-miao-qr-bridge-v6` 与用户自定义快速回复直接调用。

## 4. 数据流、状态管理与增量 UI 刷新机制

1. **状态写入 (`store.setState(patch, actionTag)` / `store.updateSettings(patch, actionTag)`)**：
   - 所有跨模块共享状态集中在 `src/core/store.js`。每次状态变更都会附带语义化 `actionTag`（例如 `'audio:progress'`、`'audio:track_changed'`、`'library:tracks_reloaded'`、`'ui:tab_changed'`）。
2. **三级精细化 UI 渲染路由 (`src/ui/shell/shadow-host.js`)**：
   - **高频进度级 (`'audio:progress'`)**：仅原地更新顶栏当前秒数文本与进度条滑块宽度（O(1) DOM 属性修改），零节点创建。
   - **播放态与缓存态级 (`'audio:playing'`、`'audio:track_changed'`、`'urlcache:progress'` 等)**：仅刷新悬浮球/迷你条/顶栏播放器状态，并对当前已打开的曲库列表执行 `patchKeyedList` 原地状态类切换，**绝不重建整个视图树，100% 保护展开的编辑框与聚焦的输入框**。
   - **结构视图级 (`'ui:tab_changed'`、`'library:tracks_reloaded'` 等)**：按当前活动页签更新主体区域，并按页签与作用域独立记忆并恢复 `scrollTop` 滚动位置。

## 5. 浏览器前端与酒馆后端的安全职责边界

任何接手维护安全模块的 AI 必须严格区分前后端能力边界，不得将后端职责虚标为前端能力：
- **浏览器扩展前端（本插件 `src/security/*` + `src/audio/audio-fetcher.js`）负责**：
  - URL 协议强校验（仅限 `http:` / `https:` 及显式允许时的 `/user/files/` 等安全同源路径，阻断 `javascript:`、`data:`、`file:`）。
  - 静态拦截 authority 段含 `@` / `\`、IPv4 内网/回环/链路本地/CGNAT/多播保留段、八进制前导零与十进制整数变形 IP、IPv6 字面量、70+ 高危端口、云厂商 `-internal / -iv / -vpc` 内网端点及已知通配符 DNS 重绑定后缀（`.nip.io`、`.sslip.io`、`.traefik.me` 等）。
  - 作者打包与玩家解包场景强制执行 **23 类公共音频托管平台 HTTPS 443 纯白名单**；玩家解包离线静态剔除非白名单外链（0 请求发出）。
  - 探测含私有鉴权签名/Token 的个人 URL，禁止将其发往第三方公共 CORS 中继，且所有跨域请求强制 `credentials: 'omit'`、`referrerPolicy: 'no-referrer'`。
  - 读取响应流时强制校验字节体积上限与真实音频二进制文件头魔数（拦截伪装成 `.mp3` 的 HTML 报错页、图片或压缩包）。
- **SillyTavern Node.js 后端负责**：
  - `/api/files/upload` 与 `/api/files/delete` 的同源鉴权、CSRF 校验与服务端磁盘目录隔离。
  - 当个人自用非 CORS 外链回退请求酒馆 `/proxy/` 接口（需用户在酒馆 `config.yaml` 主动开启 `enableCorsProxy: true`）时，**自定义域名在公网 DNS 解析后是否指向服务端局域网 IP（动态 DNS 重绑定运行期防护）由酒馆 Node 后端代理层控制，前端 JS 无法在浏览器沙箱内直接解析 DNS 记录**。

## 6. 修改规范与回归测试流程

每次完成功能开发或 Bug 修复后，**必须在交付前执行以下命令并确保 100% 通过**：

```bash
node --test tests/*.test.js
```

检查清单：
- [ ] 是否新增了任何未带 `.js` 后缀的 `import` 或第三方 npm 包？（必须为零）
- [ ] `05-lifecycle-ui-dag.test.js` 中的 DAG 循环依赖检测与 `destroy()` 监听器零泄漏检测是否通过？
- [ ] 是否在 `src/ui/views/` 或 `src/ui/shell/` 中误用了 `innerHTML`？（必须为零）
- [ ] 是否修改了 `manifest.json` 与 `src/core/constants.js` 中的 `VERSION` 并保持一致？
- [ ] 若新增或调整了功能，是否同步更新了 `FEATURES.md`、`CHANGELOG.md` 与对应的自动化测试用例？

## 7. v8.0.6 跨端同步一致性、单事务持久化与外部序列化隔离契约

1. **无 CAS 服务端同步边界契约（`src/storage/server-library-sync.js`）**：
   - 酒馆 `/api/files/upload` 为整文件覆盖写（无服务端条件锁/CAS）。客户端必须遵循「Pre-Flight 同步染色 -> 读取最新快照 -> 合并本地状态与 `pendingMutations` -> 生成新 `writeToken` 并仅继承本次已观察快照的 `recentWriteTokens (<=64)` -> 上传 -> `60~85ms` 即时回读校验（冲突自动退避重试最多 3 次）-> 精确逐项比对销账 -> `2.8s~3.8s` 延迟复核 + 前台 `45s` 反熵巡检」。
   - 严禁仅凭整曲 `updatedAt` 较新销账全部 `pendingMutations`；必须逐字段组（12 组 `fieldStamps`）、逐生命周期操作（`upsert/restore/delete`）、逐客户端播放水位（G-Counter `playByClient[cid]`）及逐分类键（5 级全序 `folderItemStamps`）验证服务端快照确已采纳或合法取代后方可清理。
2. **跨 ObjectStore 单事务原子提交契约（`idb-adapter.js` / `track-repository.js` / `folder-repository.js`）**：
   - 所有业务数据变更（`tracks`、`blobs`、四类分类 `settings`）必须与对应的墓碑及 `pendingMutations` 在**同一笔 IndexedDB `readwrite` 事务**中同步挂载并提交；严禁在 `db.transaction()` 与首个请求之间插入 `await` 微任务间隙，严禁在事务内部夹杂网络 `fetch` 或定时器。
3. **外部序列化正白名单零泄漏契约**：
   - `_provenance` 仅存在于本地 `tracks` 表记录、`CUSTOM_FOLDERS` 项及本地 `pendingMutations` 中，**物理禁止**挂载到 `folderItemStamps` 上。
   - 所有 4 个外部载荷出口（`stbgm_server_library_v1.json`、`extensionSettings.libraryMirror`、角色卡 `__st_bgm_embedded_pack__`、独立 `.bgmpack.json`）必须通过新建对象正白名单构造，严禁泄露 `_provenance`、`provenance`、`originKind`、`remotePresence`、`createdByClientId`、`everEnteredSync`、`pendingMutations`、`clockState`、`unconfirmedUploads` 等内部字段。
