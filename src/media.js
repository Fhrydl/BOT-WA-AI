const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const axios = require('axios');
const sharp = require('sharp');
const config = require('../config');
const store = require('./store');
const panel = require('./panel');

/**
 * Hitung ukuran file dalam bytes dan MB (tanpa batas maksimal)
 */
function checkFileSize(bufferOrLength) {
  const bytes = Buffer.isBuffer(bufferOrLength)
    ? bufferOrLength.length
    : Number(bufferOrLength || 0);
  const mb = bytes / (1024 * 1024);

  return {
    bytes,
    mb: Number(mb.toFixed(2)),
    isTooLarge: false
  };
}

/**
 * Sisipkan metadata EXIF watermark stiker WhatsApp (packname & author) ke buffer WebP
 * Tanpa dependensi npm tambahan.
 */
function addStickerExif(webpBuffer, packname = config.stickerPack, author = config.stickerAuthor) {
  try {
    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 12) return webpBuffer;
    if (webpBuffer.toString('ascii', 0, 4) !== 'RIFF' || webpBuffer.toString('ascii', 8, 12) !== 'WEBP') {
      return webpBuffer;
    }

    const meta = JSON.stringify({
      'sticker-pack-id': 'com.fhrydl.faibot',
      'sticker-pack-name': packname,
      'sticker-pack-publisher': author,
      emojis: ['🤖']
    });

    const exifHeader = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    const metaBuf = Buffer.from(meta, 'utf8');
    exifHeader.writeUInt32LE(metaBuf.length, 14);
    const exifPayload = Buffer.concat([exifHeader, metaBuf]);

    // Parsing semua chunk RIFF WebP yang ada
    const chunks = [];
    let offset = 12;
    let hasVp8x = false;

    while (offset + 8 <= webpBuffer.length) {
      const fourcc = webpBuffer.toString('ascii', offset, offset + 4);
      const size = webpBuffer.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      const dataEnd = dataStart + size;
      if (dataEnd > webpBuffer.length) break;

      const data = Buffer.from(webpBuffer.subarray(dataStart, dataEnd));
      if (fourcc !== 'EXIF') {
        if (fourcc === 'VP8X' && data.length >= 1) {
          hasVp8x = true;
          data[0] = data[0] | 0x08; // set flag EXIF
        }
        chunks.push({ fourcc, data });
      }
      offset = dataEnd + (size % 2);
    }

    // Jika sharp menghasilkan WebP sederhana tanpa VP8X, tambahkan header VP8X (512x512 + EXIF flag)
    if (!hasVp8x) {
      const vp8xData = Buffer.alloc(10, 0);
      vp8xData[0] = 0x18; // EXIF (0x08) | Alpha (0x10)
      const w = 511; // width - 1
      const h = 511; // height - 1
      vp8xData[4] = w & 0xff;
      vp8xData[5] = (w >> 8) & 0xff;
      vp8xData[6] = (w >> 16) & 0xff;
      vp8xData[7] = h & 0xff;
      vp8xData[8] = (h >> 8) & 0xff;
      vp8xData[9] = (h >> 16) & 0xff;
      chunks.unshift({ fourcc: 'VP8X', data: vp8xData });
    }

    chunks.push({ fourcc: 'EXIF', data: exifPayload });

    const chunkBuffers = [];
    for (const c of chunks) {
      const header = Buffer.alloc(8);
      header.write(c.fourcc, 0, 4, 'ascii');
      header.writeUInt32LE(c.data.length, 4);
      chunkBuffers.push(header, c.data);
      if (c.data.length % 2 === 1) chunkBuffers.push(Buffer.from([0x00]));
    }

    const body = Buffer.concat(chunkBuffers);
    const riffHeader = Buffer.alloc(12);
    riffHeader.write('RIFF', 0, 4, 'ascii');
    riffHeader.writeUInt32LE(body.length + 4, 4);
    riffHeader.write('WEBP', 8, 4, 'ascii');

    return Buffer.concat([riffHeader, body]);
  } catch (err) {
    panel.log('WARN', 'STICKER', `Gagal menyisipkan WM stiker: ${err.message}`);
    return webpBuffer;
  }
}

