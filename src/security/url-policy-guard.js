/**
 * @module src/security/url-policy-guard
 * @layer Security (Layer 2A)
 * @responsibility 三大场景（个人自用导入 / 作者角色卡打包 / 玩家角色卡解包）差异化 URL 安全策略引擎与私有签名防外泄探测
 * @dependencies ../core/constants.js, ./url-normalizer.js, ./platform-whitelist.js, ./audio-content-validator.js
 * @publicExports FORBIDDEN_HTTP_PORTS, FORBIDDEN_INTERNAL_HOST_SUFFIXES, SENSITIVE_URL_QUERY_KEYS,
 *   hasSensitiveUrlCredentialsOrSignature, inspectPublicHttpUrlSecurity, detectWebpageOrNonAudioUrlReason,
 *   isPublicHttpUrl, isSafeSameOriginAudioPath, isValidAudioUrl, inspectPersonalImportAudioUrl,
 *   buildTrustedPlatformHttpsUpgradeCandidate, classifyCardShareAudioUrl, isTrustedPublicCardAudioUrl,
 *   inspectEmbeddedCardPack, validateEmbeddedPack
 */

import {
  MAX_IMPORT_TRACKS,
  MAX_IMPORT_AUDIO_BYTES,
  MAX_IMPORT_PACK_AUDIO_BYTES,
  MAX_BACKUP_TRACKS,
  MAX_BACKUP_PACK_AUDIO_BYTES
} from '../core/constants.js?v=1.2.19';
import { normalizeAudioUrl, extractHostForDisplay } from './url-normalizer.js?v=1.2.19';
import { matchTrustedCardAudioPlatform } from './platform-whitelist.js?v=1.2.19';
import { looksLikeValidBase64AudioPayload } from './audio-content-validator.js?v=1.2.19';

// 70+ 高危非 HTTP 与内网服务端口（即使在个人自用模式也严禁连接）
export const FORBIDDEN_HTTP_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  138, 139, 143, 161, 179, 389, 427, 445, 465, 512, 513, 514, 515, 526, 530, 531,
  532, 540, 548, 554, 556, 563, 587, 601, 636, 873, 989, 990, 993, 995, 1080,
  1433, 1521, 1719, 1720, 1723, 2049, 2375, 2376, 3306, 3389, 3659, 4045, 5060,
  5061, 5432, 5900, 5984, 6000, 6379, 6566, 6665, 6666, 6667, 6668, 6669, 6697,
  9200, 9300, 10080, 11211, 27017, 27018, 50070
]);

export const FORBIDDEN_INTERNAL_HOST_SUFFIXES = Object.freeze([
  '.localhost', '.local', '.internal', '.intranet', '.corp', '.home.arpa',
  '.lan', '.localdomain', '.home', '.invalid', '.test',
  // 已知通配符 DNS 重绑定服务后缀（会将任意子域名解析到 127.0.0.1 或内网 IP）
  '.nip.io', '.sslip.io', '.xip.io', '.traefik.me', '.localho.st',
  '.localtest.me', '.lvh.me', '.vcap.me', '.lacolhost.com', '.127-0-0-1.org.uk'
]);

// 私有云存储预签名与鉴权凭证参数集合（大小写不敏感匹配；命中后严禁发往第三方公共 CORS 代理！）
export const SENSITIVE_URL_QUERY_KEYS = new Set([
  // AWS S3 / Cloudflare R2 / MinIO / 通用 S3 预签名
  'x-amz-signature', 'x-amz-credential', 'x-amz-security-token', 'awsaccesskeyid',
  // Google Cloud Storage / Firebase
  'x-goog-signature', 'x-goog-credential', 'googleaccessid',
  // 阿里云 OSS / 腾讯云 COS / 百度云 BOS / 华为云 OBS / 七牛云 / 火山引擎 TOS
  'ossaccesskeyid', 'signature', 'q-signature', 'q-ak', 'q-sign-algorithm',
  'bce-authorization', 'x-tos-signature', 'x-tos-credential', 'x-obs-signature', 'e',
  // Azure Blob SAS（要求 sig 或完整 SAS 签名字段）
  'sig',
  // 通用 Token / API Key / Session / 自定义鉴权凭证
  'token', 'access_token', 'id_token', 'refresh_token', 'auth', 'authorization',
  'bearer', 'apikey', 'api_key', 'key', 'secret', 'client_secret', 'private_key',
  'jwt', 'session', 'sessionid', 'sid', 'ticket', 'passkey', 'password', 'passwd',
  'pwd', 'sign', 'hmac', 'ak', 'sk'
]);

