/**
 * @module src/security/platform-whitelist
 * @layer Security (Layer 2A)
 * @responsibility 角色卡分享与自动解包场景的已验证公共音频托管平台白名单注册表（23 大合规分类，严禁短链与内网端点）
 * @dependencies (none)
 * @publicExports CARD_TRUSTED_AUDIO_PLATFORMS, AUTHOR_RECOMMENDED_CARD_PLATFORMS, matchTrustedCardAudioPlatform, getTrustedPlatformGuideGroups
 */

const STATIC_AUDIO_PATH_OR_FILE_RE = /^\/[A-Za-z0-9_./~%+-]+$/;

export const CARD_TRUSTED_AUDIO_PLATFORMS = Object.freeze([
  // --- 原有 20 类已验证公共平台（100% 完整保留） ---
  {
    id: 'catbox',
    category: '直链文件托管',
    label: 'Catbox / Litterbox 直链床',
    exampleHost: 'files.catbox.moe / litterbox.catbox.moe',
    match(host, pathname) {
      return (
        (host === 'files.catbox.moe' || host === 'litter.catbox.moe' || host === 'litterbox.catbox.moe') &&
        pathname.length > 1
      );
    }
  },
  {
    id: 'pomf_uguu_quax',
    category: '直链文件托管',
    label: 'Pomf / Qu.ax / Uguu / 0x0 / Kappa 公共直链托管',
    exampleHost: 'pomf2.lain.la / qu.ax / 0x0.st / a.uguu.se',
    match(host, pathname) {
      if (host === 'pomf2.lain.la' || host === 'pomf.lain.la') {
        return /^\/f\/[A-Za-z0-9_.-]+$/i.test(pathname);
      }
      if (
        host === 'qu.ax' ||
        host === '0x0.st' ||
        host === 'kappa.lol' ||
        host === 'files.vc' ||
        host === 'uguu.se' ||
        /^[a-z0-9]+\.uguu\.se$/i.test(host)
      ) {
        return /^\/[A-Za-z0-9_./-]+$/i.test(pathname) && pathname.length > 1;
      }
      return false;
    }
  },
  {
    id: 'vocaroo',
    category: '公共音频社区',
    label: 'Vocaroo 公共音频直链 CDN',
    exampleHost: 'media1.vocaroo.com / voca.ro',
    match(host, pathname) {
      return /^(?:media\d*|s\d+)\.vocaroo\.com$/i.test(host) && /^\/(?:mp3|mp3_temp)\/[A-Za-z0-9_-]+$/i.test(pathname);
    }
  },
  {
    id: 'github',
    category: '代码与静态仓库',
    label: 'GitHub Raw / Releases / Gist',
    exampleHost: 'raw.githubusercontent.com',
    allowCorsRelayFallback: true,
    match(host, pathname) {
      if (
        host === 'raw.githubusercontent.com' ||
        host === 'gist.githubusercontent.com' ||
        host === 'media.githubusercontent.com' ||
        host === 'objects.githubusercontent.com' ||
        host === 'release-assets.githubusercontent.com'
      ) {
        return pathname.length > 1;
      }
      return (
        host === 'github.com' &&
        /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:releases\/download|raw)\/.+/i.test(pathname)
      );
    }
  },
  {
    id: 'gitlab_codeberg_gitea',
    category: '代码与静态仓库',
    label: 'GitLab / Codeberg / Gitea 公开仓库文件',
    exampleHost: 'gitlab.com / codeberg.org',
    match(host, pathname) {
      if (host === 'gitlab.com') {
        return /^\/[A-Za-z0-9_./-]+\/-\/(?:raw|releases\/permalink\/latest\/downloads|uploads)\/.+/i.test(pathname);
      }
      if (host === 'codeberg.org' || host === 'gitea.com') {
        return /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:raw|media|releases\/download)\/.+/i.test(pathname);
      }
      return false;
    }
  },
  {
    id: 'gitee_bitbucket',
    category: '代码与静态仓库',
    label: 'Gitee / Bitbucket 公开仓库文件',
    exampleHost: 'gitee.com / bitbucket.org',
    match(host, pathname) {
      if (host === 'gitee.com') {
        return /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:raw|releases\/download)\/.+/i.test(pathname);
      }
      if (host === 'bitbucket.org') {
        return /^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:raw|downloads)\/.+/i.test(pathname);
      }
      return false;
    }
  },
  {
    id: 'jsdelivr_unpkg_statically',
    category: '代码与静态仓库',
    label: 'jsDelivr / unpkg / Statically 公共静态 CDN',
    exampleHost: 'cdn.jsdelivr.net / unpkg.com',
    match(host, pathname) {
      if (
        host === 'cdn.jsdelivr.net' ||
        host === 'fastly.jsdelivr.net' ||
        host === 'gcore.jsdelivr.net' ||
        host === 'testingcf.jsdelivr.net'
      ) {
        return /^\/(?:gh|npm)\/[A-Za-z0-9_@.-]+\/.+/i.test(pathname);
      }
      if (host === 'unpkg.com') {
        return /^\/[A-Za-z0-9_@.-]+\/.+/i.test(pathname);
      }
      if (host === 'cdn.statically.io') {
        return /^\/(?:gh|gl)\/[A-Za-z0-9_.-]+\/.+/i.test(pathname);
      }
      // GitHub Pages / Cloudflare Pages / Vercel / Netlify 官方静态托管音频直链
      if (
        /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.(?:github\.io|pages\.dev|vercel\.app|netlify\.app)$/i.test(host) &&
        !/(?:-internal|-vpc)\./i.test(host)
      ) {
        return /\.(?:mp3|wav|ogg|oga|opus|flac|m4a|aac|webm)$/i.test(pathname);
      }
      return false;
    }
  },
  {
    id: 'dropbox',
    category: '直链文件托管',
    label: 'Dropbox 官方直链 CDN',
    exampleHost: 'dl.dropboxusercontent.com',
    match(host, pathname) {
      if (host === 'dl.dropboxusercontent.com' || /^[a-z0-9-]+\.dl\.dropboxusercontent\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      return (host === 'www.dropbox.com' || host === 'dropbox.com') && /^\/(?:s|scl\/fi)\/.+/i.test(pathname);
    }
  },
  {
    id: 'netease',
    category: '公开音乐流 CDN',
    label: '网易云音乐公开单曲外链与官方音频 CDN',
    exampleHost: 'music.163.com (单曲) / *.music.126.net',
    allowCorsRelayFallback: true,
    allowAuditedHttpRedirectHosts: /^m\d+[a-z0-9-]*\.music\.126\.net$/i,
    match(host, pathname, search) {
      if (host === 'music.163.com' && /^\/song\/media\/outer\/url$/i.test(pathname) && /^\?id=\d+(?:\.mp3)?$/i.test(search)) {
        return true;
      }
      if (/^m\d+[a-z0-9-]*\.music\.126\.net$/i.test(host) && pathname.length > 1) {
        return true;
      }
      if ((host === 'vodkgeyttp8.vod.126.net' || host === 'vodkgeyttp9.vod.126.net') && pathname.length > 1) {
        return true;
      }
      return false;
    }
  },
  {
    id: 'qqmusic_cdn',
    category: '公开音乐流 CDN',
    label: 'QQ音乐官方音频流 CDN',
    exampleHost: 'dl.stream.qqmusic.qq.com',
    allowCorsRelayFallback: true,
    match(host, pathname) {
      return (
        host === 'dl.stream.qqmusic.qq.com' ||
        host === 'ws.stream.qqmusic.qq.com' ||
        host === 'isure.stream.qqmusic.qq.com' ||
        host === 'aqqmusic.tc.qq.com'
      ) && pathname.length > 1;
    }
  },
  {
    id: 'kuwo_kugou_cdn',
    category: '公开音乐流 CDN',
    label: '酷我 / 酷狗官方音频流 CDN',
    exampleHost: 'sycdn.kuwo.cn / webfs.tx.kugou.com',
    allowCorsRelayFallback: true,
    match(host, pathname) {
      if (host === 'sycdn.kuwo.cn' || /^[a-z0-9-]+\.sycdn\.kuwo\.cn$/i.test(host)) {
        return pathname.length > 1;
      }
      if (host === 'webfs.tx.kugou.com' || host === 'webfs.ali.kugou.com' || host === 'fs.w.kugou.com') {
        return pathname.length > 1;
      }
      return false;
    }
  },
  {
    id: 'huggingface',
    category: '代码与静态仓库',
    label: 'Hugging Face 仓库直链 & LFS CDN',
    exampleHost: 'huggingface.co (.../resolve/...)',
    match(host, pathname) {
      if (host === 'huggingface.co') {
        return /^\/(?:datasets\/|spaces\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:resolve|raw)\/.+/i.test(pathname);
      }
      return (/^cdn-lfs(?:-us-\d+|-eu-\d+)?\.huggingface\.co$/i.test(host) || host === 'cas-bridge.xethub.hf.co') && pathname.length > 1;
    }
  },
  {
    id: 'archive_org',
    category: '公共音频社区',
    label: 'Internet Archive 档案馆直链',
    exampleHost: 'archive.org/download/...',
    allowCorsRelayFallback: true,
    match(host, pathname) {
      if (host === 'archive.org') {
        return /^\/(?:download|cors)\/[A-Za-z0-9_.-]+\/.+/i.test(pathname);
      }
      if (host === 'cors.archive.org') {
        return /^\/cors\/[A-Za-z0-9_.-]+\/.+/i.test(pathname);
      }
      return /^(?:ia\d+|dn\d+|s3)(?:\.[a-z0-9-]+)?\.archive\.org$/i.test(host) && pathname.length > 1;
    }
  },
  {
    id: 'public_audio_commons',
    category: '公共音频社区',
    label: 'Wikimedia / Freesound / Pixabay / Newgrounds / OpenGameArt / SoundBible',
    exampleHost: 'upload.wikimedia.org / freesound.org / cdn.pixabay.com',
    allowCorsRelayFallback: true,
    match(host, pathname) {
      if (host === 'upload.wikimedia.org' || host === 'cdn.freesound.org' || host === 'audio.ngfiles.com') {
        return pathname.length > 1;
      }
      if (host === 'freesound.org' || host === 'www.freesound.org') {
        return /^\/data\/previews\/.+/i.test(pathname);
      }
      if (host === 'cdn.pixabay.com') {
        return /^\/(?:download\/)?audio\/.+/i.test(pathname);
      }
      if (host === 'opengameart.org') {
        return /^\/sites\/default\/files\/.+/i.test(pathname);
      }
      if (host === 'soundbible.com') {
        return /^\/mp3\/.+/i.test(pathname);
      }
      return false;
    }
  },
  {
    id: 'discord_cdn',
    category: '直链文件托管',
    label: 'Discord 官方媒体 CDN',
    exampleHost: 'cdn.discordapp.com',
    match(host, pathname) {
      return (host === 'cdn.discordapp.com' || host === 'media.discordapp.net') && pathname.length > 1;
    }
  },
  {
    id: 'cloudflare_r2_public',
    category: '云对象存储',
    label: 'Cloudflare R2 官方公共存储桶 (pub-*.r2.dev)',
    exampleHost: 'pub-*.r2.dev',
    match(host, pathname) {
      return /^pub-[a-f0-9]{16,64}\.r2\.dev$/i.test(host) && pathname.length > 1;
    }
  },
  {
    id: 'aws_s3_public',
    category: '云对象存储',
    label: 'Amazon S3 官方公共对象存储',
    exampleHost: '*.s3.amazonaws.com',
    match(host, pathname) {
      if (/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\.s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      if (host === 's3.amazonaws.com' || /^s3[.-][a-z0-9-]+\.amazonaws\.com$/i.test(host)) {
        return /^\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\/.+/i.test(pathname);
      }
      return false;
    }
  },
  {
    id: 'gcs_firebase_azure_do',
    category: '云对象存储',
    label: 'Google Cloud Storage / Firebase / Azure Blob / DigitalOcean Spaces',
    exampleHost: 'storage.googleapis.com / *.blob.core.windows.net',
    match(host, pathname) {
      if (host === 'storage.googleapis.com') {
        return /^\/[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]\/.+/i.test(pathname);
      }
      if (/^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]\.storage\.googleapis\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      if (host === 'firebasestorage.googleapis.com') {
        return /^\/v0\/b\/[A-Za-z0-9._-]+\/o\/.+/i.test(pathname);
      }
      if (/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/i.test(host)) {
        return /^\/[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\/.+/i.test(pathname);
      }
      if (/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\.[a-z0-9-]+\.(?:cdn\.)?digitaloceanspaces\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      return false;
    }
  },
  {
    id: 'cn_cloud_object_storage',
    category: '云对象存储',
    label: '阿里云 OSS / 腾讯云 COS / 华为云 OBS / 百度云 BOS 官方公网存储',
    exampleHost: '*.oss-cn-*.aliyuncs.com / *.cos.*.myqcloud.com',
    match(host, pathname) {
      // 严禁任何 -internal / -vpc / .vpc / .intranet 内网 VPC 端点防止 SSRF
      if (/(?:-internal|-vpc|\.vpc|\.intranet)\./i.test(host)) return false;
      if (/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.oss-(?:cn|ap|us|eu|me)-[a-z0-9-]+\.aliyuncs\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      if (/^[a-z0-9][a-z0-9-]{1,61}-\d{6,14}\.cos\.[a-z0-9-]+\.myqcloud\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      if (/^[a-z0-9][a-z0-9-]{1,61}-\d{6,14}\.file\.myqcloud\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      if (/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]\.obs\.[a-z0-9-]+\.myhuaweicloud\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      if (/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.[a-z0-9-]+\.bcebos\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      return false;
    }
  },
  {
    id: 'public_cloud_object_cdn',
    category: '云对象存储',
    label: 'Supabase / Vercel Blob / Backblaze B2 / Cloudinary / ImageKit 公共存储',
    exampleHost: '*.supabase.co / *.public.blob.vercel-storage.com',
    match(host, pathname) {
      if (/^[a-z0-9-]+\.supabase\.co$/i.test(host)) {
        return /^\/storage\/v1\/object\/public\/.+/i.test(pathname);
      }
      if (/^[a-z0-9-]+\.public\.blob\.vercel-storage\.com$/i.test(host)) {
        return pathname.length > 1;
      }
      if (/^f\d{3}\.backblazeb2\.com$/i.test(host)) {
        return /^\/file\/[A-Za-z0-9_.-]+\/.+/i.test(pathname);
      }
      if (host === 'res.cloudinary.com') {
        return /^\/[a-z0-9_-]+\/(?:video|raw)\/upload\/.+/i.test(pathname);
      }
      if (host === 'ik.imagekit.io') {
        return /^\/[A-Za-z0-9_-]+\/.+/i.test(pathname);
      }
      return false;
    }
  },

  // --- v8.0 严格按四项安全铁律新增的 3 类合规公共静态资源平台 ---
  {
    id: 'qiniu_upyun_public_cdn',
    category: '云对象存储',
    label: '七牛云 Kodo / 又拍云 USS 官方公网静态存储 CDN',
    exampleHost: '*.bkt.clouddn.com / *.qnssl.com / *.test.upcdn.net',
    match(host, pathname) {
      if (/(?:-internal|-vpc|\.vpc|\.intranet|^api\.|^rs\.|^rsf\.|^uc\.|^iovip\.)/i.test(host)) return false;
      if (!STATIC_AUDIO_PATH_OR_FILE_RE.test(pathname) || pathname.length <= 1) return false;
      if (/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.(?:bkt\.clouddn\.com|hd-bkt\.clouddn\.com|hn-bkt\.clouddn\.com|hb-bkt\.clouddn\.com|qnssl\.com)$/i.test(host)) {
        return true;
      }
      if (/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.(?:test\.upcdn\.net|b0\.upaiyun\.com)$/i.test(host)) {
        return true;
      }
      return false;
    }
  },
  {
    id: 'volcengine_jdcloud_oss',
    category: '云对象存储',
    label: '火山引擎 TOS / 京东云 OSS 官方公网对象存储',
    exampleHost: '*.tos-cn-*.volces.com / *.s3.*.jdcloud-oss.com',
    match(host, pathname) {
      // 严禁火山引擎 -iv / -internal 及京东云 -internal 内网 VPC 端点
      if (/(?:-internal|-iv|-vpc|\.vpc|\.intranet)\./i.test(host)) return false;
      if (!STATIC_AUDIO_PATH_OR_FILE_RE.test(pathname) || pathname.length <= 1) return false;
      if (/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.tos-(?:cn|ap)-[a-z0-9-]+\.volces\.com$/i.test(host)) {
        return true;
      }
      if (/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.s3\.[a-z0-9-]+\.jdcloud-oss\.com$/i.test(host)) {
        return true;
      }
      return false;
    }
  },
  {
    id: 'sourceforge_itch_static_cdn',
    category: '公共音频社区',
    label: 'SourceForge / itch.io 官方公开配乐静态资源 CDN',
    exampleHost: 'downloads.sourceforge.net / hwcdn.itch.io',
    match(host, pathname) {
      if (host === 'downloads.sourceforge.net') {
        return /^\/project\/[A-Za-z0-9_.-]+\/.+\.(?:mp3|wav|ogg|opus|flac|m4a|aac|webm)$/i.test(pathname);
      }
      if (host === 'hwcdn.itch.io' || host === 'img.itch.zone') {
        return /^\/[A-Za-z0-9_./-]+\.(?:mp3|wav|ogg|opus|flac|m4a|aac|webm)$/i.test(pathname);
      }
      return false;
    }
  }
]);

export function matchTrustedCardAudioPlatform(host, pathname, search = '') {
  const cleanHost = String(host || '').toLowerCase();
  const cleanPath = String(pathname || '');
  const cleanSearch = String(search || '');
  for (let i = 0; i < CARD_TRUSTED_AUDIO_PLATFORMS.length; i++) {
    const plat = CARD_TRUSTED_AUDIO_PLATFORMS[i];
    if (plat.match(cleanHost, cleanPath, cleanSearch)) {
      return plat;
    }
  }
  return null;
}

// 供作者专区与打包预检报错弹窗展示的「作者随卡外链白名单平台推荐表」权威数据
export const AUTHOR_RECOMMENDED_CARD_PLATFORMS = Object.freeze([
  Object.freeze({
    name: 'Catbox 直链床（最省心首选）',
    format: 'https://files.catbox.moe/xxx.mp3',
    note: '免注册上传即得永久 HTTPS 直链（Litterbox 虽支持但 1~72h 会过期，长期发卡请选 Catbox）'
  }),
  Object.freeze({
    name: 'GitHub / Gitee / Pages 静态站',
    format: 'github.com/.../raw/... · *.github.io / *.pages.dev',
    note: '支持仓库文件页自动转直链，以及 GitHub/Cloudflare/Vercel/Netlify 静态站直链'
  }),
  Object.freeze({
    name: 'HuggingFace 仓库直链',
    format: 'https://huggingface.co/用户/库/resolve/main/曲.mp3',
    note: '支持高码率/长音频文件托管，粘贴 blob 页面链接也会自动转换'
  }),
  Object.freeze({
    name: '网易云音乐公开单曲',
    format: 'https://music.163.com/#/song?id=数字ID',
    note: '直接粘贴单曲分享链自动转换；注意 VIP 收费曲仅试听段或无法播放，请换用免费公开曲目或自行上传无版权/已获授权音源'
  }),
  Object.freeze({
    name: 'Archive / Freesound 公共库',
    format: 'archive.org/download/标识/曲.mp3 · freesound.org/data/previews/...',
    note: '适合公版古典乐、现场录音与环境音效，内置官方跨域镜像直连缓存'
  }),
  Object.freeze({
    name: '云对象存储公开桶（国内高速）',
    format: '阿里云 OSS / 腾讯云 COS / Cloudflare R2 (pub-*.r2.dev)',
    note: '存储桶需设为「公共读」，切勿复制带 ?Signature= / ?token= 的临时签名链接'
  })
]);

// 供 UI「支持与禁止 URL 说明」直接读取的权威分组元数据，确保说明文案与实际代码白名单永远一致
export function getTrustedPlatformGuideGroups() {
  const groupMap = new Map();
  for (let i = 0; i < CARD_TRUSTED_AUDIO_PLATFORMS.length; i++) {
    const p = CARD_TRUSTED_AUDIO_PLATFORMS[i];
    const cat = p.category || '其他公共托管';
    if (!groupMap.has(cat)) groupMap.set(cat, []);
    groupMap.get(cat).push({
      id: p.id,
      label: p.label,
      exampleHost: p.exampleHost || ''
    });
  }
  return Array.from(groupMap.entries()).map(([category, items]) => ({ category, items }));
}
