/**
 * @module src/core/constants
 * @layer Foundation (Layer 1)
 * @responsibility 全局不可变常量、版本号、历史数据契约键名、内置8大分类、旧分类透明重映射、排序与循环元数据
 * @dependencies (none)
 * @publicExports VERSION, BUILTIN_EXT_GITHUB_REPO_URL, EXT_DISPLAY_NAME, EXT_TOPBAR_SHORT_NAME, ...
 */

export const VERSION = '1.2.16';
export const SCHEMA_VERSION = 800;
export const BUILTIN_EXT_GITHUB_REPO_URL = 'https://github.com/T0Tear/st-apple-miao-musicbox';

export const EXT_DISPLAY_NAME = '苹果喵音乐盒';
export const EXT_TOPBAR_SHORT_NAME = '苹果喵';
export const EXT_MODULE_NAME = 'apple_miao_musicbox';
export const LEGACY_EXT_MODULE_NAME = 'apple_candy_musicbox';
export const DEFAULT_EXT_FOLDER = 'st-apple-miao-musicbox';
export const ROOT_HOST_ID = 'st-bgm-studio-shadow-host';

// 跨浏览器酒馆服务端歌单同步目录文件名（存于酒馆 user/files/ 目录，双通道配合 extensionSettings 镜像）
export const SERVER_LIBRARY_CATALOG_FILE = 'stbgm_server_library_v1.json';
export const MAX_INLINE_EXTENSION_MIRROR_TRACKS = 800;

// 角色卡与酒馆交互契约键名（不可变更以保证 100% 向后兼容）
export const PROMPT_INJECT_ID = 'st_bgm_studio_director_v1';
export const EMBED_VAR_KEY = '__st_bgm_embedded_pack__';
export const PACK_FORMAT_SIGNATURE = 'ST_BGM_STUDIO_PACK';
export const GLOBAL_CHAR_FAV_FOLDER_ID = '__GLOBAL__::cf_char_favorites';

// IndexedDB 历史持久化契约（不可变更）
export const DB_NAME = 'ST_BGM_Studio_LocalDB_v1';
export const DB_VERSION = 1;
export const URL_AUDIO_CACHE_PREFIX = 'urlcache::';

export const SETTING_KEYS = Object.freeze({
  PLAYER_SETTINGS: 'player_settings',
  CUSTOM_FOLDERS: 'custom_folders_v3',
  SCOPED_BUILTIN_OVERRIDES: 'builtin_folder_overrides_scoped_v32',
  LEGACY_BUILTIN_OVERRIDES: 'builtin_folder_overrides_v3',
  DELETED_BUILTINS_SCOPED: 'deleted_builtin_folders_scoped_v1',
  CHAR_BOUND_FOLDERS: 'char_bound_folders_v1',
  LAST_PLAYED_TRACK_ID: 'last_played_track_id_v1',
  LAST_PRE_RESET_SNAPSHOT: 'last_pre_reset_snapshot_v1',
  MIGRATED_DEFAULT_ICON_APPLE: 'migrated_default_icon_apple_v590',
  FLOOR_HIST_CHAT_LRU: 'floor_hist_chat_lru_v1',
  DATA_SCHEMA_META: 'data_schema_meta_v1',
  DELETED_TRACK_TOMBSTONES: 'deleted_track_tombstones_v1',
  SERVER_LIBRARY_SYNC_META: 'server_library_sync_meta_v1',
  MIGRATED_DEFAULT_URL_CACHE_15D: 'migrated_default_url_cache_15d_v803',
  PENDING_PURGE_CHAR_KEYS: 'pending_purge_char_keys_v1',
  CORS_STREAM_ONLY_HOSTS: 'cors_stream_only_hosts_v1',
  MIGRATED_DEFAULT_CARD_URL_SILKY_V113: 'migrated_default_card_url_silky_v113',
  MIGRATED_DEFAULT_CARD_URL_CONFIRM_V115: 'migrated_default_card_url_confirm_v115',
  KNOWN_SEEN_CHAR_KEYS: 'known_seen_char_keys_v1',
  MIGRATED_ONBOARDING_V124: 'migrated_onboarding_v124'
});