/**
 * 检测 URL 是否包含用户私有签名或临时鉴权凭证。
 * 注意：七牛云私有下载链接通常同时携带 `e=<unix_ts>&token=<ak:sign>`，`token` 已在集合内；
 * 单独的短参数 `e` 不应误伤普通公共查询，因此对 `e` 仅在同时伴随 `token`/`sign` 时判定，其余敏感键直接判定。
 */
export function hasSensitiveUrlCredentialsOrSignature(rawOrParsedUrl) {
  if (!rawOrParsedUrl) return false;
  let parsed = null;
  try {
    parsed = rawOrParsedUrl instanceof URL ? rawOrParsedUrl : new URL(String(rawOrParsedUrl).trim());
  } catch (_) {
    const rawStr = String(rawOrParsedUrl || '');
    return /[?&](?:x-amz-signature|x-goog-signature|ossaccesskeyid|q-signature|token|access_token|auth|signature|sig|apikey|api_key|jwt)=/i.test(rawStr);
  }

  if (parsed.username || parsed.password) return true;
  if (!parsed.search || parsed.search.length <= 1) return false;

  for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
    const k = String(rawKey || '').trim().toLowerCase();
    if (!k) continue;
    if (k === 'e') continue; // 避免单字母参数误伤，真实七牛私有链接必带 token
    if (SENSITIVE_URL_QUERY_KEYS.has(k) && String(rawVal || '').trim().length > 0) {
      return true;
    }
    if (/^(?:x-amz-|x-goog-|x-tos-|x-obs-|x-cos-).*(?:signature|credential|token|security)/i.test(k)) {
      return true;
    }
    if (/(?:token|secret|signature|credential|password|passwd|apikey|api_key|auth_key|access_key)/i.test(k) && String(rawVal || '').trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function detectWebpageOrNonAudioUrlReason(parsed, cleanHost) {
  const host = cleanHost || String((parsed && parsed.hostname) || '').toLowerCase().replace(/\.+$/, '');
  const pathname = String((parsed && parsed.pathname) || '');
  const hash = String((parsed && parsed.hash) || '');

  // 1. 显式静态网页、前端脚本、文档、图片、压缩包、可执行程序扩展名
  // （注：不再一刀切拦截 .php / .asp / .aspx / .jsp / .cgi 等服务端动态音频流接口，如 api.php?id=123，交由音频流魔数与解码器实测）
  if (/\.(?:html?|xhtml|shtml|pl|py|rb|js|mjs|cjs|ts|jsx|tsx|css|scss|json|jsonl|xml|yaml|yml|toml|ini|conf|txt|md|markdown|csv|tsv|pdf|doc|docx|xls|xlsx|ppt|pptx|png|jpe?g|gif|webp|svg|ico|bmp|avif|zip|rar|7z|tar|gz|bz2|xz|exe|msi|dll|bat|cmd|sh|ps1|apk|ipa|dmg|iso|wasm)$/i.test(pathname)) {
    return '该链接指向网页或非音频文件，请使用音频文件直链（如 .mp3 / .ogg / .wav / .flac / .m4a）';
  }

  // 1b. 网易云 163cn.tv 跳转短链（跨域无法直接解析跳转目标，引导打开后复制真实单曲链）
  if (host === '163cn.tv' || host.endsWith('.163cn.tv')) {
    return '163cn.tv 是网易云跳转短链（非音频直链），请先在浏览器打开它，再复制跳转后地址栏里的 music.163.com 单曲链接';
  }

  // 2a. 国内常见网盘分享网页（需登录或提取码，并非音频文件流）
  if (
    host === 'pan.baidu.com' || host === 'www.aliyundrive.com' || host === 'www.alipan.com' || host === 'pan.quark.cn' ||
    ((host === 'share.weiyun.com' ||
      host === '123pan.com' || host === 'www.123pan.com' || host === '123865.com' || host === 'www.123865.com' ||
      /(?:^|\.)lanzou[a-z0-9]*\.com$/i.test(host)) &&
      !/\.(?:mp3|ogg|oga|opus|wav|flac|m4a|aac|mp4|webm)$/i.test(pathname))
  ) {
    return '该链接是网盘分享网页（需登录或提取码），并非可直接播放的音频直链；请先下载音频后用「本地导入」或提取直链';
  }

  // 2b. 常见视频/音乐平台普通播放网页（并非可直接解码的音频文件流）
  if (
    host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtu.be' ||
    host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv' ||
    host === 'y.qq.com' || host === 'i.y.qq.com' ||
    host === 'kugou.com' || host === 'www.kugou.com' || host === 'm.kugou.com' ||
    host === 'kuwo.cn' || host === 'www.kuwo.cn' ||
    host === 'open.spotify.com' ||
    host === 'soundcloud.com' || host === 'm.soundcloud.com' ||
    ((host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com') ||
      host === 'xiaohongshu.com' || host.endsWith('.xiaohongshu.com') || host === 'xhslink.com' ||
      host === 'weibo.com' || host.endsWith('.weibo.com')) &&
      !/\.(?:mp3|ogg|oga|opus|wav|flac|m4a|aac|mp4|webm)$/i.test(pathname))
  ) {
    return '该链接是普通视频/音乐网页，并非可直接播放的音频直链；请改用音频直链或下载后使用「本地导入」';
  }

  // 3. 代码仓库/档案馆/音乐平台的 HTML 浏览页（非直链路径）
  if (host === 'music.163.com') {
    if (!/^\/song\/media\/outer\/url$/i.test(pathname)) {
      return '网易云仅支持单曲直链（歌单/专辑/歌手网页并非单曲音频直链）';
    }
    if (/playlist|album|artist/i.test(hash)) {
      return '网易云歌单或专辑网页不能作为单曲音频直链';
    }
  }
  if (host === 'github.com' && !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:releases\/download|raw)\/.+/i.test(pathname)) {
    return 'GitHub 仓库主页或目录网页不是音频直链，请复制具体音频文件的链接';
  }
  if (host === 'gitlab.com' && /^\/[A-Za-z0-9_./-]+\/-\/(?:tree|blob|issues|merge_requests)(?:\/|$)/i.test(pathname)) {
    return 'GitLab 仓库网页不是音频直链，请使用 /-/raw/ 音频文件直链';
  }
  if (host === 'huggingface.co' && !/^\/(?:datasets\/|spaces\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:resolve|raw)\/.+/i.test(pathname)) {
    return 'Hugging Face 仓库网页不是音频直链，请使用 resolve/raw 音频文件直链';
  }
  if (host === 'archive.org' && /^\/details\//i.test(pathname)) {
    return 'Archive.org /details/ 是网页浏览页，请使用 /download/ 音频文件直链';
  }
  if (host === 'gitee.com' && !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:raw|releases\/download)\/.+/i.test(pathname)) {
    return 'Gitee 仓库网页不是音频直链，请使用 /raw/ 或 /releases/download/ 音频文件直链';
  }
  if (host === 'bitbucket.org' && !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:raw|downloads)\/.+/i.test(pathname)) {
    return 'Bitbucket 仓库网页不是音频直链，请使用 /raw/ 或 /downloads/ 音频文件直链';
  }
  if ((host === 'codeberg.org' || host === 'gitea.com') && !/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:raw|media|releases\/download)\/.+/i.test(pathname)) {
    return '代码仓库浏览网页不是音频直链，请使用 /raw/ 或 /releases/download/ 音频文件直链';
  }

  return '';
}

