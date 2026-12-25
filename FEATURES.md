# 05 · 《苹果喵音乐盒 v1.1.4 正式版（完整演进 全量功能演进与验收对照表》

> **验收总结**：以下 15 大功能域、**103 项具体实装功能（F-01～F-103）** 完整覆盖 v7.6.0 基线功能（F-01～F-96）以及 v1.0.1～v1.1.4 演进新增能力（F-97～F-103）。在六层原生 ES Modules（共 48 个运行时模块）架构下，**全部 103 项功能均已 100% 实装（0 删减），并通过 Node.js `node --expose-gc` 全部 80 项无尘室自动化回归测试（80/80 全绿通过）。**

## A. 核心双通道播放引擎（11 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-01** | 纯 Web Audio API 优先播放（零 DOM `<audio>` 节点挂载，彻底屏蔽手机下拉通知栏系统播放器） | `L3744-L4285` (`createPersistentDeck`) | `src/audio/audio-deck.js` | ✅ 已完成 | ✅ 已通过 | 无（`05-lifecycle-ui-dag.test.js` 校验全页与 Shadow DOM 内 `<audio>` 节点数为 0） |
| **F-02** | 浏览器 `MediaSession` 非破坏式空白卡片抑制与多插件共存恢复（`suppressBrowserMediaSession` / `restoreBrowserMediaSession`） | `L65-L78` | `src/audio/audio-deck.js` | ✅ 已完成 | ✅ 已通过 | 自动保护酒馆与其他 TTS/音乐插件的元数据与处理器并在卸载时恢复 |
| **F-03** | `activeDeck` / `standbyDeck` 双卡座无缝交叉淡入淡出（0～5.0 秒可调，默认 0.7s，单武装卡座互斥防叠音） | `L4096-L4101`, `L4454-L4488`, `L6283-L6299` | `src/audio/playback-engine.js` | ✅ 已完成 | ✅ 已通过 | 无（完整保留单卡座互斥锁，杜绝双曲叠音） |
| **F-04** | 0 音量循环静音节点后台持续保活（`syncBackgroundKeepAliveNode`，防移动端跨曲瞬间挂起 `AudioContext`） | `L3778-L3808` | `src/audio/audio-deck.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-05** | 打开与刷新酒馆零点击秒开播（40ms 探测 + 非零初始音量 HTML5 `<audio>` 直连首播探测，被拒 <2ms 瞬毁） | `L3840-L3846`, `L6565-L6781`, `L6874-L6882` | `src/audio/playback-engine.js` | ✅ 已完成 | ✅ 已通过 | 无（保留 Blink 非零音量首播规则） |
| **F-06** | 首次页面交互时从 HTML5 流按当前精确秒数无缝热升级至纯 Web Audio 引擎并销毁 `<audio>` | `L5152-L5196`, `L6765-L6778` | `src/audio/playback-engine.js`, `src/audio/audio-deck.js` | ✅ 已完成 | ✅ 已通过 | 无（**已修复 Bug 1**：`loadTrackSource` 切歌时清空旧曲预解码缓冲与 `pendingWaTrackId`，通过专项回归单测） |
| **F-07** | 单曲独立音量增益（`gainPct` 15%～180%）与全局音量、TTS 闪避系数实时叠加计算 | `L3027-L3032`, `L4400-L4418` | `src/audio/audio-deck.js`, `src/core/utils.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-08** | 单曲跳过前奏起播秒数（`startSec` 0～3600s）、编辑栏一键「取当前秒」及硬件循环 `loopStart` 对齐 | `L3034-L3038`, `L3982-L3995`, `L4386-L4398`, `L14983-L14988` | `src/audio/audio-deck.js`, `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-09** | 播放进度条实时显示与拖拽跳转（Seek）、全局音量滑块（含 `±5%` 微调步进键）与一键静音切换 | `L4061-L4079`, `L11632-L11652`, `L13569-L13585`, `L13637-L13655` | `src/ui/shell/modal-chrome.js`, `src/ui/primitives/controls.js` | ✅ 已完成 | ✅ 已通过 | 无（进度走 O(1) 独立 DOM 通道，废除 CSS `zoom` 消除拖拽坐标偏差） |
| **F-10** | 10 槽位 + 180MB 长期 PCM 预算的 Web Audio `AudioBuffer` 内存 LRU 缓存（零 `rawBlob` 双重驻留、活动/淡出音频防中断保护、>180MB 超大单曲允许当次播放但不入长期缓存）与下一首 1.2s 受控后台预热解码（`schedulePrewarmNextTrack`） | `L3750-L3751`, `L3848-L3881`, `L6918-L6936` | `src/audio/playback-engine.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-11** | 2.5s 循环播放看门狗（`mountLoopWatchdog`：监测异常暂停、进度冻结自动微推与后台自唤醒） | `L7258-L7417` | `src/audio/playback-engine.js` | ✅ 已完成 | ✅ 已通过 | 无（`destroy()` 时严格清理定时器） |

## B. 播放队列、循环模式与故障自愈（8 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-12** | 4 种循环模式一键切换：`list`（列表循环）、`single`（单曲循环）、`shuffle`（随机播放）、`folder`（分类循环） | `L7052-L7097`, `L7241-L7256`, `L13511-L13516` | `src/audio/playback-engine.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-13** | `单曲循环` 严格锁歌机制：忽略所有剧情关键词、状态栏/MVU、`[BGM:]`、回档与切库自动切歌；C++ 硬件无缝循环并按圈累加收听次数 | `L3822-L3833`, `L4990`, `L6255-L6266`, `L7776`, `L14498` | `src/audio/playback-engine.js`, `src/domain/plot-director.js`, `src/domain/floor-history.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-14** | 随机播放历史回退栈（`playHistoryStack` 最多 40 首，点「上一首」精确按刚听过的历史顺序回退） | `L6341-L6346`, `L7050`, `L7068-L7077` | `src/audio/playback-engine.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-15** | 有效播放池动态合成（角色专属优先、角色混播全局开关 `includeGlobalFoldersInChar`、未配专属歌回退全局开关 `fallbackToGlobal`） | `L4892-L4938`, `L4951-L4961` | `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-16** | 酒馆大厅首页启动兜底选曲（全局库为空时自动回退上次播放曲目 `last_played_track_id_v1` 或任意可用曲目） | `L8004-L8021` | `src/integrations/st-events-bridge.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-17** | 播放失败自动自愈策略（支持设置「⏭️ 跳过直接播下一首」或「⏮️ 自动回播上一首」，单曲循环下原地最多 4 次退避重试绝不乱跳歌） | `L6020-L6246`, `L13228-L13234` | `src/audio/playback-engine.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-18** | 删除当前正在播放歌曲（单曲删除或批量删除本地导入）时的播放状态衔接 | `L9289-L9298` | `src/audio/playback-engine.js`, `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无（**已修复 Bug 2**：删正在播放歌曲自动平滑续播下一首，暂停删歌绝不误锁启动自播，通过专项回归单测） |
| **F-19** | 后台持续连播与可选「退出浏览器/切后台瞬时暂停」（回前台自动恢复播放，带本地选文件窗口失焦 1.2s 豁免保护） | `L5236-L5372`, `L13240` | `src/audio/playback-engine.js`, `src/audio/autoplay-unlock.js` | ✅ 已完成 | ✅ 已通过 | 无（**已修复 Bug 7**：彻底清理废弃的 `enterExternalAudioInterruptionPause` 空转死代码） |