// 安全与配额上限常量
export const MAX_IMPORT_TRACKS = 300;
export const MAX_IMPORT_AUDIO_BYTES = 40 * 1024 * 1024;          // 单曲外链缓存/随卡单曲最大 40 MB
export const MAX_LOCAL_DIRECT_UPLOAD_BYTES = 120 * 1024 * 1024;  // 本地音频直传与同源读取单文件最大 120 MB（防内存溢出）
export const SAME_ORIGIN_AUDIO_FETCH_TIMEOUT_MS = 25000;         // 同源音频读取超时上限 25 秒
export const MAX_IMPORT_PACK_AUDIO_BYTES = 100 * 1024 * 1024;    // 角色卡随卡包内嵌总计最大 100 MB
export const MAX_BACKUP_TRACKS = 5000;                           // 独立完整备份包最高 5000 首
export const MAX_BACKUP_PACK_AUDIO_BYTES = 1500 * 1024 * 1024;   // 独立完整备份包内嵌最高 1500 MB
export const MAX_BACKUP_FILE_BYTES = 1600 * 1024 * 1024;
export const MAX_WEBAUDIO_CACHE_ENTRIES = 10;
export const MAX_WEBAUDIO_CACHE_PCM_BYTES = 180 * 1024 * 1024;   // 桌面端 WebAudio 解码后长期 LRU 缓存 PCM 预算 180 MB
export const MOBILE_MAX_WEBAUDIO_CACHE_ENTRIES = 3;
export const MOBILE_MAX_WEBAUDIO_CACHE_PCM_BYTES = 64 * 1024 * 1024; // 移动端触屏设备 PCM 缓存收紧为 64 MB / 3 首防发热与 OOM
export const MOBILE_STREAM_FALLBACK_COMPRESSED_BYTES = 18 * 1024 * 1024; // 移动端单曲压缩体积超 18MB 时优先退回 <audio> 流式播放
export const MAX_TRACKED_FLOOR_HIST_CHATS = 40;
export const MAX_FLOOR_ENTRIES_PER_CHAT = 250;
export const MAX_CORS_STREAM_ONLY_HOSTS = 64;

// 15 套内置主题配色 ID 与 16 套图标 ID（供存储层零 UI 依赖安全校验）
export const VALID_PALETTE_IDS = Object.freeze([
  'purple', 'mistpurple', 'sweetpink', 'pink', 'crimson',
  'burgundy', 'vipgold', 'amber', 'sunset', 'tendergreen',
  'green', 'cyan', 'babyblue', 'royalblue', 'mono'
]);

export const VALID_ICON_IDS = Object.freeze([
  'apple', 'kitty', 'candy', 'peach',
  'bird', 'bunny', 'bear', 'paw',
  'fish', 'bone', 'ghost', 'strawberry',
  'starmoon', 'angelheart', 'fox', 'ribbon'
]);

// 8 大经典通用场景氛围分类
export const BUILTIN_FOLDERS = Object.freeze([
  Object.freeze({
    id: 'default',
    label: '默认 / 日常',
    color: '#60a5fa',
    scopeKey: '__ALL__',
    builtin: true,
    keywords: '日常, 平静, 清晨, 阳光, 微笑, 咖啡, 散步, 房间, 街道, 闲聊, 午后, 休息'
  }),
  Object.freeze({
    id: 'happy',
    label: '欢快 / 轻松',
    color: '#34d399',
    scopeKey: '__ALL__',
    builtin: true,
    keywords: '欢笑, 开心, 热闹, 庆典, 美味, 玩笑, 愉快, 雀跃, 派对, 干杯, 惊喜, 活力, 俏皮'
  }),
  Object.freeze({
    id: 'healing',
    label: '温柔 / 治愈',
    color: '#eab308',
    scopeKey: '__ALL__',
    builtin: true,
    keywords: '温柔, 治愈, 温暖, 抚摸, 安慰, 怀抱, 安心, 柔和, 微光, 陪伴, 轻声, 睡意, 暖阳, 释怀, 守护'
  }),
  Object.freeze({
    id: 'romance',
    label: '浪漫 / 暧昧',
    color: '#c98a9b',
    scopeKey: '__ALL__',
    builtin: true,
    keywords: '心跳, 脸红, 亲吻, 拥抱, 暧昧, 呼吸, 耳畔, 喜欢, 爱意, 凝视, 体温, 指尖, 告白, 缠绵'
  }),
  Object.freeze({
    id: 'serene',
    label: '静谧 / 夜色',
    color: '#38bdf8',
    scopeKey: '__ALL__',
    builtin: true,
    keywords: '静谧, 深夜, 月光, 星空, 晚风, 寂静, 独处, 窗边, 虫鸣, 烛光, 湖面, 沉思, 安宁, 夜色, 静夜'
  }),
  Object.freeze({
    id: 'sad',
    label: '悲伤 / 虐心',
    color: '#93c5fd',
    scopeKey: '__ALL__',
    builtin: true,
    keywords: '眼泪, 哭泣, 悲伤, 离别, 颤抖, 绝望, 孤独, 痛苦, 哽咽, 失去, 雨夜, 叹息, 遗憾, 破碎'
  }),
  Object.freeze({
    id: 'suspense',
    label: '悬疑 / 暗黑',
    color: '#a78bfa',
    scopeKey: '__ALL__',
    builtin: true,
    keywords: '阴影, 诡异, 脚步声, 冷汗, 恐惧, 秘密, 死寂, 迷雾, 危险, 阴森, 暗黑, 黑暗, 锁链, 囚禁, 占有, 病娇, 执念, 压抑'
  }),
  Object.freeze({
    id: 'battle',
    label: '战斗 / 危机',
    color: '#f87171',
    scopeKey: '__ALL__',
    builtin: true,
    keywords: '战斗, 拔剑, 攻击, 杀意, 鲜血, 爆炸, 冲锋, 怒吼, 危机, 躲避, 枪声, 怪物, 敌人, 致命'
  })
]);