/**
 * 基础公网 HTTP(S) URL 安全审计器。
 * 安全边界说明：前端负责拦截一切非法协议、账密、内网/回环/保留 IP 字面量、非常规进制 IP、高危端口与已知重绑定后缀；
 * 对于任意自定义域名解析后的真实目标 IP 防护，在走酒馆后端 `/proxy/` 时由 SillyTavern Node 服务端负责。
 */
export function inspectPublicHttpUrlSecurity(raw, opts = {}) {
  const requireHttps443 = Boolean(opts.requireHttps443);
  const rejectWebpages = Boolean(opts.rejectWebpages);

  if (typeof raw !== 'string') return { ok: false, reason: '无效的 URL 字符串' };
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001F\u007F\s]/.test(trimmed)) {
    return { ok: false, reason: 'URL 包含非法控制字符或空白符' };
  }

  // 在 new URL 解析前拦截 authority 段中的 `@` 与 `\`，防止 user:pass@host 或 trusted.com@127.0.0.1 混淆
  const schemeSep = trimmed.indexOf('://');
  if (schemeSep < 0) return { ok: false, reason: '仅支持 http:// 或 https:// 协议' };
  const afterScheme = trimmed.slice(schemeSep + 3);
  const firstPathSep = afterScheme.search(/[/?#]/);
  const authorityPart = firstPathSep >= 0 ? afterScheme.slice(0, firstPathSep) : afterScheme;
  if (authorityPart.includes('@') || authorityPart.includes('\\')) {
    return { ok: false, reason: '禁止使用包含用户名密码或特殊反斜杠的 URL' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return { ok: false, reason: 'URL 格式不合法' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: '仅允许 HTTP / HTTPS 协议，已拦截危险协议' };
  }
  if (requireHttps443 && parsed.protocol !== 'https:') {
    return { ok: false, reason: '随卡分享外链必须使用安全的 HTTPS 协议（不支持明文 HTTP）' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: '禁止包含用户名或密码的 URL' };
  }

  const rawHost = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!rawHost) return { ok: false, reason: '缺少有效域名' };
  if (rawHost.includes(':')) {
    return { ok: false, reason: '不支持 IPv6 字面量地址' };
  }
  if (!/^[a-z0-9.-]+$/.test(rawHost) || rawHost.includes('..')) {
    return { ok: false, reason: '域名包含非法字符' };
  }
  if (rawHost === 'localhost' || !rawHost.includes('.')) {
    return { ok: false, reason: '禁止访问 localhost 或单标签内网主机名' };
  }
  // 拦截云厂商内网 VPC 端点特征（含火山引擎 -iv / 阿里云 -internal / 腾讯云 -vpc 等）
  if (/(?:-internal|-iv|-vpc|\.vpc|\.intranet)\./i.test(rawHost)) {
    return { ok: false, reason: '禁止访问云服务内网 VPC 专有网络端点' };
  }
  for (let si = 0; si < FORBIDDEN_INTERNAL_HOST_SUFFIXES.length; si++) {
    if (rawHost.endsWith(FORBIDDEN_INTERNAL_HOST_SUFFIXES[si])) {
      return { ok: false, reason: '禁止访问局域网保留域名或动态 DNS 重绑定域名' };
    }
  }

  // IPv4 与非常规进制/缩写数字 IP 校验
  const hostLabels = rawHost.split('.');
  const looksNumericIp = hostLabels.every((lb) => /^(?:0x[0-9a-f]+|\d+)$/i.test(lb));
  const ipv4Match = rawHost.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (looksNumericIp && !ipv4Match) {
    return { ok: false, reason: '禁止使用特殊进制或缩写形式的非常规 IP 地址' };
  }
  if (ipv4Match) {
    // 拦截八进制前导零写法（如 0177.0.0.1）
    if (hostLabels.some((lb) => lb.length > 1 && lb.startsWith('0'))) {
      return { ok: false, reason: '禁止使用八进制前导零形式的 IPv4 地址' };
    }
    const a = ipv4Match.slice(1).map(Number);
    if (a.some((v) => v < 0 || v > 255)) {
      return { ok: false, reason: '无效的 IPv4 地址' };
    }
    const [x, y, z] = a;
    if (
      x === 0 ||
      x === 10 ||
      x === 127 ||
      x >= 224 ||
      (x === 169 && y === 254) ||
      (x === 172 && y >= 16 && y <= 31) ||
      (x === 192 && (y === 168 || (y === 0 && (z === 0 || z === 2)) || (y === 88 && z === 99))) ||
      (x === 198 && (y === 18 || y === 19 || (y === 51 && z === 100))) ||
      (x === 203 && y === 0 && z === 113) ||
      (x === 100 && y >= 64 && y <= 127)
    ) {
      return { ok: false, reason: '禁止访问本地回环、私有内网或保留段 IP 地址' };
    }
  }

  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, reason: '端口不合法' };
    }
    if (requireHttps443 && portNum !== 443) {
      return { ok: false, reason: '随卡分享外链仅允许标准 HTTPS 443 端口（禁止异常自定义端口）' };
    }
    if (portNum < 80 || FORBIDDEN_HTTP_PORTS.has(portNum)) {
      return { ok: false, reason: `已拦截高危或非 Web 服务端口（:${portNum}）` };
    }
  }

  if (rejectWebpages) {
    const wpReason = detectWebpageOrNonAudioUrlReason(parsed, rawHost);
    if (wpReason) {
      return { ok: false, reason: wpReason };
    }
  }

  return {
    ok: true,
    parsed,
    host: rawHost,
    pathname: String(parsed.pathname || ''),
    search: String(parsed.search || ''),
    hasPrivateSignature: hasSensitiveUrlCredentialsOrSignature(parsed),
    reason: ''
  };
}