## C. TTS 语音自动闪避（3 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-20** | 外部 TTS `<audio>/<video>` 播放事件捕获、`HTMLMediaElement.prototype.play` 监听（过滤自有 `__stBgmOwned` 与静音元素）及 `speechSynthesis` 轮询 | `L4519-L4632` | `src/audio/tts-ducking.js` | ✅ 已完成 | ✅ 已通过 | 无（幂等原型链安全包裹，无插件冲突） |
| **F-21** | 角色说话时平滑压低背景音乐至设定百分比（5%～90%，默认 25%，280ms 渐变），说完后 380ms 防抖恢复原音量 | `L4496-L4546`, `L13250-L13255` | `src/audio/tts-ducking.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-22** | TTS 闪避实时视觉反馈（播放器标题旁显示「🎙️ 闪避中」徽章，悬浮球亮翠绿色呼吸边框 `.orb.ducking`） | `L11325`, `L13533-L13535`, `L13696` | `src/ui/shell/floating-orb.js`, `src/ui/shell/modal-chrome.js` | ✅ 已完成 | ✅ 已通过 | 无 |

## D. 曲库管理、双作用域与多维排序搜索（12 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-23** | 「👤 角色音乐」（支持单人卡 `char::<avatar>` 与群聊 `group::<id>`，显示实时曲目计数）与「🌐 全局音乐：通用」一键切换及无锁切库自动试听 | `L567-L600`, `L12466-L12471`, `L14487-L14518` | `src/domain/library-service.js`, `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无（**已修复 Bug 5**：跨角色检视编辑时导入与新建分类精准命中检视角色，通过专项回归单测） |
| **F-24** | 默认纯净听歌视图 vs 「🛠️ 作者模式 / 退出作者」显眼独立切换按钮 | `L11418-L11419`, `L12167-L12179`, `L12478`, `L14477-L14486` | `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-25** | 作者模式曲目卡片两行对称操作网格（第 1 行：⭐设默认、✏️编辑、📁转移分类；第 2 行：角色库为🤍收藏至全局 / 全局库为➕加入角色音乐、⬇️下载、🗑️删除）及来源/分类独立徽章行 | `L12186-L12274` | `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-26** | 设置与取消默认出场曲目（`⭐ 设默认 / ⭐ 已默认`，同一作用域内自动保持唯一默认曲） | `L14958-L14975` | `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-27** | 曲目详细参数内联编辑栏（修改曲名、外链直连 URL + 独立 `?` 规则提示开关、更换本地音源、所属文件夹、单曲音量、跳过前奏、状态栏/MVU 规则、触发 Tag） | `L12060-L12142`, `L14841-L14852`, `L14989-L15072` | `src/ui/views/library-view.js`, `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无（**已修复 Bug 3**：`patchKeyedList` 增量协调确保后台切歌绝不冲刷已展开编辑框内的未保存草稿，通过专项回归单测） |
| **F-28** | 同曲库内一键「📁 转移分类」（仅当原触发词为默认词库时智能同步新分类默认触发词，单分类时提供快捷「➕ 新增本曲库分类…」入口） | `L12202-L12237`, `L14672-L14728` | `src/domain/library-service.js`, `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-29** | 一键将角色音乐「❤️ 收藏至全局」（自动归入全局「角色卡收藏」分类，标记 `🃏 出自：<角色名>`，通过 `sharedLocalRefId` / `sharedBlobId` / 同 URL 共享底层音频，零重复内存占用） | `L47-L48`, `L9117-L9220` | `src/domain/library-service.js`, `src/storage/track-repository.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-30** | 作者模式外链歌曲「⬇️ 下载」按钮（直接将音频拉取为本地文件 Blob 触发下载并顺带写入浏览器缓存，绝不跳转外部网页） | `L2096-L2104`, `L9223-L9274` | `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-31** | 作者模式单曲两段确认删除（`🗑️ 删除` -> `⚠️ 确认删除此歌曲 / 取消`），按共享引用计数安全清理无其他曲目引用的酒馆磁盘文件或浏览器缓存 | `L9284-L9401`, `L12254-L12259`, `L15073-L15095` | `src/storage/track-repository.js`, `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无（引用计数安全保护通过 `02-storage-migration-cache.test.js` 验证） |
| **F-32** | 角色音乐 7 种排序与全局音乐 8 种排序（含双曲库最近播放排序、按添加时间最新/最早优先，全局额外支持相同角色卡分类排序） | `L4634-L4823`, `L12312-L12345` | `src/domain/library-service.js`, `src/core/utils.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-33** | 歌曲收听次数（`playCount`）与最近播放时间戳自动统计（1.2s 防抖，同步刷新共享 URL 兄弟曲目活跃时间防误淘汰，按收听排序时展示 `🎧 N次` 徽章） | `L4825-L4870`, `L12161-L12163` | `src/storage/track-repository.js`, `src/audio/playback-engine.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-34** | 曲库实时防 IME 打断搜索（支持一键清空 `✕`、无结果一键「重置筛选与搜索」，全局库支持综合全搜 / 仅搜歌名 / 仅搜角色名 / 仅搜分类名 / 仅搜标签 5 种模式） | `L11790-L11836`, `L12488-L12503`, `L13743-L13770` | `src/ui/views/library-view.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 无（结合 >80 首渐进分批渲染，大曲库搜索 0 卡顿） |

## E. 音乐分类（文件夹）系统（6 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-35** | 内置 8 大通用场景分类（默认/日常、欢快/轻松、温柔/治愈、浪漫/暧昧、静谧/夜色、悲伤/虐心、悬疑/暗黑、战斗/危机）及旧版 4 退役分类透明重映射 | `L81-L154`, `L2749-L2754` | `src/core/constants.js`, `src/storage/folder-repository.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-36** | 分类作用域严格隔离：全局库默认可见 8 大分类；未配置分类的新角色卡默认仅展示 1 个「默认 / 日常」，角色自定义分类与内置改名互不污染其他角色或全局 | `L3041-L3127` | `src/storage/folder-repository.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-37** | 带彩色发光圆点与实时曲目计数的分类筛选下拉菜单 | `L11928-L11931`, `L12277-L12310` | `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-38** | 「🗂️ 管理分类」抽屉：默认打开定位至「已有分类」编辑模式（支持修改名称、11 款色板颜色、默认触发 Tag 词库及两段确认删除分类并自动将曲目回退至默认分类） | `L156-L158`, `L9508-L9681`, `L11862-L11926`, `L14519-L14588` | `src/storage/folder-repository.js`, `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-39** | 「➕ 新增分类」双路径：支持从剩余未添加的内置默认分类中一键点选新增，或自建全新自定义分类；URL 导入抽屉内支持免离开快速新增分类并自动选中 | `L9467-L9506`, `L11838-L11860`, `L11974-L11989` | `src/storage/folder-repository.js`, `src/ui/views/library-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-40** | 同作用域内「名称 + 颜色 + 归一化触发词」100% 一致的分类自动无损合并去重（`dedupeIdenticalFoldersInDatabase`） | `L2873-L3017`, `L9524-L9544`, `L9600-L9610` | `src/storage/folder-repository.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `02-storage-migration-cache.test.js` 单测验证） |

## F. 本地音频导入与酒馆磁盘存储（5 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-41** | 标准 `<input type="file">` 免权限弹窗多文件选择器（支持批量选 `.mp3/.wav/.ogg/.flac/.m4a/.aac/.webm/.opus` 音频及混选 `.json` 音乐包自动分流导入） | `L8919-L8923`, `L11654-L11677` | `src/ui/primitives/controls.js`, `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-42** | 本地导入音频直传酒馆 `user/files/stbgm_loc_*` 目录持久化（浏览器 IndexedDB `0 B` 占用，上传失败自动降级本地会话 File + IndexedDB 兜底） | `L2018-L2062`, `L8984-L9020` | `src/storage/tavern-disk-store.js`, `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-43** | 导入音频时按当前筛选分类或根据文件名中英文情绪词自动智能匹配分类与默认触发 Tag（`guessFolderIdFromFilename`），导入后未播放时自动开播试听 | `L1446-L1476`, `L8979-L8983`, `L9035-L9041` | `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-44** | 本地音源可用性非阻塞后台探测（`probeAllLocalTracksAvailability`）：文件缺失时在普通视图与缓存页标红「本地文件不存在」，文件恢复或重新导入同名文件时自动重关联、清故障锁并恢复播放 | `L5457-L5632`, `L8928-L8977`, `L12050-L12054` | `src/storage/tavern-disk-store.js`, `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-45** | 作者编辑栏内单曲「📂 更换音频 / 选择音频存入酒馆」原地替换酒馆磁盘音源并清理旧磁盘文件 | `L8816-L8892`, `L12096-L12104`, `L14927-L14941` | `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |

## G. URL 导入、平台直链转换与三级安全音频拉取（6 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-46** | URL 导入抽屉支持单首指定曲名、多行批量导入（`URL`、`曲名 \| URL`、`URL \| 曲名`、`曲名 \| 分类 \| URL`、忽略 `#` 与 `//` 注释行、自动提取文件名做曲名）及可展开的 URL 支持/禁止规则说明 | `L1415-L1433`, `L3171-L3228`, `L9048-L9115`, `L11933-L12022` | `src/domain/library-service.js`, `src/ui/views/library-view.js`, `src/ui/primitives/controls.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-47** | 多平台分享链接自动转直链（Markdown 链接剥离、GitHub/GitLab/Codeberg/Gitee/HuggingFace `blob` 页转 `raw/resolve`、Dropbox 转 `dl.dropboxusercontent.com/?raw=1`、Vocaroo 短链转 MP3 CDN、网易云单曲页转 `outer/url`） | `L603-L656` | `src/security/url-normalizer.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `01-url-security.test.js` 验证） |
| **F-48** | 个人自用 URL 安全校验策略（广泛支持公网 HTTP/HTTPS 直链与酒馆安全同源相对路径 `/user/files/` 等，不受作者白名单限制，自动拦截非 HTTP(S) 协议、网页播放页、网盘页、账密 `@`、高危端口、内网/八进制 IP 及 DNS 重绑定后缀） | `L659-L873` | `src/security/url-policy-guard.js` | ✅ 已完成 | ✅ 已通过 | 无（增补云厂商 `-internal / -iv / -vpc` 内网端点与八进制 IP 拦截，通过单测验证） |
| **F-49** | 作者随卡分享公共平台纯白名单校验策略（由 20 类扩展至 23 类已验证公共音频与云存储平台，强制 HTTPS 443，屏蔽云厂商内网端点，**全程零陌生域名逐首授权弹窗**） | `L890-L1322` | `src/security/platform-whitelist.js`, `src/security/url-policy-guard.js` | ✅ 已完成 | ✅ 已通过 | 无（新增七牛/又拍公共存储、火山引擎 TOS / 京东云 OSS、SourceForge / itch.io 静态 CDN） |
| **F-50** | 三级外部音频拉取与缓存网关（Stage 0: IndexedDB 命中 -> Stage 1: `no-referrer` + `credentials: 'omit'` 直连 -> Stage 2: 酒馆同源 `/proxy/` -> Stage 3: 受控公共 CORS 中继，首次拉取成功自动缓存免二次流量） | `L2107-L2145`, `L2265-L2450` | `src/audio/audio-fetcher.js` | ✅ 已完成 | ✅ 已通过 | 无（新增私有签名 URL 防外泄硬隔离，绝不发往公共 CORS 代理，通过单测验证） |
| **F-51** | 严苛二进制音频内容校验（流式响应体积上限截断、非音频 MIME 拦截、剥离 BOM/空白拦截 HTML/XML/JSON 伪装响应、拦截图片/PDF/压缩包/可执行程序，正向验证 MP3/AAC/Ogg/WAV/AIFF/FLAC/M4A/WebM 魔数与帧头） | `L2151-L2263` | `src/security/audio-content-validator.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `01-url-security.test.js` 验证） |

## H. 三源存储与缓存管理器（10 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-52** | 「📊 音乐存储与缓存总览」面板（展示总曲目数、URL导入/本地导入/音乐包导入三栏曲目数与物理去重占用体积，支持点击「展开说明 / 收起说明」查看详细存储规则） | `L12529-L12706`, `L13070-L13111` | `src/ui/views/cache-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-53** | 「👤 角色缓存」与「🌐 全局缓存（按音乐分类分组）」并排子页切换；每次打开弹窗或切换到缓存页时，**所有角色分组与全局分类分组默认全部处于收拢状态**，支持一键「🔽 全部展开 / 🔼 全部合拢」及单项折叠 | `L11713`, `L12864`, `L12976`, `L13016-L13036`, `L14428-L14431`, `L15099-L15123` | `src/ui/views/cache-view.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 无（默认全部收拢规范已由 `05-lifecycle-ui-dag.test.js` 自动断言验证） |
| **F-54** | 角色缓存与全局缓存各自独立的实时搜索框 + 存储位置下拉筛选器（`📍 全部` / `URL导入` / `本地导入` / `音乐包导入`），输入搜索词时自动展开命中的分组 | `L12709-L12751`, `L12813-L12847`, `L13795-L13829` | `src/ui/views/cache-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-55** | 缓存曲目行标准两行布局：第 1 行左歌名 + 右侧对齐操作按钮（已缓存 URL 显示「🧹 清浏览器缓存」，未缓存 URL 无冗余按钮，本地导入与音乐包导入显示「🛠️ 跳转作者编辑」直达对应卡片并展开编辑栏）；第 2 行展示存储徽章与分类标签 | `L12753-L12811`, `L14853-L14892` | `src/ui/views/cache-view.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-56** | 选中「本地导入」筛选后，在 **① 音乐存储与缓存总览、② 角色缓存汇总栏、③ 全局缓存汇总栏、④ 单张角色卡栏、⑤ 全局单分类栏** 共 **5 处**全部显示实心红色（`.btn.danger-solid`）「🗑️ 删除本地导入」按钮 | `L12897-L12899`, `L12996-L12998`, `L13023-L13025`, `L13034-L13036`, `L13094-L13097` | `src/ui/views/cache-view.js` | ✅ 已完成 | ✅ 已通过 | 无（5 处实心红按钮完整保留并通过 UI 自动化测试断言） |
| **F-57** | 「🗑️ 删除本地导入」**两轮递进式高危确认弹窗**（第 1 轮说明作用范围、曲目数、体积及清除酒馆源文件的不可逆风险 -> 点「继续删除」进入第 2 轮最终红色警告框 -> 点「确认彻底删除」仅精准清除范围内的本地导入曲目及无共享源文件，绝不误伤 URL 或音乐包曲目） | `L14031-L14067`, `L15155-L15291` | `src/ui/primitives/modal-manager.js`, `src/storage/track-repository.js` | ✅ 已完成 | ✅ 已通过 | 无（`executeBatchDeleteLocalImportTracks` 硬安全锁已通过专项单测验证） |
| **F-58** | 多粒度 URL 浏览器缓存清理（总览「🧹 仅清空外链浏览器缓存 (保留歌单)」、单角色卡「🧹 清空此卡缓存」、全局单分类「🧹 清空此分类缓存」、单曲「🧹 清浏览器缓存」），只释放缓存字节，100% 保留歌单与 URL | `L9318-L9355`, `L9403-L9464` | `src/audio/url-cache-manager.js`, `src/domain/library-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-59** | 超期未播放 URL 浏览器缓存自动清理（默认超过 30 天未听自动清缓冲，范围 1～3650 天可调，跳过当前播放曲目，共享 URL 取最新活跃时间） | `L5637-L5725`, `L13242-L13243` | `src/audio/url-cache-manager.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `02-storage-migration-cache.test.js` 验证） |
| **F-60** | URL 浏览器缓存总容量上限 LRU 自动淘汰（默认上限 200 MB，范围 20～4096 MB 可调，超出时按最早收听顺序释放旧缓存，绝不删歌单）与 HTML5 流式缓冲进度估算记录 | `L5378-L5450`, `L5728-L5863`, `L13244-L13245` | `src/audio/url-cache-manager.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `02-storage-migration-cache.test.js` 验证） |
| **F-61** | 未匹配角色卡（孤立歌单）安全保护与迁移管理：角色改名或卡未导入时绝不自动误删，标「⚠️ 未匹配角色卡」并提供「🔗 迁移至当前角色」（自动合并同名去重并迁移专属分类）与「🗑️ 删歌单与缓存」；仅在收到酒馆显式 `CHARACTER_DELETED` 事件时自动清理被删卡数据 | `L8063-L8351`, `L12876-L12884`, `L15896-L15898` | `src/domain/library-service.js`, `src/integrations/st-events-bridge.js` | ✅ 已完成 | ✅ 已通过 | 无 |

