/**
 * @module src/security/audio-content-validator
 * @layer Security (Layer 2A)
 * @responsibility 音频 MIME 清洗、流式字节配额截断读取器、二进制音频容器魔数与帧同步字严格校验器
 * @dependencies (none)
 * @publicExports safeImportedMime, REJECTED_NON_AUDIO_MIME_RE, looksLikeValidAudioArrayBuffer, looksLikeValidBase64AudioPayload, readResponseArrayBufferWithCap, extractId3StrippedAudioBuffer, sniffTrueAudioMimeFromBuffer
 */

export const REJECTED_NON_AUDIO_MIME_RE = /^(?:text\/|image\/|application\/(?:json|ld\+json|javascript|x-javascript|ecmascript|xml|xhtml\+xml|rss\+xml|atom\+xml|pdf|zip|x-zip-compressed|x-rar-compressed|x-7z-compressed|x-tar|gzip|x-msdownload|x-executable|wasm))/i;

export function safeImportedMime(mime) {
  const value = String(mime || 'audio/mpeg').toLowerCase().split(';')[0].trim();
  return /^(audio\/(mpeg|mp3|wav|x-wav|ogg|opus|flac|aac|mp4|webm|x-m4a)|application\/octet-stream)$/.test(value)
    ? value
    : 'audio/mpeg';
}

/**
 * 流式限量读取 HTTP 响应二进制，一旦累计字节超出 maxBytes 立即取消底层流，防止超大响应打爆移动端内存
 */
export async function readResponseArrayBufferWithCap(resp, maxBytes, onBytesProgress = null, streamOpts = null) {
  const reportBytes = typeof onBytesProgress === 'function' ? onBytesProgress : null;
  const idleTimeoutMs = streamOpts && Number(streamOpts.idleTimeoutMs) > 0 ? Number(streamOpts.idleTimeoutMs) : 0;
  if (resp && resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        let step;
        if (idleTimeoutMs > 0) {
          let idleTimer = null;
          try {
            step = await Promise.race([
              reader.read(),
              new Promise((_, reject) => {
                idleTimer = setTimeout(() => {
                  const stallErr = new Error('stream_idle_timeout');
                  stallErr.isTimeout = true;
                  try { reader.cancel('stream_idle_timeout'); } catch (_) {}
                  reject(stallErr);
                }, idleTimeoutMs);
              })
            ]);
          } finally {
            if (idleTimer) clearTimeout(idleTimer);
          }
        } else {
          step = await reader.read();
        }
        if (!step || step.done) break;
        const val = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value);
        total += val.byteLength;
        if (maxBytes && total > maxBytes) {
          try { await reader.cancel('too_large'); } catch (_) {}
          throw new Error('too_large');
        }
        chunks.push(val);
        if (reportBytes) {
          try { reportBytes(total); } catch (_) {}
        }
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    const merged = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      merged.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    return merged.buffer;
  }
  const ab = await resp.arrayBuffer();
  if (ab && maxBytes && ab.byteLength > maxBytes) {
    throw new Error('too_large');
  }
  if (ab && reportBytes) {
    try { reportBytes(ab.byteLength); } catch (_) {}
  }
  return ab;
}

/**
 * 严格的二进制音频文件头与帧同步字校验器：
 * 显式拦截 HTML/XML/JSON 文本、PNG/JPEG/GIF/WebP/AVIF/BMP 图片、PDF 文档、ZIP/RAR/7z/GZIP 压缩包、PE/ELF 可执行文件，
 * 并正向匹配 ID3v2 / OggS / RIFF-WAVE / AIFF / fLaC / ISO-BMFF(M4A/AAC) / WebM / MP3-ADTS 同步帧。
 */