export function isPublicHttpUrl(raw) {
  return inspectPublicHttpUrlSecurity(raw, { requireHttps443: false, rejectWebpages: false }).ok;
}

export function isSafeSameOriginAudioPath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const p = rawPath.trim();
  if (!/^\/(?:user\/files|assets|scripts\/extensions)\//i.test(p)) return false;
  if (/^\/\//.test(p) || /[\r\n\\]/.test(p)) return false;
  let decoded = p;
  try {
    decoded = decodeURIComponent(p);
  } catch (_) {
    return false;
  }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(decoded) || /[\r\n\\]/.test(decoded)) return false;
  return true;
}

// 场景一：用户个人自用 URL 导入校验（宽兼容公网 HTTP/HTTPS 音频直链 + 可选酒馆安全同源路径，零陌生域名弹窗，返回明确中文失败原因）
export function inspectPersonalImportAudioUrl(rawInput, allowSafeLocalPath = true) {
  const rawStr = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!rawStr) {
    return { ok: false, normalizedUrl: '', host: '空地址', reason: '未填写链接地址' };
  }
  const norm = normalizeAudioUrl(rawStr);
  if (rawStr.startsWith('/') || norm.startsWith('/')) {
    if (allowSafeLocalPath && isSafeSameOriginAudioPath(norm)) {
      return { ok: true, normalizedUrl: norm, host: '酒馆本地路径', reason: '' };
    }
    return {
      ok: false,
      normalizedUrl: norm || rawStr,
      host: '本地路径',
      reason: '非法的酒馆本地路径（仅允许 /user/files/、/assets/ 或扩展静态音频路径）'
    };
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(norm)) {
    if (/^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(norm)) {
      return {
        ok: false,
        normalizedUrl: norm,
        host: extractHostForDisplay(`https://${norm}`) || '缺少协议',
        reason: '链接缺少 https:// 或 http:// 开头，请粘贴完整的音频直链网址'
      };
    }
    return {
      ok: false,
      normalizedUrl: norm,
      host: '格式无效',
      reason: '不是有效的网址（需以 https:// 或 http:// 开头）'
    };
  }
  const sec = inspectPublicHttpUrlSecurity(norm, { requireHttps443: false, rejectWebpages: true });
  if (sec.ok) {
    return {
      ok: true,
      normalizedUrl: norm,
      host: sec.host || extractHostForDisplay(norm),
      reason: ''
    };
  }
  return {
    ok: false,
    normalizedUrl: norm,
    host: extractHostForDisplay(norm || rawStr) || '异常地址',
    reason: sec.reason || '不是有效的公网音频直链'
  };
}

