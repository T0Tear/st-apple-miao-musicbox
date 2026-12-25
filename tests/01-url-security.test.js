import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeAudioUrl } from '../src/security/url-normalizer.js?v=1.2.16';
import {
  CARD_TRUSTED_AUDIO_PLATFORMS,
  matchTrustedCardAudioPlatform
} from '../src/security/platform-whitelist.js?v=1.2.16';
import {
  hasSensitiveUrlCredentialsOrSignature,
  inspectPublicHttpUrlSecurity,
  isValidAudioUrl,
  classifyCardShareAudioUrl,
  isTrustedPublicCardAudioUrl,
  inspectEmbeddedCardPack
} from '../src/security/url-policy-guard.js?v=1.2.16';
import {
  looksLikeValidAudioArrayBuffer,
  REJECTED_NON_AUDIO_MIME_RE
} from '../src/security/audio-content-validator.js?v=1.2.16';
import { createAudioFetcher } from '../src/audio/audio-fetcher.js?v=1.2.16';
import { makeValidMp3Bytes } from './helpers/mock-browser-env.js?v=1.2.16';

test('URL Normalizer: 自动转换主流代码托管、网盘、Vocaroo 与网易云外链为音频直链', () => {
  assert.equal(
    normalizeAudioUrl('https://github.com/user/repo/blob/main/ost/battle.mp3'),
    'https://raw.githubusercontent.com/user/repo/main/ost/battle.mp3'
  );
  assert.equal(
    normalizeAudioUrl('https://gitlab.com/group/proj/-/blob/main/bgm.ogg'),
    'https://gitlab.com/group/proj/-/raw/main/bgm.ogg'
  );
  assert.equal(
    normalizeAudioUrl('https://codeberg.org/user/ost/src/branch/main/song.flac'),
    'https://codeberg.org/user/ost/raw/branch/main/song.flac'
  );
  assert.equal(
    normalizeAudioUrl('https://huggingface.co/datasets/demo/music/blob/main/track01.mp3'),
    'https://huggingface.co/datasets/demo/music/resolve/main/track01.mp3'
  );
  assert.equal(
    normalizeAudioUrl('https://www.dropbox.com/s/abc123/rain.mp3?dl=0'),
    'https://dl.dropboxusercontent.com/s/abc123/rain.mp3?raw=1'
  );
  assert.equal(
    normalizeAudioUrl('https://voca.ro/1a2B3c4D'),
    'https://media1.vocaroo.com/mp3/1a2B3c4D'
  );
  assert.equal(
    normalizeAudioUrl('https://music.163.com/#/song?id=186016'),
    'https://music.163.com/song/media/outer/url?id=186016.mp3'
  );
});

test('SSRF / 内网 / 八进制 IPv4 / DNS 重绑定 / 云厂商 VPC 内网端点硬拦截', () => {
  const blockedTargets = [
    'http://127.0.0.1/test.mp3',
    'http://localhost:8000/test.mp3',
    'http://0177.0.0.1/octal-loopback.mp3',
    'http://2130706433/int-loopback.mp3',
    'http://192.168.1.50/nas.mp3',
    'http://10.0.0.8/internal.mp3',
    'http://172.20.1.2/docker.mp3',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/ipv6.mp3',
    'https://127.0.0.1.nip.io/rebind.mp3',
    'https://app.traefik.me/rebind.mp3',
    'https://test.localho.st/rebind.mp3',
    'https://bucket.oss-cn-hangzhou-internal.aliyuncs.com/bgm.mp3',
    'https://bucket.tos-s3-cn-beijing-iv.volces.com/bgm.mp3',
    'file:///etc/passwd',
    'javascript:alert(1)',
    '/user/files/../secrets.json'
  ];

  for (const url of blockedTargets) {
    assert.equal(isValidAudioUrl(url, true), false, `Expected blocked URL: ${url}`);
    const cardRes = classifyCardShareAudioUrl(url);
    assert.equal(cardRes.allowedNow, false, `Expected card share block: ${url}`);
  }

  assert.equal(inspectPublicHttpUrlSecurity('http://0177.0.0.1/a.mp3', { requireHttps443: false }).ok, false);
  assert.equal(isValidAudioUrl('/user/files/stbgm_loc_demo.mp3', true), true);
});