## I. 智能剧情感应、MVU 变量联动与楼层回档（8 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-62** | AI 最新消息检测与思维链/变量更新块剥离（自动过滤 `<think>`, `<thinking>`, `<thought>`, `<reasoning>`, `<UpdateVariable>`, `<StatusPlaceHolderImpl>` 及 HTML 注释，仅评估角色叙事正文，忽略用户楼层与系统消息） | `L1516-L1526`, `L7852-L7879` | `src/domain/plot-director.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-63** | 显式配乐指令标签切歌：解析 `[BGM: xxx]`、`【BGM: xxx】`、`<bgm>xxx</bgm>`，支持精确曲名、最短包含曲名及分类名随机选曲（自动忽略 `stop/off/none/静音` 标签防止意外断播） | `L7745-L7796` | `src/domain/plot-director.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `03-playback-engine-plot.test.js` 验证） |
| **F-64** | 状态栏键值与经典 MVU 变量规则引擎（兼容 `chatMetadata.variables`、`msg.variables[swipe_id]`、`stat_data`、MVU `[值, "描述"]` 二元元组解包及正文 `时间/地点/天气/场景/心情:` 提取，支持 `>=, <=, !=, ==, =, >, <, ~, :` 与 `+`/`&&`/`,` 组合条件，按最高特异性命中切歌） | `L1501-L1512`, `L1528-L1670`, `L7798-L7814` | `src/domain/plot-director.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `03-playback-engine-plot.test.js` 验证） |
| **F-65** | 零 Token 剧情关键词情绪感应切歌（可调防误触最少命中数阈值 1～10 默认 2；若新命中曲目与当前播放曲目同属一分类且当前曲目命中分未落后，则保持平滑不乱切） | `L7816-L7850`, `L13262-L13263` | `src/domain/plot-director.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `03-playback-engine-plot.test.js` 验证） |
| **F-66** | AI 导演 `[BGM: 曲名]` 动态提示词自动注入（通过 `ctx.setExtensionPrompt` 注入最多前 60 首可用曲目与分类列表，清洗括号控制字符防 Prompt 注入，关闭开关或销毁插件时立即清空注入） | `L7697-L7743`, `L13264` | `src/domain/plot-director.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-67** | 聊天楼层免正则迷你黑胶唱片芯片渲染（`💿 曲名`，`TreeWalker` 跳过 `CODE/PRE/SCRIPT/TEXTAREA`，支持「💿 楼层迷你唱片 / 🙈 无痕隐藏 / 📝 保持原样」三态无缝切换及 `MutationObserver` 动态追踪） | `L7548-L7626`, `L7652-L7668`, `L13185-L13191` | `src/integrations/chat-chip-decorator.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-68** | 点击聊天楼层 `💿 曲名` 唱片芯片即时回听该楼层配乐（点击芯片明确写为 `stop/静音` 时可执行手动渐隐停播） | `L7629-L7650` | `src/integrations/chat-chip-decorator.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-69** | 删楼与回档自动退回上一幕配乐（记录每层楼当时的 BGM ID，监听 `MESSAGE_DELETED` 或聊天长度缩短时自动向前回溯恢复最近有效配乐；维护最多 40 个聊天会话、每会话 250 层楼的 LRU 自动清理防存储膨胀） | `L4964-L5020`, `L7856-L7861`, `L13266` | `src/domain/floor-history.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `03-playback-engine-plot.test.js` 验证） |

## J. 角色卡随卡打包、导出与自动解包（9 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-70** | 随卡配乐全歌单一次性预检（`runAuthorCardPackPreflight`）：不遇错即停，一次性扫描全角色歌单，自动对白名单平台上的明文 `http://` 外链执行 Range/Fetch 实测音频验证并无损升级为 `https://` | `L1183-L1201`, `L2454-L2564`, `L9719-L9819` | `src/domain/card-bundle-service.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `04-card-bundle-music-pack.test.js` 验证） |
| **F-71** | 随卡打包失败结果汇总弹窗：清晰列出合规曲数、自动升级 HTTPS 曲数、每首未通过歌曲的来源域名与具体原因，支持逐首点击「✏️ 跳转编辑」（直达该曲 URL 输入框并聚焦选中）、展开白名单说明注释，或一键「⏭️ 跳过失败歌曲继续打包其余合规歌曲」 | `L13953-L14014`, `L14333-L14357`, `L14893-L14926` | `src/ui/primitives/modal-manager.js`, `src/domain/card-bundle-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-72** | 打包/导出检测到非 URL 本地音乐时的体积明细确认弹窗：列出每首本地音乐名称、是否待补原文件及单曲/总计占用内存（支持原地点击「📂 补选本地音频」补齐缺失文件后实时刷新列表），由用户确认是否继续嵌入导出 | `L9684-L9713`, `L14068-L14102`, `L15345-L15429` | `src/ui/primitives/modal-manager.js`, `src/domain/card-bundle-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-73** | 「📌 仅打包写入当前角色卡」：校验单曲 ≤40MB、累计内嵌 ≤100MB，连带打包角色专属分类、内置分类覆盖与已删内置分类至 `data.extensions.__st_bgm_embedded_pack__`（优先 `writeExtensionField`，回退 `/api/characters/merge-attributes`），绝不夹带作者个人设置 | `L10395-L10652`, `L13271` | `src/domain/card-bundle-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-74** | 「📦 打包并导出」角色卡（支持导出 `.png` 或 `.json` 带配乐角色卡，可在设置页预设「每次弹窗询问 / 默认 PNG / 默认 JSON」免二次弹窗） | `L10669-L10802`, `L13193-L13199`, `L14104-L14114`, `L15332-L15344` | `src/domain/card-bundle-service.js`, `src/ui/views/pack-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-75** | 随卡配乐实时状态卡片与「🧹 卸载随卡配乐 (瘦身还原)」（一键清空角色卡内嵌配乐数据还原轻量纯净卡，同时完好保留本地曲库） | `L10654-L10667`, `L10804-L10816`, `L13399-L13429` | `src/domain/card-bundle-service.js`, `src/ui/views/pack-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-76** | 玩家进卡串行锁自动解包（`checkAndUnpackEmbedded`）：离线检查单曲 ≤40MB / 整包 ≤100MB / ≤300 首结构上限，内嵌 Base64 音频自动上传至酒馆 `user/files/stbgm_pack_*`，同名无音源损坏记录自动修复 URL，已解包 `packId` 打戳防重复导入 | `L1335-L1393`, `L3129-L3169`, `L3230-L3587` | `src/domain/card-bundle-service.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `04-card-bundle-music-pack.test.js` 验证） |
| **F-77** | 进卡解包严格分类作用域重映射防污染（`sanitizeScopedFolderId` 强制将卡片自带分类约束在 `char::<avatar>::` 作用域内，杜绝恶意卡片伪造 `__GLOBAL__::` 篡改全局分类） | `L495-L508`, `L3329-L3440` | `src/core/utils.js`, `src/domain/card-bundle-service.js` | ✅ 已完成 | ✅ 已通过 | 无（通过 `04-card-bundle-music-pack.test.js` 验证） |
| **F-78** | 随卡外链载入确认模式与拦截横幅：默认进卡直接无感自动载入白名单外链并播放；若玩家在设置开启「初次进入新角色卡需手动确认」，显示未联网待确认横幅（悬浮球亮黄点），支持选择「✅ 允许并载入 / 💾 仅载入本地音频 / 🚫 拒绝外链」；全非白名单卡自动零请求阻断并提示 | `L3268-L3327`, `L12347-L12420`, `L13239`, `L15292-L15329` | `src/domain/card-bundle-service.js`, `src/ui/primitives/controls.js` | ✅ 已完成 | ✅ 已通过 | 无 |