export function isValidAudioUrl(u, allowSafeLocalPath = false) {
  if (typeof u !== 'string' || !u.trim()) return false;
  const value = u.trim();
  if (value.startsWith('/')) {
    return Boolean(allowSafeLocalPath) && isSafeSameOriginAudioPath(value);
  }
  return inspectPublicHttpUrlSecurity(value, { requireHttps443: false, rejectWebpages: true }).ok;
}

// 为白名单公共平台上的明文 HTTP 链接生成 100% 无损的 HTTPS 升级候选地址（供作者打包预检实测）
export function buildTrustedPlatformHttpsUpgradeCandidate(rawUrl) {
  const norm = normalizeAudioUrl(rawUrl);
  if (!norm) return null;
  const baseSec = inspectPublicHttpUrlSecurity(norm, { requireHttps443: false, rejectWebpages: true });
  if (!baseSec.ok || !baseSec.parsed || baseSec.parsed.protocol !== 'http:') return null;
  if (baseSec.parsed.port && baseSec.parsed.port !== '80') return null;
  const matchedPlat = matchTrustedCardAudioPlatform(baseSec.host, baseSec.pathname, baseSec.search);
  if (!matchedPlat) return null;
  const upgraded = `https://${baseSec.host}${baseSec.pathname}${baseSec.search}${baseSec.parsed.hash || ''}`;
  const httpsSec = inspectPublicHttpUrlSecurity(upgraded, { requireHttps443: true, rejectWebpages: true });
  if (!httpsSec.ok) return null;
  return {
    originalNormUrl: norm,
    httpsUrl: upgraded,
    host: baseSec.host,
    platformId: matchedPlat.id,
    platformName: matchedPlat.label
  };
}