test('三场景安全矩阵：严格区分个人导入、作者随卡打包（23 类白名单）与玩家随卡解包', () => {
  assert.equal(CARD_TRUSTED_AUDIO_PLATFORMS.length, 23);

  // 1) 自建私有 NAS 公网域名：场景1（个人自用）允许，场景2（作者随卡）与场景3（玩家解包）必须拦截
  const personalCustomCdn = 'http://my-private-music-server.example.org:8443/ost/theme.mp3';
  assert.equal(isValidAudioUrl(personalCustomCdn, true), true);
  assert.equal(classifyCardShareAudioUrl(personalCustomCdn).allowedNow, false);
  assert.equal(isTrustedPublicCardAudioUrl(personalCustomCdn), false);

  const packScan = inspectEmbeddedCardPack({
    tracks: [
      { title: '可信曲', url: 'https://files.catbox.moe/ok.mp3' },
      { title: '非白名单曲', url: personalCustomCdn }
    ]
  });
  assert.equal(packScan.validStructure, true);
  assert.equal(packScan.trustedUrlCount, 1);
  assert.equal(packScan.blockedUrlCount, 1);

  // 2) 新增扩展白名单验证（七牛云/又拍云公共存储、火山引擎 TOS/京东云 OSS、itch.io/SourceForge）
  assert.ok(matchTrustedCardAudioPlatform('demo.bkt.clouddn.com', '/bgm/opening.mp3'));
  assert.ok(matchTrustedCardAudioPlatform('static.b0.upaiyun.com', '/audio/rain.ogg'));
  assert.ok(matchTrustedCardAudioPlatform('mybucket.tos-cn-beijing.volces.com', '/ost.flac'));
  assert.ok(matchTrustedCardAudioPlatform('mybucket.s3.cn-north-1.jdcloud-oss.com', '/ost.mp3'));
  assert.ok(matchTrustedCardAudioPlatform('hwcdn.itch.io', '/game/bgm.ogg'));
  assert.ok(matchTrustedCardAudioPlatform('img.itch.zone', '/game/bgm.ogg'));
  assert.equal(matchTrustedCardAudioPlatform('mybucket.tos-cn-beijing-internal.volces.com', '/ost.flac'), null);

  // 3) 可信白名单平台但使用明文 http://：提供无损升级候选 httpsUpgradeUrl
  const httpCatbox = 'http://files.catbox.moe/abc123.mp3';
  const clsHttp = classifyCardShareAudioUrl(httpCatbox);
  assert.equal(clsHttp.allowedNow, false);
  assert.equal(clsHttp.tier, 'upgradable_trusted_http');
  assert.equal(clsHttp.httpsUpgradeUrl, 'https://files.catbox.moe/abc123.mp3');
});

test('私有云签名 URL 隔离：拦截含 Token/Signature 的链接进入第三方公共 CORS 中继与随卡分享', async () => {
  const signedS3Url =
    'https://my-bucket.s3.amazonaws.com/private.mp3?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef1234';
  assert.equal(hasSensitiveUrlCredentialsOrSignature(signedS3Url), true);
  assert.equal(hasSensitiveUrlCredentialsOrSignature('https://files.catbox.moe/public123.mp3'), false);

  const requestedUrls = [];
  const mockFetch = async (url) => {
    requestedUrls.push(String(url));
    throw new Error('CORS blocked');
  };

  const fetcher = createAudioFetcher({ fetchFn: mockFetch });
  await assert.rejects(
    () => fetcher.fetchExternalAudioBlobWithFallback(signedS3Url, 'trk_1'),
    /CORS|Error|直连|拉取/i
  );

  const leakedToThirdPartyRelay = requestedUrls.some(
    (u) => u.includes('corsproxy.io') || u.includes('allorigins.win')
  );
  assert.equal(leakedToThirdPartyRelay, false, `Leaked signed URL to public relay: ${requestedUrls.join(', ')}`);
});

test('二进制音频魔数嗅探器：放行真实 MP3/OGG/WAV/FLAC/M4A，精准阻断伪装成 .mp3 的 HTML/JSON 网页', () => {
  const validMp3 = makeValidMp3Bytes(300);
  assert.equal(looksLikeValidAudioArrayBuffer(validMp3.buffer), true);

  const fakeHtmlBytes = new TextEncoder().encode('<!DOCTYPE html><html><body>404 Not Found</body></html>' + 'x'.repeat(200));
  assert.equal(looksLikeValidAudioArrayBuffer(fakeHtmlBytes.buffer), false);
  assert.equal(REJECTED_NON_AUDIO_MIME_RE.test('text/html; charset=utf-8'), true);
});