// 早期 12 分类退役 ID 无感兼容重映射表
export const LEGACY_BUILTIN_REMAP = Object.freeze({
  dark: 'suspense',
  mystery: 'serene',
  epic: 'battle',
  antique: 'default',
  [GLOBAL_CHAR_FAV_FOLDER_ID]: 'default'
});

export const FOLDER_COLOR_SWATCHES = Object.freeze([
  '#a78bfa', '#f472b6', '#e11d48', '#f87171', '#fb923c',
  '#fbbf24', '#34d399', '#2dd4bf', '#38bdf8', '#818cf8', '#94a3b8'
]);

export const LOOP_META = Object.freeze({
  list: Object.freeze({
    short: '🔁 列表循环',
    mini: '🔁',
    label: '列表循环（全部曲目连播）',
    tip: '列表循环（点击切换：列表循环 / 单曲循环 / 随机播放 / 分类循环）'
  }),
  single: Object.freeze({
    short: '🔂 单曲循环',
    mini: '🔂',
    label: '单曲循环（当前曲目无限循环）',
    tip: '单曲循环（当前曲目无限连播，锁定不随剧情切歌）'
  }),
  shuffle: Object.freeze({
    short: '🔀 随机播放',
    mini: '🔀',
    label: '随机播放（曲库随机连播）',
    tip: '随机播放（曲库随机无限连播）'
  }),
  folder: Object.freeze({
    short: '📂 分类循环',
    mini: '📂',
    label: '分类循环（仅当前分类文件夹内循环）',
    tip: '分类循环（仅在当前歌曲所属分类文件夹内循环）'
  })
});

export const LOOP_MODE_ORDER = Object.freeze(['list', 'single', 'shuffle', 'folder']);

export const CHAR_SORT_MODES = Object.freeze([
  Object.freeze({ id: 'default', label: '📌 默认排序', shortLabel: '默认排序' }),
  Object.freeze({ id: 'recent_play', label: '🎧 最近播放', shortLabel: '最近播放' }),
  Object.freeze({ id: 'time_desc', label: '🕒 按添加时间（最新优先）', shortLabel: '最新添加' }),
  Object.freeze({ id: 'time_asc', label: '🕰️ 按添加时间（最早优先）', shortLabel: '最早添加' }),
  Object.freeze({ id: 'category', label: '📁 按分类排序', shortLabel: '按分类排序' }),
  Object.freeze({ id: 'play_desc', label: '🔥 收听次数（从多到少）', shortLabel: '收听多→少' }),
  Object.freeze({ id: 'play_asc', label: '🌱 收听次数（从少到多）', shortLabel: '收听少→多' })
]);

export const GLOBAL_SORT_MODES = Object.freeze([
  Object.freeze({ id: 'default', label: '📌 默认排序', shortLabel: '默认排序' }),
  Object.freeze({ id: 'recent_play', label: '🎧 最近播放', shortLabel: '最近播放' }),
  Object.freeze({ id: 'time_desc', label: '🕒 按添加时间（最新优先）', shortLabel: '最新添加' }),
  Object.freeze({ id: 'time_asc', label: '🕰️ 按添加时间（最早优先）', shortLabel: '最早添加' }),
  Object.freeze({ id: 'category', label: '📁 按分类排序', shortLabel: '按分类排序' }),
  Object.freeze({ id: 'play_desc', label: '🔥 收听次数（从多到少）', shortLabel: '收听多→少' }),
  Object.freeze({ id: 'play_asc', label: '🌱 收听次数（从少到多）', shortLabel: '收听少→多' })
]);