/**
 * 场景二 & 场景三核心分类器：角色卡随卡分享外链纯白名单分级（全程零陌生域名逐首授权弹窗）
 * - 'trusted_platform': 已验证公共音频托管平台（标准 HTTPS 443，且不含用户私有云存储预签名凭证）
 * - 'upgradable_trusted_http': 已验证公共平台但填写了 http://，作者打包预检可自动实测并无损升级为 https://
 * - 'forbidden': 非白名单陌生域名、带私有鉴权签名的临时链接、未升级明文 HTTP、内网/异常端口或网页链接
 */
export function classifyCardShareAudioUrl(rawUrl) {
  const norm = normalizeAudioUrl(rawUrl);
  if (!norm) {
    return {
      tier: 'forbidden',
      allowedNow: false,
      allowCorsRelayFallback: false,
      normalizedUrl: '',
      httpsUpgradeUrl: '',
      host: '空地址',
      platformId: null,
      platformName: null,
      reason: '音频 URL 为空'
    };
  }

  const baseSec = inspectPublicHttpUrlSecurity(norm, { requireHttps443: false, rejectWebpages: true });
  if (!baseSec.ok) {
    return {
      tier: 'forbidden',
      allowedNow: false,
      allowCorsRelayFallback: false,
      normalizedUrl: norm,
      httpsUpgradeUrl: '',
      host: extractHostForDisplay(norm || rawUrl),
      platformId: null,
      platformName: null,
      reason: baseSec.reason || '不符合随卡外链安全规范'
    };
  }

  const matchedPlat = matchTrustedCardAudioPlatform(baseSec.host, baseSec.pathname, baseSec.search);

  // 【P0-1 安全边界】个人自用允许带私有预签名/Token 的链接（且隔离不走公共中继），但随卡打包与随卡解包严禁携带私有签名链接，防止作者凭证随角色卡外泄或过期坏链
  if (baseSec.hasPrivateSignature) {
    return {
      tier: 'forbidden',
      allowedNow: false,
      allowCorsRelayFallback: false,
      hasPrivateSignature: true,
      normalizedUrl: norm,
      httpsUpgradeUrl: '',
      host: baseSec.host,
      platformId: matchedPlat ? matchedPlat.id : null,
      platformName: matchedPlat ? matchedPlat.label : null,
      reason: '该链接包含私有预签名或鉴权凭证参数（如 Signature / Token），仅限个人本地自用；为防止凭证随角色卡外泄及签名过期失效，随卡分享已拦截，请更换为无鉴权参数的公开永久直链'
    };
  }

  if (baseSec.parsed.protocol === 'http:') {
    if (matchedPlat && (!baseSec.parsed.port || baseSec.parsed.port === '80')) {
      const upgCand = buildTrustedPlatformHttpsUpgradeCandidate(norm);
      if (upgCand) {
        return {
          tier: 'upgradable_trusted_http',
          allowedNow: false,
          canAuthorForcePack: true,
          allowCorsRelayFallback: Boolean(matchedPlat.allowCorsRelayFallback),
          normalizedUrl: norm,
          httpsUpgradeUrl: upgCand.httpsUrl,
          host: baseSec.host,
          platformId: matchedPlat.id,
          platformName: matchedPlat.label,
          reason: `检测到可信公共平台「${matchedPlat.label}」使用了明文 HTTP 链接，需升级并验证 HTTPS 可用后方可随卡打包`
        };
      }
    }
    const customHttpsCand =
      !baseSec.parsed.port || baseSec.parsed.port === '80'
        ? `https://${baseSec.host}${baseSec.pathname}${baseSec.search}${baseSec.parsed.hash || ''}`
        : '';
    return {
      tier: 'forbidden',
      allowedNow: false,
      canAuthorForcePack: true,
      allowCorsRelayFallback: false,
      normalizedUrl: norm,
      httpsUpgradeUrl: '',
      httpsUpgradeCandidateUrl: customHttpsCand,
      host: extractHostForDisplay(norm),
      platformId: null,
      platformName: null,
      reason: `域名「${extractHostForDisplay(norm)}」使用了未加密的 HTTP 第三方链接（已通过公网安全检查，可一并写入导出，但部分 HTTPS 酒馆页面可能会拦截混合明文音频，更推荐 HTTPS 直链）`
    };
  }

  const httpsSec = inspectPublicHttpUrlSecurity(norm, { requireHttps443: true, rejectWebpages: true });
  if (!httpsSec.ok) {
    return {
      tier: 'forbidden',
      allowedNow: false,
      canAuthorForcePack: true,
      allowCorsRelayFallback: false,
      normalizedUrl: norm,
      httpsUpgradeUrl: '',
      host: extractHostForDisplay(norm),
      platformId: null,
      platformName: null,
      reason: `自定义端口公网链接「${extractHostForDisplay(norm)}」不在免提示白名单内（已通过公网安全检查，可一并写入导出，玩家首次开卡时需点一次知情确认）`
    };
  }

  if (matchedPlat) {
    return {
      tier: 'trusted_platform',
      allowedNow: true,
      canAuthorForcePack: true,
      allowCorsRelayFallback: Boolean(matchedPlat.allowCorsRelayFallback) && !httpsSec.hasPrivateSignature,
      allowAuditedHttpRedirectHosts: matchedPlat.allowAuditedHttpRedirectHosts || null,
      hasPrivateSignature: httpsSec.hasPrivateSignature,
      normalizedUrl: norm,
      httpsUpgradeUrl: '',
      host: httpsSec.host,
      platformId: matchedPlat.id,
      platformName: matchedPlat.label,
      reason: ''
    };
  }

  return {
    tier: 'forbidden',
    allowedNow: false,
    canAuthorForcePack: true,
    allowCorsRelayFallback: false,
    normalizedUrl: norm,
    httpsUpgradeUrl: '',
    host: httpsSec.host,
    platformId: null,
    platformName: null,
    reason: `域名「${httpsSec.host}」不在内置免提示白名单内，但已通过公网安全检查（可点下方按钮一并写入角色卡导出，玩家首次开卡时点一次确认即可播放）`
  };
}