## K. 独立音乐包与全酒馆备份恢复（4 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-79** | 打包导出页曲库实时统计概览条（显示当前角色曲数、全局通用曲数、全酒馆合计曲数及含配乐角色卡张数）与直接展开的说明提示文字 | `L13434-L13490` | `src/ui/views/pack-view.js` | ✅ 已完成 | ✅ 已通过 | 无（严格保持说明文字直接展开展示） |
| **F-80** | 分作用域导出 `.bgmpack.json` 音乐包（支持「📤 导出当前角色音乐」「导出全局音乐」「导出全酒馆完整备份」，采用按曲目分块 `Blob` 组装防内存溢出，连带导出对应分类、颜色、触发词与全库设置） | `L9821-L10047`, `L13491-L13498` | `src/domain/music-pack-service.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-81** | 三模式导入 `.bgmpack.json` 音乐包（支持「📥 导入到当前角色音乐」「导入到全局音乐」「恢复全酒馆完整备份（按原角色/全局归属还原）」，支持最高 5,000 首 / 1,500MB 大备份、自动按曲名+音源签名去重、内嵌音频自动落盘 `user/files/stbgm_pack_*`） | `L1395-L1413`, `L10049-L10393`, `L13499-L13507` | `src/domain/music-pack-service.js` | ✅ 已完成 | ✅ 已通过 | 无（新增 4MB 分块流式 JSON 解析器防手机 OOM，通过 `04-card-bundle-music-pack.test.js` 验证） |
| **F-82** | 备份导入本地安全设置防篡改锁：恢复全库备份设置时，强制锁定玩家本地的 `requireFirstCardUrlConfirm` 与 `autoCheckExtUpdate` 等安全隐私开关，绝不允许外部音乐包静默降级安全配置 | `L10188-L10205` | `src/domain/music-pack-service.js`, `src/storage/settings-repository.js` | ✅ 已完成 | ✅ 已通过 | 无 |

## L. Hermetic Shadow DOM 界面、主题与窗口交互（9 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-83** | `<html>` 根节点 Shadow DOM 密封隔离挂载与真实物理视口坐标纠偏（免疫任何酒馆美化主题的全局 CSS 污染及 `body` `transform/filter` 导致的 `position: fixed` 偏移） | `L11259-L11302`, `L15645-L15685` | `src/ui/shell/shadow-host.js`, `src/ui/shell/floating-orb.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-84** | 三态主题引擎：`🎨 跟随酒馆`（自动采样酒馆面板底色、文字色、强调色并补偿对比度，`MutationObserver` 实时同步酒馆换肤，支持叠加自定义配色强调色）、`☀️ 日间浅色`、`🌙 夜间深色` | `L10940-L11257`, `L13177-L13183`, `L13519-L13524`, `L14282-L14301` | `src/ui/theme/theme-sync.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-85** | 15 款同色系排列内置主题配色与 16 款矢量 SVG 图标切换（含夜间模式悬浮球「⚪ 纯白图标 / 🎨 跟随主题同色」切换），顶栏标题动态显示当前版本 `苹果喵 1.1.4` | `L19-L20`, `L165-L465`, `L10850-L10938`, `L13157-L13175`, `L13201-L13210`, `L13601` | `src/ui/theme/palettes.js`, `src/ui/views/settings-view.js`, `src/ui/shell/modal-chrome.js` | ✅ 已完成 | ✅ 已通过 | 无（15 款配色与 16 款图标通过静态契约审计测试） |
| **F-86** | 屏幕圆形悬浮球（严格圆形几何命中防方形边角误触、Pointer Capture 自由拖拽记忆位置、播放时图标灵动摇摆动画、切歌悬浮歌名小气泡自动左右翻转防出屏、可在设置或快捷按钮随时开关显示） | `L11312-L11333`, `L11617-L11630`, `L13684-L13708`, `L15516-L15594` | `src/ui/shell/floating-orb.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-87** | 迷你悬浮播放条常驻模式（`preferMiniMode` 默认开启：展示图标拖拽柄、当前曲名、上一首、播放/暂停、下一首、循环模式以及**最右侧关闭按钮**；轻点非按钮区展开主模态窗，**点击最右侧关闭按钮或轻触屏幕外部任意空白处均可收起迷你条且不中断播放**） | `L11737-L11753`, `L13604`, `L13710-L13730`, `L14378-L14394`, `L15743-L15795` | `src/ui/shell/mini-bar.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-88** | 主模态窗顶栏折叠工具抽屉（快速切换主题、字号比例 `A- / 100% / A+` 70%～140% 缩放、`小窗 / 标准 / 大窗 / 全屏` 预设切换）与可折叠播放器面板 | `L11755-L11787`, `L13545-L13620`, `L14395-L14424` | `src/ui/shell/modal-chrome.js`, `src/ui/theme/design-tokens.css.js` | ✅ 已完成 | ✅ 已通过 | 无（改用 `--am-scale` 弹性比例变量替代 CSS `zoom`，并新增 Android 软键盘自动紧凑避让） |
| **F-89** | 主模态窗右下角无遮挡三角拖拽柄（`corner-grip` 自由无级调整窗口宽高并自动持久化为 `custom` 尺寸预设）及点击模态半透明背景遮罩收起窗口 | `L11506-L11507`, `L14140-L14162`, `L15596-L15643` | `src/ui/shell/modal-chrome.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-90** | 各标签页、角色/全局曲库、角色/全局缓存子页独立滚动条位置记忆（切换标签或开关弹窗绝不跳回顶部） | `L11683-L11702`, `L13899-L13909`, `L14129-L14138` | `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-91** | Shadow DOM 内置胶囊轻提示（`.candy-toast`，面板或迷你条打开时在顶层居中显示，面板关闭时自动回退酒馆 `window.toastr` 并转义 HTML） | `L526-L547`, `L11326-L11329`, `L15686-L15700` | `src/core/logger.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 无 |

## M. 宿主入口、QR 助手、在线更新与出厂恢复（4 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-92** | 酒馆原生「扩展」管理抽屉面板（启用/停用总开关 + 打开面板/播放暂停/下一首/切换循环/静音恢复/重置悬浮窗位置 6 键快捷网格）、可选「🪄 魔法棒菜单」快捷入口及受控 Chrome PWA 安装横幅拦截 | `L8-L18`, `L16098-L16104`, `L16770-L16916` | `src/integrations/ext-panel-wand.js`, `src/integrations/st-events-bridge.js` | ✅ 已完成 | ✅ 已通过 | 无（**已修复 Bug 4**：`destroy()` 停用插件时 100% 解绑 `beforeinstallprompt` 等全部监听器） |
| **F-93** | 可自定义 **QR 助手快捷按钮套件**：常驻主按钮「🍎 苹果喵音乐盒」+ 最多自选 **3 个**附加功能键（支持 `◀ / ▶` 自由排序与一键恢复默认三键）；采用纯内存 `getAllEnabledScriptButtons` 动态垫片与原生 `#qr--bar` 运行态 DOM 注入（自动清理历史持久化桥接脚本，卸载刷新 100% 零残留） | `L13219-L13225`, `L15443-L15486`, `L15968-L16442` | `src/integrations/qr-helper-bridge.js`, `src/ui/views/settings-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-94** | 插件在线更新检测与手动一键更新器：支持酒馆 Git 扩展 API 一键拉取更新并提示刷新生效，本地 ZIP 安装自动回退读取官方 GitHub 仓库 `manifest.json` 比对 SemVer 版本号并引导下载；带自动检测开关及顶栏/设置分区更新小红点提示 | `L8386-L8726`, `L13120-L13127`, `L13282-L13318`, `L13377-L13385` | `src/integrations/extension-updater.js`, `src/ui/views/settings-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |
| **F-95** | 「🔄 恢复出厂设置」+ 一键后悔药「退回刚刚的设置」（恢复前自动备份全套设置与分类快照，绝不删已导入歌曲）+ 内置可展开《使用说明书》与《免责协议与使用条款》 | `L8728-L8811`, `L13274-L13280`, `L13319-L13375` | `src/storage/settings-repository.js`, `src/ui/views/settings-view.js` | ✅ 已完成 | ✅ 已通过 | 无 |

## N. 全场景音频解锁与酒馆生命周期管理（1 项）

| 编号 | 旧版本功能名称与具体行为 | v7.6.0 实现位置 (`index.js`) | v8.0.0 对应模块 | 是否完成迁移 | 是否通过测试 | 是否存在尚未解决的问题（及重构核验说明） |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-96** | 顶层窗口 + 聊天楼层动态 `<iframe srcdoc>` 全手势捕获 Web Audio 解锁器、酒馆启动 750ms 大厅瞬态防双播窗口、`playLoadInFlight` 防定时器自取消保护，以及插件热重载/停用 `destroy()` 全资源零残留释放 | `L7420-L7545`, `L7890-L7964`, `L15802-L15899`, `L16444-L16736`, `L16918-L16984` | `src/audio/autoplay-unlock.js`, `src/integrations/st-events-bridge.js`, `index.js` | ✅ 已完成 | ✅ 已通过 | 无（`05-lifecycle-ui-dag.test.js` 严格审计 `window`、`document`、`eventSource`、`store`、`eventBus` 零残留） |

## O. v1.0.1 ～ v1.2.17 体验、内存保护与交互增强（25 项）

