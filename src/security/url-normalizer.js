/**
 * @module src/security/url-normalizer
 * @layer Security (Layer 2A)
 * @responsibility 外部音频链接智能清洗与直链归一化（零副作用纯函数，保留原始 HTTP/HTTPS 协议供策略层分级判定）
 * @dependencies (none)
 * @publicExports normalizeAudioUrl, extractHostForDisplay
 */

export function normalizeAudioUrl(rawUrl) {
  let u = String(rawUrl || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!u) return '';

  // 剥离 Markdown 链接语法 [曲名](https://...)
  const mdMatch = u.match(/^\[[^\]]*\]\((https?:\/\/[^)\s]+)\)$/i);
  if (mdMatch) u = mdMatch[1];

  // 剥离首尾常见包裹引号、尖括号、反引号与空白
  u = u.replace(/^["'<>`\s]+|["'<>`\s]+$/g, '').trim();
  if (!u) return '';

  // 1. GitHub blob/raw -> raw.githubusercontent.com
  const ghMatch = u.match(/^(https?):\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/i);
  if (ghMatch) {
    return `${ghMatch[1].toLowerCase()}://raw.githubusercontent.com/${ghMatch[2]}/${ghMatch[3]}/${ghMatch[4]}`;
  }

  // 2. GitLab /-/blob/*.audio -> /-/raw/
  const glMatch = u.match(/^(https?):\/\/gitlab\.com\/(.+?)\/-\/blob\/([^?#]+\.(?:mp3|wav|ogg|opus|flac|m4a|aac|webm))(?:\?.*)?$/i);
  if (glMatch) {
    return `${glMatch[1].toLowerCase()}://gitlab.com/${glMatch[2]}/-/raw/${glMatch[3]}`;
  }

  // 3. Codeberg /src/*.audio -> /raw/
  const cbMatch = u.match(/^(https?):\/\/codeberg\.org\/([^/]+)\/([^/]+)\/src\/([^?#]+\.(?:mp3|wav|ogg|opus|flac|m4a|aac|webm))(?:\?.*)?$/i);
  if (cbMatch) {
    return `${cbMatch[1].toLowerCase()}://codeberg.org/${cbMatch[2]}/${cbMatch[3]}/raw/${cbMatch[4]}`;
  }

  // 4. Gitee /blob/*.audio -> /raw/
  const giteeMatch = u.match(/^(https?):\/\/gitee\.com\/([^/]+)\/([^/]+)\/blob\/([^?#]+\.(?:mp3|wav|ogg|opus|flac|m4a|aac|webm))(?:\?.*)?$/i);
  if (giteeMatch) {
    return `${giteeMatch[1].toLowerCase()}://gitee.com/${giteeMatch[2]}/${giteeMatch[3]}/raw/${giteeMatch[4]}`;
  }

  // 5. HuggingFace /blob/*.audio -> /resolve/
  const hfBlobMatch = u.match(/^(https?):\/\/huggingface\.co\/((?:datasets\/|spaces\/)?[^/]+\/[^/]+)\/blob\/([^?#]+\.(?:mp3|wav|ogg|opus|flac|m4a|aac|webm))(?:\?.*)?$/i);
  if (hfBlobMatch) {
    return `${hfBlobMatch[1].toLowerCase()}://huggingface.co/${hfBlobMatch[2]}/resolve/${hfBlobMatch[3]}`;
  }

  // 6. Dropbox 分享链接 -> dl.dropboxusercontent.com 直链 + raw=1
  if (/^https?:\/\/(?:www\.)?dropbox\.com\//i.test(u)) {
    const dbScheme = /^http:\/\//i.test(u) ? 'http://' : 'https://';
    let dbu = u.replace(/^https?:\/\/(?:www\.)?dropbox\.com\//i, dbScheme + 'dl.dropboxusercontent.com/');
    dbu = dbu.replace(/([?&])dl=[01]\b/i, '$1raw=1');
    if (!dbu.includes('raw=1')) {
      dbu = dbu + (dbu.includes('?') ? '&raw=1' : '?raw=1');
    }
    return dbu;
  }

  // 7. Vocaroo / voca.ro 分享页 -> media1.vocaroo.com/mp3/<id>
  const vocaMatch = u.match(/^(https?):\/\/(?:www\.)?(?:vocaroo\.com|voca\.ro)\/([A-Za-z0-9_-]{6,24})\/?$/i);
  if (vocaMatch) {
    return `${vocaMatch[1].toLowerCase()}://media1.vocaroo.com/mp3/${vocaMatch[2]}`;
  }

  // 8. 网易云音乐单曲页 (music.163.com/#/song?id=xxx 或 /m/song/xxx 或 y.music.163.com) -> 官方公开外链直链
  const neMatch = u.match(/^(https?):\/\/(?:y\.)?music\.163\.com\/(?:#\/|m\/)?song(?:\?(?:[^#]*&)?id=|\/)(\d+)/i);
  if (neMatch) {
    return `${neMatch[1].toLowerCase()}://music.163.com/song/media/outer/url?id=${neMatch[2]}.mp3`;
  }

  return u.replace(/^(https?):\/\//i, (_, scheme) => `${scheme.toLowerCase()}://`);
}

export function extractHostForDisplay(rawUrl) {
  try {
    const norm = normalizeAudioUrl(rawUrl);
    const parsed = new URL(norm);
    const host = String(parsed.hostname || '').toLowerCase().replace(/\.+$/, '');
    const prefix = parsed.protocol === 'http:' ? 'http://' : '';
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    return `${prefix}${host}${portSuffix}`;
  } catch (_) {
    return String(rawUrl || '未知地址').slice(0, 48);
  }
}