export function isTrustedPublicCardAudioUrl(rawUrl) {
  const cls = classifyCardShareAudioUrl(rawUrl);
  return cls.tier === 'trusted_platform' && cls.allowedNow === true;
}

/**
 * 场景三：纯离线角色卡内嵌音乐包静态安全扫描（0 网络请求发出，0 陌生域名弹窗，超配额整包拒绝，非白名单外链静默统计供剔除）
 */
export function inspectEmbeddedCardPack(pack) {
  if (!pack || !Array.isArray(pack.tracks) || pack.tracks.length === 0 || pack.tracks.length > MAX_IMPORT_TRACKS) {
    return { validStructure: false };
  }
  let totalB64Bytes = 0;
  let localCount = 0;
  let trustedUrlCount = 0;
  let blockedUrlCount = 0;
  let blockedB64Count = 0;
  const hostCounts = Object.create(null);
  const blockedHosts = [];
  const riskyUrlItems = [];
  const hardBlockedItems = [];

  for (let i = 0; i < pack.tracks.length; i++) {
    const item = pack.tracks[i];
    if (!item || typeof item !== 'object') continue;
    if (item.layer && item.layer !== 'bgm') continue;

    const itemTitle = String(item.title || `曲目 #${i + 1}`).trim().slice(0, 160) || `曲目 #${i + 1}`;
    let b64MagicValid = true;
    let itemApproxB64 = 0;
    if (item.b64 != null) {
      if (typeof item.b64 !== 'string' || item.b64.length > Math.ceil((MAX_IMPORT_AUDIO_BYTES * 4) / 3) + 16) {
        return { validStructure: false };
      }
      itemApproxB64 = Math.floor((item.b64.replace(/=+$/, '').length * 3) / 4);
      if (itemApproxB64 > MAX_IMPORT_AUDIO_BYTES) return { validStructure: false };
      if (!looksLikeValidBase64AudioPayload(item.b64)) {
        b64MagicValid = false;
      }
    }

    const rawUrlStr = typeof item.url === 'string' ? item.url.trim() : '';
    const isUrlTrack = Boolean((item.sourceType === 'url' || !item.b64) && rawUrlStr);
    if (isUrlTrack) {
      const cls = classifyCardShareAudioUrl(rawUrlStr);
      if (cls.tier === 'trusted_platform' && cls.allowedNow) {
        trustedUrlCount++;
        hostCounts[cls.host] = (hostCounts[cls.host] || 0) + 1;
      } else {
        blockedUrlCount++;
        const hostLbl = cls.host || extractHostForDisplay(rawUrlStr);
        if (hostLbl && !blockedHosts.includes(hostLbl) && blockedHosts.length < 6) {
          blockedHosts.push(hostLbl);
        }
        const normCand = cls.normalizedUrl || normalizeAudioUrl(rawUrlStr);
        const isSafePublicAudio = Boolean(normCand && isValidAudioUrl(normCand, false));
        if (isSafePublicAudio) {
          let gentleRiskReason = '该域名不在 23 类公共托管白名单内，加载音频时对方网站服务器可见访问网络 IP';
          if (cls.hasPrivateSignature) {
            gentleRiskReason = '链接带有云存储临时签名参数，仅建议个人自用（未来签名过期后可能失效）';
          } else if (normCand.startsWith('http://')) {
            gentleRiskReason = cls.platformName
              ? `可信平台「${cls.platformName}」使用了未加密的 HTTP 链接`
              : '使用了非白名单域名的未加密 HTTP 链接（加载时对方网站可见访问请求）';
          }
          riskyUrlItems.push({
            trackIndex: i,
            title: itemTitle,
            host: hostLbl || '外部网站',
            normalizedUrl: normCand,
            reason: gentleRiskReason
          });
        } else {
          hardBlockedItems.push({
            trackIndex: i,
            title: itemTitle,
            host: hostLbl || '异常地址',
            reason: cls.reason || '该链接存在安全风险或并非可直接播放的音频直链，无法导入'
          });
        }
      }
    } else if (item.b64 != null) {
      if (!b64MagicValid) {
        blockedB64Count++;
        hardBlockedItems.push({
          trackIndex: i,
          title: itemTitle,
          host: '内嵌数据',
          reason: '内嵌数据不是有效的音频文件格式，无法作为音频导入'
        });
      } else {
        totalB64Bytes += itemApproxB64;
        if (totalB64Bytes > MAX_IMPORT_PACK_AUDIO_BYTES) return { validStructure: false };
        localCount++;
      }
    } else if (item.sourceType === 'local_file' || item.originType === 'local') {
      localCount++;
    } else if (item.sourceType === 'url' && !rawUrlStr) {
      blockedUrlCount++;
      hardBlockedItems.push({
        trackIndex: i,
        title: itemTitle,
        host: '空地址',
        reason: '该曲目未填写有效的音频链接地址，已跳过'
      });
    }
  }

  const hostEntries = Object.keys(hostCounts).map((h) => ({ host: h, count: hostCounts[h] }));

  return {
    validStructure: true,
    localCount,
    builtinTrustedUrlCount: trustedUrlCount,
    trustedUrlCount,
    blockedUrlCount,
    blockedB64Count,
    approxLocalBytes: totalB64Bytes,
    hostEntries,
    blockedHosts,
    riskyUrlItems,
    hardBlockedItems
  };
}