| 编号 | 功能名称与具体行为 | 演进引入版本 | 对应模块 | 是否完成实装 | 是否通过测试 | 架构与边界说明 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **F-97** | 个人外链无门槛自动四级降级（直连 -> 酒馆 `/proxy/` -> 非签名受控公共中继 -> 原生流式直连）与防盗链网站按域名（Host）全局智能记忆（LRU 封顶 64 站、排除 23 家离线缓存白名单防误伤、直连报错或清缓存自动纠错） | `v1.0.3` / `v1.0.9` | `src/audio/audio-fetcher.js`, `src/audio/playback-engine.js`, `src/core/constants.js` | ✅ 已完成 | ✅ 已通过 | 私有签名 URL 依旧硬拦截禁发公共中继；同音频床新导入歌曲首次点播亦 0ms 跳过中继探测（`T07-44`, `T07-50`, `T07-51`） |
| **F-98** | 曲库 URL 外链首次真实联网下载期间于歌名右侧实时显示 `⏳ 加载中 1%`～`100%` 进度小标签、加载完毕自动消隐、加载中反复点击歌名幂等防重下，且移动端本地缓存重解码或流式快切零标签静默秒切 | `v1.0.5` ～ `v1.0.7` | `src/audio/playback-engine.js`, `src/ui/views/library-view.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | URL 导入成功后自动清空曲名与链接草稿框（`T07-45`, `T07-47`, `T07-48`, `T07-49`） |
| **F-99** | 全局曲库作者模式「➕ 加入角色音乐」按钮及当前角色已有分类左对齐（`align-left`）下拉选择：保留全局原曲，通过 `sharedLocalRefId` / `sharedBlobId` / `serverPath` / 同 URL 共享底层音频，零额外内存与磁盘占用 | `v1.1.0` / `v1.1.2` | `src/domain/library-service.js`, `src/ui/views/library-view.js`, `src/ui/theme/design-tokens.css.js` | ✅ 已完成 | ✅ 已通过 | 左对齐向右展开防止手机窄屏左边缘遮挡；物理去重体积核算不双倍计费（`T07-52`） |
| **F-100** | 缓存页实心红「🗑️ 删除本地导入」高危筛选模式自动安全退出：切往其他任意主界面（曲库、设置、打包导出）或点击左上角「← 返回」/ 背景遮罩退出插件时，自动将存储筛选重置回全部 | `v1.1.0` | `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 防止普通用户误开高危红色按钮后不知如何关闭（`T07-52`） |
| **F-101** | 移动端降温防杀后台与零密钥误报保护：本地大音频上传采用 384KB 异步分块转码让出主线程、`extensionSettings` 写盘成功后仅存纯数值摘要消除 API 密钥管理器误报；切入后台瞬间清空 `webAudioBufferLru` 空闲浮点 PCM 内存并停掉看门狗与语音轮询实现后台 0 唤醒（防手机系统杀浏览器标签页导致「酒馆初始化中」重载），切回前台从原进度静默恢复且不弹系统通知栏播放器 | `v1.1.0` / `v1.1.2` | `src/storage/tavern-disk-store.js`, `src/storage/server-library-sync.js`, `src/audio/playback-engine.js`, `src/audio/tts-ducking.js`, `src/audio/autoplay-unlock.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-52` 与 `T07-53` 专项自动化验证 |
| **F-102** | 作者随卡白名单平台推荐表、玩家端零弹窗无报错丝滑解包与长音频防断流缓存：在「打包导出·作者专区」与「URL 打包报错预检弹窗注释说明」双入口内置作者推荐白名单平台速查表；安全门槛前置锁定在作者打包导出环节，玩家进卡默认零确认直接自动加载合规配乐（伪造非白名单载荷底层静默丢弃不弹报错）；内置 `cors.archive.org` / `cdn.freesound.org` 第一方跨域镜像、GitHub `/raw/` 兼容与流式分块滑动活跃超时（消除 15MB+ 长音频在 76% 处断流及缓存状态漏记） | `v1.1.3` | `src/security/platform-whitelist.js`, `src/audio/audio-fetcher.js`, `src/domain/card-bundle-service.js`, `src/ui/primitives/controls.js`, `src/ui/primitives/modal-manager.js`, `src/ui/views/pack-view.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-54` 专项全链路验证 |
| **F-103** | 随卡异常链接两档分级温和检测弹窗与玩家知情自选导入：默认关闭初次确认时，纯合规角色卡进卡 0 弹窗自动播歌；一旦检测到角色卡（含混合卡）内存在任何问题曲目，立即弹出温和提示框列出具体歌名、来源域名与原因——第一档非白名单公网音频直链允许玩家在「跳过风险曲目」与「已知晓风险，继续导入」间自由选择（放行后全链路正常播放），第二档高危内网/伪协议攻击及非音频网页死链严格硬拦截不提供放行按钮；设置中手动开启「初次提示」时则对每张新卡均执行首次确认 | `v1.1.4` | `src/security/url-policy-guard.js`, `src/domain/card-bundle-service.js`, `src/integrations/st-events-bridge.js`, `src/ui/primitives/controls.js`, `src/ui/primitives/modal-manager.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-54` 与 `T07-55` 全链路验证 |
| **F-104** | 极简首次随卡配乐确认卡片、全局「💡 显示功能详细说明」开关与全界面文案降噪：默认开启首次进新卡配乐提示以保障玩家知情权，提示框去除全部底层技术术语仅保留标题、曲数、「拒绝 / 载入」两颗按钮及底部「☐ 以后新卡不再提示（可在设置恢复）」一键免打扰选项（关闭后合规卡自动播放、遇到异常/混合卡仍按 `F-103` 分级提示）；在设置顶部新增「显示功能详细说明」总开关（默认关闭隐藏设置、曲库 URL 导入/分类管理、打包导出与弹窗中的冗余解释小字，开启即呈现开发者级详细说明）；缓存页角色与全局曲目右上角按钮统一精简为 `🧹` / `🛠️` 单符号按钮 | `v1.1.5` | `src/core/constants.js`, `src/storage/migration-manager.js`, `src/ui/primitives/controls.js`, `src/ui/primitives/modal-manager.js`, `src/ui/views/library-view.js`, `src/ui/views/settings-view.js`, `src/ui/views/cache-view.js`, `src/ui/views/pack-view.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-56` 全链路自动化验证 |
| **F-105** | 角色卡全生命周期防残留/防丢歌自愈架构、缓存页统一 `🛠️ + 🗑️` 单步删本地与界面极简整合：「💡 显示功能详细说明」总开关置底、移除曲库角色与全局互收藏/互加 UI；缓存页共享音源精简为紧凑短标签防溢出、移除筛选本地/音乐包时的批量删本地按钮、所有曲目右上角统一提供 `🛠️`（跳转编辑）与 `🗑️`（删除，本地/音乐包曲目保留一次风险提示框免二次弹窗）；新增删卡非丢弃串行队列 + 随卡解包印记原子清除 + `KNOWN_SEEN_CHAR_KEYS` 存活快照差量清残 + `create_date` 实例指纹识别 + SillyTavern 1.12+ 浅加载异步水合复核探针，根治删卡残留、新导卡空歌与「删歌再删卡重导带歌卡不显示音乐」三大问题 | `v1.1.6` | `src/core/constants.js`, `src/storage/settings-repository.js`, `src/domain/card-bundle-service.js`, `src/domain/library-service.js`, `src/integrations/st-context.js`, `src/integrations/st-events-bridge.js`, `src/ui/views/settings-view.js`, `src/ui/views/library-view.js`, `src/ui/views/cache-view.js`, `src/ui/primitives/modal-manager.js`, `src/ui/shell/shadow-host.js`, `index.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-57` 全链路自动化验证 |
| **F-106** | 角色音乐与全局音乐全维度去共享化隔离、缓存标签精简为「🌐 URL缓存」及清缓存免确认交互优化：移除缓存页所有“共享 / 共享 0 B”文案并按分组独立统计真实体积；全局曲库彻底隐藏历史「角色卡收藏」分类（存量曲目透明归入默认/日常）、移除全局排序中的「相同角色卡分类排序」及搜索框中的「仅搜角色名」；缓存界面将「URL浏览器缓存」统一精简为「🌐 URL缓存」；角色缓存与全局缓存中清除本地音乐（`🗑️`）保留单次确认弹窗，清除缓存音乐（单曲 `🗑️` 或分组「清空」）免除确认一键直清并保留曲库链接 | `v1.1.7` | `src/core/constants.js`, `src/storage/folder-repository.js`, `src/domain/plot-director.js`, `src/domain/library-service.js`, `src/ui/views/library-view.js`, `src/ui/views/cache-view.js`, `src/ui/views/settings-view.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-58` 全链路自动化验证 |
| **F-107** | 打包导出页作者专区与音乐包按钮文案对齐优化：移除「当前卡片写入状态」末尾的“几乎零额外体积”字样；将写入按钮精简为「📌 仅写入当前角色卡」（与「📦 打包并导出角色卡」对称）；去除音乐包导出与导入首行按钮（「导出当前角色音乐」「导入到当前角色音乐」）的前置 `📤` / `📥` 符号，使上下各三颗按钮完全纯净对齐 | `v1.1.8` | `src/ui/views/pack-view.js`, `src/domain/card-bundle-service.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-59` 全链路自动化验证 |
| **F-108** | 全局代码自检四项工程加固：冷启动首卡懒加载（`CHARACTER_FIRST_LOAD`）防误清保护与 `APP_READY` 全量角色表就绪对账；音乐包/角色卡导出与导入序列化层彻底剥离退役「角色卡收藏」分类及废弃收藏字段（旧备份导入自动平滑归入默认/日常）；`st-events-bridge` 防抖定时器升级为自清理 `Set`（常驻 0 堆积）、`chat-chip-decorator` 与 `theme-sync` 在 `document.hidden` 后台零唤醒休眠、桌面端 `Escape` 键分层关闭支持，以及全项目 48 模块死代码与未使用导入清零 | `v1.1.9` | `src/domain/library-service.js`, `src/domain/music-pack-service.js`, `src/domain/card-bundle-service.js`, `src/integrations/st-events-bridge.js`, `src/integrations/chat-chip-decorator.js`, `src/ui/theme/theme-sync.js`, `src/ui/primitives/modal-manager.js`, `src/ui/shell/shadow-host.js`, `src/audio/playback-engine.js`, `src/storage/idb-adapter.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-60` 全链路自动化验证 |
| **F-109** |（`v1.2.4` 新增随卡本地歌PNG翻倍提示并精修五步新手指引字色与文案） 首次使用四步亲切新手指引与设置底部重看入口：玩家首次点开音乐盒时以 4 页轻量卡片清晰介绍「在哪里听歌（角色音乐 vs 全局音乐）」「在哪里导入（本地导入 vs URL导入）」「作者在哪里打包（为何推荐 URL 链接零体积膨胀 vs 本地内嵌体积影响）」「缓存页面怎么看与怎么清（URL 缓存免确认保歌单 vs 本地单次确认删原曲）」及设置页自由探索指路；支持顶部步骤直跳、随时跳过/完成永久记忆（跨浏览器同步且恢复出厂设置不重复打扰），并在设置最底部提供「👋 新手指引 → 查看四步指南」重看按钮 | `v1.2.4` | `src/core/constants.js`, `src/storage/settings-repository.js`, `src/ui/theme/design-tokens.css.js`, `src/ui/primitives/modal-manager.js`, `src/ui/views/settings-view.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-110** | 删歌联动角色卡自动瘦身、作者专区单键按需显隐与移动端三大播放边界加固：在曲库或缓存删除角色歌曲时自动同步从角色卡 `data.extensions.__st_bgm_embedded_pack__` 剔除对应内嵌数据（删空自动卸载，导入大卡删歌即瘦身）；移除作者专区冗余的「仅写入当前角色卡」按钮，「清除已写入的随卡配乐」仅在卡内确有内嵌配乐时显示；拦截手机浏览器后台静默恢复标签页（`document.hidden`）抢播、封堵切歌并发双音轨叠播、联动酒馆原生扩展停用与 `pagehide` 0ms 彻底停音，并高亮新手指引第五步「📌 作者专区」 | `v1.2.5` | `src/audio/audio-deck.js`, `src/audio/playback-engine.js`, `src/integrations/st-context.js`, `src/integrations/st-events-bridge.js`, `src/storage/track-repository.js`, `src/domain/card-bundle-service.js`, `src/domain/library-service.js`, `src/ui/views/pack-view.js`, `src/ui/primitives/modal-manager.js`, `index.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-111** | 个人 URL 导入/播放失败具体原因诊断与设置页七文件夹精简重构：个人 URL 导入与作者编辑直链新增逐行原因诊断（识别歌单/视频/网盘网页、仓库浏览页、漏写协议头等，在 URL 抽屉内直接展示红色失败原因列表，批量导入部分失败时仅留失败行待改），且运行时外链 404/防盗链/非音频错误同步在通知与作者模式红色标签写明原因；设置页将 TTS 语音合并入「▶️ 播放、语音与缓存」，将新手指引、显示详细说明开关、使用说明书、免责协议四项统一收纳进「📖 指引、说明与免责协议」，更新分区更名为「🔍 检测插件更新」，并重排外观五项入口开关顺序 | `v1.2.6` | `src/core/store.js`, `src/security/url-policy-guard.js`, `src/domain/library-service.js`, `src/audio/audio-fetcher.js`, `src/audio/playback-engine.js`, `src/ui/views/library-view.js`, `src/ui/views/settings-view.js`, `src/ui/shell/shadow-host.js`, `src/ui/shell/modal-chrome.js`, `src/integrations/extension-updater.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-112** | QR 助手快捷按钮零持久化卸载零残留改造与设置底部文件夹更名：彻底废弃向 `TavernHelper` 全局脚本库写入持久化桥接脚本的机制，改为启动/同步/销毁时全自动静默清除历史 `v1`～`v6` 残留脚本（含文件夹内残留），运行期间仅通过纯内存 `getAllEnabledScriptButtons` 动态垫片与 `#qr--bar` 实时 DOM 挂载快捷按键，从根源杜绝卸载插件并刷新网页后输入框上方仍残留音乐盒按钮；设置最底部文件夹精简定名为「📖 新手指引与说明书」 | `v1.2.7` | `src/integrations/qr-helper-bridge.js`, `src/ui/views/settings-view.js`, `index.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-113** | 运行时退役死代码与冗余迁移定向瘦身：在不破坏任何历史存档字段读取与底层共享引用计数安全的前提下，连根移除早已从界面退役的「角色/全局互收藏与加入角色音乐」底层生成逻辑、「缓存批量删除本地导入范围核算」、退役「相同角色卡分类排序」及 23 汉字拼音排序表、废弃 `bundle-card` 事件分支、废弃黑胶圆盘 CSS 与 4 个中间空转迁移标记，净精简逾 560 行冗余运行时代码 | `v1.2.8` | `src/domain/library-service.js`, `src/ui/views/cache-view.js`, `src/core/utils.js`, `src/core/constants.js`, `src/core/store.js`, `src/storage/migration-manager.js`, `src/ui/shell/shadow-host.js`, `src/ui/theme/design-tokens.css.js` | ✅ 已完成 | ✅ 已通过 | 通过全量 `86/86` 自动化回归测试 |
| **F-114** | QR 助手防双重重复显示与空曲库全局页签防抢跳/错位导入修复：启动 0ms 预置 `getAllEnabledScriptButtons` 接管探测并联动 `#qr--bar` 同级折叠识别，一旦 QR 助手收纳按钮即自动隐藏输入框上方原生按钮条（杜绝面板内与输入框上方同时重复出现两份按钮）；修复空曲库角色卡下 `startupCharAutoplaySettled` 未置位导致 2.5s 看门狗与手机选文件返回焦点无限重刷 `viewScopeKey: null` 的问题，并在点击「📱 本地导入」瞬间锁定目标曲库作用域，确保全局音乐页签不乱跳、导入曲目 100% 落入全局曲库 | `v1.2.9` | `src/integrations/qr-helper-bridge.js`, `src/integrations/st-events-bridge.js`, `src/domain/library-service.js`, `src/ui/shell/shadow-host.js`, `index.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-115** | 随卡导出本地歌 PNG / JSON 格式差异化体积提示与曲库删在播歌曲 0ms 瞬停防回播修复：在角色卡导出检测到非 URL 本地音乐的确认弹窗中精准区分导出格式（导出 PNG 卡提示体积约翻 3.5 倍、JSON 卡约 1.3 倍，导出 JSON 卡明确说明约占原曲 1.3 倍虽不翻 3.5 倍但仍使卡文件变大数 MB，总体均推荐 URL 歌）；修复曲库删除正在播放的本地歌曲后音乐仍继续播放的 Bug（删盘前 0ms 前置释放主副音频卡座并清空在途流句柄、登记会话级已删曲目墓碑、清理回退栈 `chainOriginPrevTrack` / `playHistoryStack` 防失败回播死灰复燃，并为 `/api/files/delete` 增设 8s 超时保护与卡片同步异常隔离） | `v1.2.10` | `src/ui/primitives/modal-manager.js`, `src/audio/playback-engine.js`, `src/audio/audio-deck.js`, `src/domain/library-service.js`, `src/storage/tavern-disk-store.js`, `index.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-116** | 角色卡 JSON/PNG 导出双层内嵌兜底、精简格式提示与清除按钮、加载遮罩防抢唱及暂停防复活修复：修复大体积本地歌曲打包导出 `.json` / `.png` 角色卡时因酒馆 `/api/characters/merge-attributes` 请求体限制静默失败导致导出空歌 300KB 卡的 Bug（导出客户端直接校验并将完整 `packObj` 注入导出的 JSON 结构与 PNG `chara`/`ccv3` `tEXt` 块，100% 保证本地歌与 URL 歌不丢）；本地歌导出弹窗按格式精简为单句提示（PNG 约翻 3.5 倍 / JSON 约翻 1.3 倍，更推荐用 URL 歌），作者专区红色清除按钮直观显示检测到的卡内曲数与体积；拦截浏览器/酒馆 `#preloader` 加载遮罩未消失前的提前抢唱，修复启动期按暂停后被迟到角色事件误判为切卡复活重唱、首次触控按暂停时热升级重建 DOM 吞点击及重装插件后扩展面板绑定旧死实例的问题 | `v1.2.11` | `src/domain/card-bundle-service.js`, `src/ui/primitives/modal-manager.js`, `src/ui/views/pack-view.js`, `src/integrations/st-events-bridge.js`, `src/integrations/ext-panel-wand.js`, `src/integrations/qr-helper-bridge.js`, `src/audio/autoplay-unlock.js`, `src/audio/playback-engine.js`, `src/audio/audio-deck.js`, `index.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-117** | 导出确认按钮真实预计导出体积推算（PNG 约 3.55 倍+底卡 / JSON 约 1.33 倍+底卡）与作者专区双行精简清除卡片按钮：修复「检测到非 URL 本地音乐」弹窗右下角「✅ 继续导出」按钮仍显示原曲未翻倍体积的割裂感，结合当前角色卡真实文件底包体积（`/characters/<avatar>` `HEAD` 探测 + 内存无损回退测算）与目标格式的编码膨胀率精准显示「（预计导出约 XX MB）」；作者专区红色清除按钮重构为清晰直观的双行全宽布局，首行显示「🧹 当前卡约 XX MB（内嵌 N 首歌）· 点此清除」，次行轻提示「清除后不影响曲库里的歌」 | `v1.2.12` | `src/domain/card-bundle-service.js`, `src/domain/music-pack-service.js`, `src/ui/primitives/modal-manager.js`, `src/ui/views/pack-view.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-118** | 全卡库已写入配乐角色卡扫描汇总与跨卡一键瘦身板块 + 随卡网易云原生流式兜底与播放失败原因排查弹窗：在作者专区红色清除按钮下方新增可折叠「🗂️ 查看卡库中已写入音乐的角色卡」板块（自动兼容 SillyTavern 1.12+ 浅加载卡片 `/api/characters/get` 按需核验且零 Base64 常驻内存，按卡片大小降序展示卡名、约占体积、本地/URL 曲数，支持免进卡单张或全量一键清除卡片内嵌体积且 100% 保留曲库歌曲）；放行已通过 23 类白名单校验的随卡外链（如网易云音乐 `music.163.com`）在海外中继受阻时回退 Stage 4 原生 `<audio>` 直连播放，并在用户手动点击无法播放的歌曲时弹出「⚠️ 这首歌暂时无法播放」原因排查框（精准识别网易云 VIP/无版权 404 跳转、海外 VPN 地区拦截、HTTP 404、返回网页、超时与本地缺文件） | `v1.2.13` | `src/core/store.js`, `src/domain/card-bundle-service.js`, `src/ui/views/pack-view.js`, `src/audio/audio-fetcher.js`, `src/audio/playback-engine.js`, `src/ui/primitives/modal-manager.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-119** | 作者专区主按钮全链路同步更名为「📦 写入歌曲并打包导出角色卡」及全卡库清理板块说明精炼：将作者专区主按钮、导出格式选择弹窗、新手指引第 5 步缩略图及设置说明书统一更新为「写入歌曲并打包导出角色卡」，并将「已写入音乐的角色卡」汇总面板说明精简为直观直白的「写入歌曲会让角色卡体积变大，点「清除」可恢复卡片原本大小，不会删除曲库里的歌。」，同时修复窄屏下「收起 ▴」右侧裁切 | `v1.2.14` | `src/ui/views/pack-view.js`, `src/ui/primitives/modal-manager.js`, `src/ui/views/settings-view.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-120** | 悬浮球/迷你条拖拽与音乐盒全宿主冒泡事件隔离护盾（防误关酒馆底层抽屉）：在 `floating-orb.js` 与 `shadow-host.js` 宿主边界完整阻断 `touchstart`/`touchmove`/`touchend`/`mousedown`/`mouseup`/`pointer*`/`click` 等 13 类并发冒泡事件穿透至 `<html>`/`<body>`，彻底解决用户在编辑酒馆「用户设置 / 背景色彩工坊 / 扩展」等顶栏抽屉时仅拖动音乐盒悬浮球移开遮挡就触发酒馆 `$('html').on('touchstart mousedown')` 外部点击收起逻辑导致正在编辑的界面自动退出的问题 | `v1.2.15` | `src/ui/shell/floating-orb.js`, `src/ui/shell/shadow-host.js`, `src/ui/primitives/controls.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-121** | 三层两全 URL 兼容与安全分级体系（黑名单死守内网/泄密红线 + 作者随卡放行第三方公网外链 + 个人导入放开 `.php` 动态接口与分享话术自动提取）：永久硬拦截 SSRF 内网地址、危险协议与私有云签名外泄；扩充内置免提示白名单（新增 `litterbox.catbox.moe`、`0x0.st`、`kappa.lol`、`files.vc`、`*.github.io`、`*.pages.dev`、`*.vercel.app`、`*.netlify.app` 等）；作者打包导出角色卡时支持一键将任意合规第三方公网/自定义 CDN 外链一并写入导出（玩家首次开卡时弹温和知情载入确认）；个人导入解除对 `.php`/`.asp`/`.jsp` 动态音频流接口的静态后缀误杀，并支持从带中文的 App 分享整段话术中自动抠出《歌名》与音频链接 | `v1.2.16` | `src/security/url-normalizer.js`, `src/security/platform-whitelist.js`, `src/security/url-policy-guard.js`, `src/domain/library-service.js`, `src/domain/card-bundle-service.js`, `src/ui/primitives/modal-manager.js`, `src/ui/shell/shadow-host.js` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
| **F-122** | 全插件外链规则配套说明与文档同步更新：同步更新曲库/打包导出/打包弹窗共用的外链规则与白名单推荐表（说明 23 类免提示直通 + 合规第三方公网外链/自定义 CDN/`api.php` 可一键确认写入导出 + Litterbox 有效期与 Pages 静态站支持）、曲库 URL 导入抽屉分享话术提取提示与示例、设置页详细功能说明书/作者打包提示/免责声明第三条、跳转编辑提示及 `README.md` | `v1.2.17` | `src/security/platform-whitelist.js`, `src/ui/primitives/controls.js`, `src/ui/primitives/modal-manager.js`, `src/ui/views/library-view.js`, `src/ui/views/pack-view.js`, `src/ui/views/settings-view.js`, `src/ui/shell/shadow-host.js`, `README.md` | ✅ 已完成 | ✅ 已通过 | 通过 `T07-61` 全链路自动化验证 |