export function looksLikeValidAudioArrayBuffer(ab) {
  if (!ab || ab.byteLength < 128) return false;
  const scanLen = Math.min(4096, ab.byteLength);
  const u8 = new Uint8Array(ab, 0, scanLen);

  // 1. 剥离可选 UTF-8 BOM 与前导 ASCII 空白，拦截 HTML/XML/SVG/JSON 伪装响应
  let firstNonWs = 0;
  if (u8.length >= 3 && u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) {
    firstNonWs = 3;
  }
  while (
    firstNonWs < Math.min(128, u8.length) &&
    (u8[firstNonWs] === 0x20 || u8[firstNonWs] === 0x09 || u8[firstNonWs] === 0x0A || u8[firstNonWs] === 0x0D)
  ) {
    firstNonWs++;
  }
  if (firstNonWs < u8.length) {
    const ch = u8[firstNonWs];
    if (ch === 0x3C /* '<' */ || ch === 0x7B /* '{' */ || ch === 0x5B /* '[' */) {
      return false;
    }
  }

  // 2. 显式拒绝常见非音频二进制载荷
  if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) return false; // PNG
  if (u8[0] === 0xFF && u8[1] === 0xD8 && u8[2] === 0xFF) return false;                   // JPEG
  if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) return false; // GIF
  if (u8[0] === 0x25 && u8[1] === 0x50 && u8[2] === 0x44 && u8[3] === 0x46) return false; // %PDF
  if (u8[0] === 0x50 && u8[1] === 0x4B && (u8[2] === 0x03 || u8[2] === 0x05 || u8[2] === 0x07)) return false; // ZIP/APK/DOCX
  if (u8[0] === 0x52 && u8[1] === 0x61 && u8[2] === 0x72 && u8[3] === 0x21) return false; // RAR
  if (u8[0] === 0x37 && u8[1] === 0x7A && u8[2] === 0xBC && u8[3] === 0xAF) return false; // 7z
  if (u8[0] === 0x1F && u8[1] === 0x8B) return false;                                     // GZIP
  if (u8[0] === 0x4D && u8[1] === 0x5A) return false;                                     // PE / EXE / DLL ('MZ')
  if (u8[0] === 0x7F && u8[1] === 0x45 && u8[2] === 0x4C && u8[3] === 0x46) return false; // ELF
  if (u8[0] === 0x42 && u8[1] === 0x4D) return false;                                     // BMP

  // 3. 正向匹配标准音频容器魔数
  // 3.1 ID3v2 ('ID3')
  if (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) return true;
  // 3.2 Ogg Vorbis / Opus / FLAC ('OggS')
  if (u8[0] === 0x4F && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53) return true;
  // 3.3 RIFF WAVE ('RIFF....WAVE' — 拒绝 RIFF....WEBP 与 RIFF....AVI)
  if (u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) {
    return u8.length >= 12 && u8[8] === 0x57 && u8[9] === 0x41 && u8[10] === 0x56 && u8[11] === 0x45;
  }
  // 3.4 AIFF / AIFC ('FORM....AIF')
  if (u8[0] === 0x46 && u8[1] === 0x4F && u8[2] === 0x52 && u8[3] === 0x4D) {
    return u8.length >= 12 && u8[8] === 0x41 && u8[9] === 0x49 && u8[10] === 0x46;
  }
  // 3.5 原生 FLAC ('fLaC')
  if (u8[0] === 0x66 && u8[1] === 0x4C && u8[2] === 0x61 && u8[3] === 0x43) return true;
  // 3.6 ISO BMFF M4A / AAC / MP4 ('....ftyp'，拒绝 AVIF/HEIC 图像品牌)
  if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
    const brand = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]).toLowerCase();
    if (brand === 'avif' || brand === 'avis' || brand === 'heic' || brand === 'heix' || brand === 'mif1') {
      return false;
    }
    return true;
  }
  // 3.7 WebM / Matroska (0x1A 0x45 0xDF 0xA3)
  if (u8[0] === 0x1A && u8[1] === 0x45 && u8[2] === 0xDF && u8[3] === 0xA3) return true;

  // 3.8 无标签裸 MP3 / MPEG 帧或 AAC ADTS 同步字（允许最多 2KB 前导零字节填充）
  let z = 0;
  while (z < Math.min(2048, u8.length - 4) && u8[z] === 0x00) z++;
  for (let pos = z; pos < Math.min(z + 512, u8.length - 3); pos++) {
    if (u8[pos] === 0xFF && (u8[pos + 1] & 0xE0) === 0xE0) {
      const versionBits = (u8[pos + 1] >> 3) & 0x03;
      const layerBits = (u8[pos + 1] >> 1) & 0x03;
      const bitrateIdx = (u8[pos + 2] >> 4) & 0x0F;
      if (versionBits !== 0x01 && bitrateIdx !== 0x0F && (layerBits !== 0x00 || (u8[pos + 1] & 0xF6) === 0xF0)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 轻量级内嵌 Base64 音频头魔数校验器（仅解码前 5464 个 Base64 字符 = 4098 字节头部切片）：
 * 在随卡解包、音乐包恢复与写入酒馆 user/files/ 之前拦截伪装成 Base64 音频的 HTML/脚本/图片/可执行文件或损坏文本，
 * 既避免整曲重复解码占内存，又杜绝假音频落盘。
 */
export function looksLikeValidBase64AudioPayload(rawB64) {
  if (typeof rawB64 !== 'string') return false;
  let clean = rawB64.trim();
  const commaIdx = clean.indexOf(',');
  if (commaIdx >= 0 && /^data:/i.test(clean.slice(0, commaIdx))) {
    const headerMeta = clean.slice(5, commaIdx).split(';')[0].trim().toLowerCase();
    if (headerMeta && REJECTED_NON_AUDIO_MIME_RE.test(headerMeta)) return false;
    clean = clean.slice(commaIdx + 1).trim();
  }
  if (/\s/.test(clean.slice(0, 6000))) {
    clean = clean.replace(/\s+/g, '');
  }
  const approxBytes = Math.floor((clean.replace(/=+$/, '').length * 3) / 4);
  if (approxBytes < 128) return false;

  const sampleCharsLen = Math.min(clean.length, 5464);
  const alignedLen = sampleCharsLen - (sampleCharsLen % 4);
  if (alignedLen < 172) return false;
  const sliceB64 = clean.slice(0, alignedLen);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(sliceB64)) return false;

  let bytes = null;
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(sliceB64, 'base64');
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } else if (typeof atob === 'function') {
    const bin = atob(sliceB64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  }
  if (!bytes || bytes.byteLength < 128) return false;
  const exactAb = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : bytes.slice().buffer;
  return looksLikeValidAudioArrayBuffer(exactAb);
}

/**
 * 剥离可能导致 Edge / WebKit WebAudio `decodeAudioData` 报 EncodingError 的非标/损坏 ID3v2 标签头或前导零填充字节，
 * 定位纯净音频帧起始切片以供二次解码重试。
 */
export function extractId3StrippedAudioBuffer(ab) {
  if (!ab || ab.byteLength < 160) return null;
  const u8 = new Uint8Array(ab);
  let offset = 0;

  // 支持剥离单层或重复堆叠的 ID3v2 头部
  let guard = 0;
  while (
    guard < 4 &&
    offset + 10 < u8.length &&
    u8[offset] === 0x49 &&
    u8[offset + 1] === 0x44 &&
    u8[offset + 2] === 0x33 &&
    u8[offset + 3] < 0xFF &&
    u8[offset + 4] < 0xFF
  ) {
    const flags = u8[offset + 5];
    const b6 = u8[offset + 6];
    const b7 = u8[offset + 7];
    const b8 = u8[offset + 8];
    const b9 = u8[offset + 9];
    if ((b6 | b7 | b8 | b9) & 0x80) break;
    const tagBodySize = ((b6 & 0x7F) << 21) | ((b7 & 0x7F) << 14) | ((b8 & 0x7F) << 7) | (b9 & 0x7F);
    const footerSize = flags & 0x10 ? 10 : 0;
    const nextOffset = offset + 10 + tagBodySize + footerSize;
    if (nextOffset <= offset || nextOffset >= u8.length - 64) break;
    offset = nextOffset;
    guard++;
  }

  if (guard === 0) {
    return null;
  }

  // 跳过 ID3 尾部残余的 0x00 填充字节，但保留 ISO-BMFF (....ftyp) 的 4 字节大端长度头
  const maxZeroSkip = Math.min(u8.length - 64, offset + 4096);
  while (offset < maxZeroSkip && u8[offset] === 0x00) {
    if (
      offset + 8 <= u8.length &&
      u8[offset + 4] === 0x66 &&
      u8[offset + 5] === 0x74 &&
      u8[offset + 6] === 0x79 &&
      u8[offset + 7] === 0x70
    ) {
      break;
    }
    offset++;
  }

  if (offset > 0 && offset < u8.length - 128) {
    return ab.slice(offset);
  }
  return null;
}

/**
 * 根据二进制魔数嗅探真实音频容器 MIME（解决扩展名为 .mp3 但实际编码容器为 M4A/MP4/AAC/FLAC/OGG/WAV 时 Edge 解码器拒播的问题）
 */
export function sniffTrueAudioMimeFromBuffer(ab, fallbackMime = 'audio/mpeg') {
  if (!ab || ab.byteLength < 16) return safeImportedMime(fallbackMime);
  const stripped = extractId3StrippedAudioBuffer(ab);
  const target = stripped || ab;
  const u8 = new Uint8Array(target, 0, Math.min(64, target.byteLength));

  if (u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
      u8[8] === 0x57 && u8[9] === 0x41 && u8[10] === 0x56 && u8[11] === 0x45) {
    return 'audio/wav';
  }
  if (u8.length >= 4 && u8[0] === 0x4F && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53) {
    return 'audio/ogg';
  }
  if (u8.length >= 4 && u8[0] === 0x66 && u8[1] === 0x4C && u8[2] === 0x61 && u8[3] === 0x43) {
    return 'audio/flac';
  }
  if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
    return 'audio/mp4';
  }
  if (u8.length >= 4 && u8[0] === 0x1A && u8[1] === 0x45 && u8[2] === 0xDF && u8[3] === 0xA3) {
    return 'audio/webm';
  }
  if (u8.length >= 2 && u8[0] === 0xFF && (u8[1] & 0xF6) === 0xF0) {
    return 'audio/aac';
  }
  if (u8.length >= 3 && u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) {
    return 'audio/mpeg';
  }
  if (u8.length >= 2 && u8[0] === 0xFF && (u8[1] & 0xE0) === 0xE0) {
    return 'audio/mpeg';
  }
  return safeImportedMime(fallbackMime);
}