/**
 * 独立音乐包 (.bgmpack.json) 与备份恢复包结构配额与基础 URL 安全校验
 */
export function validateEmbeddedPack(pack, opts = {}) {
  const isBackup = Boolean(opts.allowLargeBackup);
  const allowSkipInvalidUrls = Boolean(opts.allowSkipInvalidUrls);
  const maxTracks = isBackup ? MAX_BACKUP_TRACKS : MAX_IMPORT_TRACKS;
  const maxTotalBytes = isBackup ? MAX_BACKUP_PACK_AUDIO_BYTES : MAX_IMPORT_PACK_AUDIO_BYTES;
  if (!pack || !Array.isArray(pack.tracks) || pack.tracks.length > maxTracks) return false;
  let total = 0;
  for (let i = 0; i < pack.tracks.length; i++) {
    const item = pack.tracks[i];
    if (!item || typeof item !== 'object') continue;
    if (item.b64 != null) {
      if (typeof item.b64 !== 'string' || item.b64.length > Math.ceil((MAX_IMPORT_AUDIO_BYTES * 4) / 3) + 16) {
        return false;
      }
      const approx = Math.floor((item.b64.replace(/=+$/, '').length * 3) / 4);
      if (approx > MAX_IMPORT_AUDIO_BYTES) return false;
      total += approx;
      if (total > maxTotalBytes) return false;
    }
    if (!allowSkipInvalidUrls && item.url && !isValidAudioUrl(normalizeAudioUrl(item.url), isBackup)) {
      return false;
    }
  }
  return true;
}