// QR助手快捷功能套件定义（主按钮 + 最多 3 个自定义功能键）
export const MAX_QR_CUSTOM_ACTIONS = 3;
export const DEFAULT_QR_CUSTOM_ACTIONS = Object.freeze(['play', 'next', 'float']);
export const QR_MAIN_OPEN_BUTTON = Object.freeze({
  act: 'open',
  name: '🍎 苹果喵音乐盒',
  evtId: 'st_apple_miao_qr_evt_open',
  domId: 'st_apple_miao_qr_btn'
});
export const QR_CUSTOM_ACTION_CATALOG = Object.freeze([
  Object.freeze({ act: 'play', name: '播放/暂停', evtId: 'st_apple_miao_qr_evt_play', domId: 'st_apple_miao_qr_btn_play' }),
  Object.freeze({ act: 'next', name: '下一首', evtId: 'st_apple_miao_qr_evt_next', domId: 'st_apple_miao_qr_btn_next' }),
  Object.freeze({ act: 'float', name: '悬浮球', evtId: 'st_apple_miao_qr_evt_float', domId: 'st_apple_miao_qr_btn_float' }),
  Object.freeze({ act: 'mute', name: '静音', evtId: 'st_apple_miao_qr_evt_mute', domId: 'st_apple_miao_qr_btn_mute' }),
  Object.freeze({ act: 'prev', name: '上一首', evtId: 'st_apple_miao_qr_evt_prev', domId: 'st_apple_miao_qr_btn_prev' }),
  Object.freeze({ act: 'loop', name: '切换循环模式', evtId: 'st_apple_miao_qr_evt_loop', domId: 'st_apple_miao_qr_btn_loop' }),
  Object.freeze({ act: 'reset_pos', name: '重置悬浮窗位置', evtId: 'st_apple_miao_qr_evt_reset_pos', domId: 'st_apple_miao_qr_btn_reset_pos' })
]);
export const ALL_QR_POSSIBLE_BUTTONS = Object.freeze([QR_MAIN_OPEN_BUTTON, ...QR_CUSTOM_ACTION_CATALOG]);

export function buildFactoryDefaultSettings() {
  return {
    theme: 'auto',                  // 'auto' (跟随酒馆美化) | 'light' | 'dark'
    colorPalette: 'purple',         // 15 款内置同色系配色
    overrideAutoAccent: false,
    iconId: 'apple',                // 16 款内置图标，默认苹果
    orbIconColor: 'accent',         // 'accent' (跟随主题同色) | 'white' (纯白图标)
    uiAnimationMode: 'auto',        // 'auto' (手机端自动静态防闪屏省电,电脑端动效) | 'on' | 'off'
    volume: 0.65,
    muted: false,
    autoPlayOnStartup: true,
    autoPlayOnCharSwitch: true,
    requireFirstCardUrlConfirm: true,
    showDetailedHints: false,
    onboardingDone: false,
    fallbackToGlobal: true,
    includeGlobalFoldersInChar: false,
    enableKeywordSwitch: true,
    keywordThreshold: 2,
    pauseOnBackground: false,
    enableSceneMvuSync: true,
    enableAiTagInject: false,
    tagDisplayMode: 'hide',         // 'card' | 'hide' | 'raw'（默认与出厂设置均为无痕隐藏）
    enableTtsDucking: true,
    duckingPct: 25,
    enableFloorRollback: true,
    crossfadeSec: 0.7,
    loopMode: 'list',               // 'list' | 'folder' | 'single' | 'shuffle'
    showSwitchToast: true,
    showFloatingOrb: true,
    showLibraryScopeCount: true,    // 是否显示曲库角色音乐/全局音乐后的歌曲数字角标
    showQrQuickBtn: true,
    showWandQuickBtn: false,
    quickBtnLocation: 'qr',
    qrCustomActions: ['play', 'next', 'float'],
    orbPos: { right: 16, bottom: 130 },
    miniPos: { right: 12, bottom: 86 },
    uiScalePct: 100,
    isFullscreen: false,
    preferMiniMode: true,
    sizePreset: 'normal',           // 'compact' | 'normal' | 'large' | 'custom'
    customWidthPx: 0,
    customHeightPx: 0,
    toolbarCollapsed: true,
    playerCollapsed: false,
    playFailBehavior: 'skip_next',  // 'skip_next' | 'prev'
    defaultCardExportFormat: 'ask', // 'ask' | 'png' | 'json'
    charSortMode: 'default',
    globalSortMode: 'default',
    enableAutoPurgeUrlCache: true,
    autoPurgeUrlCacheDays: 15,
    enableUrlCacheCap: true,
    maxUrlBrowserCacheMb: 200,
    autoCheckExtUpdate: true
  };
}