/**
 * Konversi Buffer gambar menjadi stiker WhatsApp WebP 512x512 dengan WM Fhrydl Bot
 */
async function imageBufferToSticker(imageBuffer) {

  const webp = await sharp(imageBuffer)
    .resize(512, 512, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    })
    .webp({ quality: 82 })
    .toBuffer();

  return addStickerExif(webp);
}

/**
 * Escape karakter khusus SVG
 */
function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Bungkus teks panjang menjadi beberapa baris agar rapi di stiker 512x512
 */
function wrapText(text, maxCharsPerLine = 14) {
  const words = text.trim().split(/\s+/);
  const lines = [];
  let current = '';

  for (const word of words) {
    if ((current + ' ' + word).trim().length <= maxCharsPerLine) {
      current = (current + ' ' + word).trim();
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 6);
}

/**
 * Generate stiker teks (Text-to-Sticker WebP 512x512) dengan WM Fhrydl Bot
 */
async function textToSticker(text) {
  const lines = wrapText(text, text.length > 40 ? 16 : 12);
  const fontSize = lines.length <= 2 ? 64 : lines.length <= 4 ? 50 : 40;
  const lineHeight = fontSize * 1.2;
  const startY = 256 - ((lines.length - 1) * lineHeight) / 2;

  const tspans = lines
    .map(
      (line, i) =>
        `<tspan x="256" y="${Math.round(startY + i * lineHeight)}" text-anchor="middle" dominant-baseline="middle">${escapeXml(line)}</tspan>`
    )
    .join('');

  const svg = `
  <svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
    <rect width="512" height="512" rx="48" fill="#111827"/>
    <text font-family="Arial, Helvetica, sans-serif" font-weight="800" font-size="${fontSize}" fill="#FFFFFF" stroke="#000000" stroke-width="4" paint-order="stroke">
      ${tspans}
    </text>
  </svg>`;

  const webp = await sharp(Buffer.from(svg))
    .webp({ quality: 88 })
    .toBuffer();

  return addStickerExif(webp);
}

/**
 * Generate stiker Brat Text (latar putih #FFFFFF, teks hitam lowercase, sedikit blur, WM Fhrydl Bot)
 */
async function bratToSticker(text) {
  const clean = String(text || '').trim().toLowerCase();
  if (!clean) throw new Error('Teks brat tidak boleh kosong.');

  const bgColor = '#FFFFFF';
  const len = clean.length;

  // Atur ukuran font & wrap karakter otomatis mengikuti panjang teks agar memenuhi kotak 512x512
  let fontSize = 84;
  let maxChars = 11;
  if (len <= 6) { fontSize = 118; maxChars = 8; }
  else if (len <= 14) { fontSize = 96; maxChars = 10; }
  else if (len <= 28) { fontSize = 78; maxChars = 12; }
  else if (len <= 55) { fontSize = 60; maxChars = 15; }
  else if (len <= 95) { fontSize = 48; maxChars = 19; }
  else { fontSize = 38; maxChars = 24; }

  const words = clean.split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    if ((current + ' ' + word).trim().length <= maxChars) {
      current = (current + ' ' + word).trim();
    } else {
      if (current) lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);

  const maxLines = 9;
  const finalLines = lines.slice(0, maxLines);
  const lineHeight = fontSize * 1.12;
  const totalHeight = finalLines.length * lineHeight;
  const startY = Math.max(48, Math.round((512 - totalHeight) / 2 + fontSize * 0.75));

  // Efek justify/block sederhana per baris untuk nuansa khas brat-text-generator
  const textElements = finalLines.map((line, i) => {
    const y = Math.round(startY + i * lineHeight);
    const isSingleWord = !line.includes(' ');
    const padX = 36;
    const useStretch = !isSingleWord && finalLines.length > 1 && line.length >= maxChars * 0.65;
    const stretchAttr = useStretch ? ` textLength="${512 - padX * 2}" lengthAdjust="spacing"` : '';
    const anchor = finalLines.length === 1 ? 'middle' : 'start';
    const x = finalLines.length === 1 ? 256 : padX;
    return `<text x="${x}" y="${y}" font-family="Arial Narrow, Arial, Helvetica, sans-serif" font-weight="500" font-size="${fontSize}" fill="#000000" text-anchor="${anchor}"${stretchAttr}>${escapeXml(line)}</text>`;
  }).join('');

  const svg = `
  <svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <filter id="bratBlur" x="-5%" y="-5%" width="110%" height="110%">
        <feGaussianBlur stdDeviation="1.2" />
      </filter>
    </defs>
    <rect width="512" height="512" fill="${bgColor}"/>
    <g filter="url(#bratBlur)">
      ${textElements}
    </g>
  </svg>`;

  const webp = await sharp(Buffer.from(svg))
    .blur(0.7)
    .webp({ quality: 86 })
    .toBuffer();

  return addStickerExif(webp);
}

/**
 * Generate gambar dari deskripsi teks menggunakan endpoint yang diset dari Panel (`set imgurl <URL>`) atau .env
 * Mendukung placeholder {prompt} (GET) atau endpoint OpenAI-compatible (POST {prompt, size}).
 */
async function generateImage(prompt) {
  const endpointTemplate = (store.state.imageGenUrl || process.env.IMAGE_GEN_URL || '').trim();
  const apiKey = (store.state.imageGenApiKey || process.env.IMAGE_GEN_API_KEY || '').trim();

  if (!endpointTemplate) {
    throw new Error('URL generate gambar belum diset. Ketik di panel: set imgurl <URL>');
  }

  panel.log('MEDIA', 'IMGGEN', `Membuat gambar untuk prompt: "${prompt.slice(0, 50)}"`);

  let buffer;
  if (endpointTemplate.includes('{prompt}')) {
    const seed = Math.floor(Math.random() * 999999);
    const url = endpointTemplate
      .replace('{prompt}', encodeURIComponent(prompt.trim()))
      .replace('{seed}', String(seed));

    const res = await axios.get(url, {
      responseType: 'arraybuffer',
      timeout: 45000,
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined
    });
    buffer = Buffer.from(res.data);
  } else {
    const res = await axios.post(
      endpointTemplate,
      { prompt: prompt.trim(), n: 1, size: '1024x1024', response_format: 'b64_json' },
      {
        timeout: 45000,
        headers: {
          'Content-Type': 'application/json',
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        }
      }
    );
    const b64 = res.data?.data?.[0]?.b64_json;
    const imgUrl = res.data?.data?.[0]?.url;
    if (b64) {
      buffer = Buffer.from(b64, 'base64');
    } else if (imgUrl) {
      const imgRes = await axios.get(imgUrl, { responseType: 'arraybuffer', timeout: 30000 });
      buffer = Buffer.from(imgRes.data);
    } else {
      throw new Error('Respons endpoint generate gambar tidak berisi gambar.');
    }
  }


  return buffer;
}

/**
 * Buka bungkusan pesan sekali lihat secara rekursif
 * (ephemeralMessage / documentWithCaptionMessage / viewOnceMessage / V2 / V2Extension
 * maupun flag langsung viewOnce: true pada imageMessage / videoMessage / ptvMessage / audioMessage)
 */
function unwrapViewOnceMessage(message, depth = 0) {
  if (!message || typeof message !== 'object' || depth > 6) return null;

  if (message.ephemeralMessage?.message) {
    return unwrapViewOnceMessage(message.ephemeralMessage.message, depth + 1);
  }
  if (message.documentWithCaptionMessage?.message) {
    return unwrapViewOnceMessage(message.documentWithCaptionMessage.message, depth + 1);
  }
  if (message.viewOnceMessage?.message) {
    return message.viewOnceMessage.message;
  }
  if (message.viewOnceMessageV2?.message) {
    return message.viewOnceMessageV2.message;
  }
  if (message.viewOnceMessageV2Extension?.message) {
    return message.viewOnceMessageV2Extension.message;
  }
  if (message.imageMessage?.viewOnce) return { imageMessage: message.imageMessage };
  if (message.videoMessage?.viewOnce) return { videoMessage: message.videoMessage };
  if (message.ptvMessage?.viewOnce) return { videoMessage: message.ptvMessage };
  if (message.audioMessage?.viewOnce) return { audioMessage: message.audioMessage };

  return null;
}


/**
 * Jalankan ffmpeg dengan argumen aman
 */
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => {
      if (err.code === 'ENOENT') {
        reject(new Error('ffmpeg belum terpasang di server. Install ffmpeg di panel/container untuk fitur stiker video & audio.'));
      } else {
        reject(err);
      }
    });
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg gagal (code ${code}): ${stderr.slice(-180).trim()}`));
    });
  });
}

/**
 * Konversi Buffer video menjadi stiker animasi WhatsApp WebP 512x512 (maks 8 detik) dengan WM Fhrydl Bot
 */
async function videoBufferToSticker(videoBuffer) {
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inPath = path.join(os.tmpdir(), `faibot_in_${id}.mp4`);
  const outPath = path.join(os.tmpdir(), `faibot_out_${id}.webp`);
  try {
    fs.writeFileSync(inPath, videoBuffer);
    await runFfmpeg([
      '-y',
      '-i', inPath,
      '-t', '8',
      '-vf', 'fps=10,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba',
      '-vcodec', 'libwebp',
      '-lossless', '0',
      '-compression_level', '4',
      '-q:v', '55',
      '-loop', '0',
      '-an',
      '-vsync', '0',
      outPath
    ]);
    const webp = fs.readFileSync(outPath);
    return addStickerExif(webp);
  } finally {
    try { fs.unlinkSync(inPath); } catch {}
    try { fs.unlinkSync(outPath); } catch {}
  }
}

/**
 * Ekstrak audio/lagu dari Buffer video ke MP3 (fallback ke OGG Opus jika libmp3lame tidak tersedia)
 */
async function extractAudioFromVideo(videoBuffer) {
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const inPath = path.join(os.tmpdir(), `faibot_ain_${id}.mp4`);
  const mp3Path = path.join(os.tmpdir(), `faibot_aout_${id}.mp3`);
  const oggPath = path.join(os.tmpdir(), `faibot_aout_${id}.ogg`);
  try {
    fs.writeFileSync(inPath, videoBuffer);
    try {
      await runFfmpeg([
        '-y',
        '-i', inPath,
        '-vn',
        '-acodec', 'libmp3lame',
        '-b:a', '128k',
        mp3Path
      ]);
      return { buffer: fs.readFileSync(mp3Path), mimetype: 'audio/mpeg', ext: 'mp3' };
    } catch (mp3Err) {
      if (String(mp3Err.message).includes('ENOENT') || String(mp3Err.message).includes('belum terpasang')) {
        throw mp3Err;
      }
      await runFfmpeg([
        '-y',
        '-i', inPath,
        '-vn',
        '-c:a', 'libopus',
        '-b:a', '64k',
        oggPath
      ]);
      return { buffer: fs.readFileSync(oggPath), mimetype: 'audio/ogg; codecs=opus', ext: 'ogg' };
    }
  } finally {
    try { fs.unlinkSync(inPath); } catch {}
    try { fs.unlinkSync(mp3Path); } catch {}
    try { fs.unlinkSync(oggPath); } catch {}
  }
}

module.exports = {
  checkFileSize,
  imageBufferToSticker,
  videoBufferToSticker,
  extractAudioFromVideo,
  textToSticker,
  bratToSticker,
  generateImage,
  unwrapViewOnceMessage
};
