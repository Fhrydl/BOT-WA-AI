const readline = require('readline');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const chalk = require('chalk');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const config = require('./config');
const store = require('./src/store');
const ai = require('./src/ai');
const media = require('./src/media');
const intent = require('./src/intent');
const panel = require('./src/panel');
const web = require('./src/web');
const jadibot = require('./src/jadibot');
const { handleOwnerCommand } = require('./src/commands');

let activeSock = null;
let isStarting = false;
let cliInitialized = false;
let bannerShown = false;
let reconnectTimer = null;
let reconnectAttempts = 0;

// Cegah crash/restart otomatis panel akibat error Promise atau exception sementara
process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  panel.log('WARN', 'GUARD', `Unhandled rejection ditahan: ${msg.slice(0, 120)}`);
});

process.on('uncaughtException', (err) => {
  const msg = err?.message || String(err);
  panel.log('ERR', 'GUARD', `Uncaught exception ditahan: ${msg.slice(0, 120)}`);
});

// Redam spam log libsignal (MessageCounterError / duplicate key retry) agar console panel tetap rapi
const NOISE_PATTERNS = [
  'Failed to decrypt message with any known session',
  'Session error:MessageCounterError',
  'Key used already or never filled',
  'Closing stale open session',
  'Bad MAC'
];
for (const method of ['log', 'error', 'warn']) {
  const orig = console[method].bind(console);
  console[method] = (...args) => {
    const text = args.map((a) => (typeof a === 'string' ? a : a?.message || '')).join(' ');
    if (NOISE_PATTERNS.some((p) => text.includes(p))) return;
    orig(...args);
  };
}

/**
 * Buka bungkusan pesan ephemeralMessage (Pesan Sementara) / documentWithCaptionMessage
 */
function unwrapContainer(message) {
  let m = message;
  if (!m) return null;
  if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
  if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
  return m;
}

/**
 * Ambil teks utama dari berbagai tipe pesan Baileys (termasuk pesan sementara di grup)
 */
function extractText(message) {
  const m = unwrapContainer(message);
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

/**
 * Cek apakah pesan berasal dari private chat (bukan grup / status / newsletter)
 */
function isPrivateChat(jid) {
  if (!jid) return false;
  if (jid.endsWith('@g.us')) return false;
  if (jid === 'status@broadcast') return false;
  if (jid.endsWith('@newsletter')) return false;
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid');
}

/**
 * Helper kirim pesan yang otomatis mencatat ID pesan bot
 * (supaya bot tahu ini dikirim bot, bukan ketikan manual owner)
 */
async function sendBotMessage(sock, jid, content, options = {}) {
  const sent = await sock.sendMessage(jid, content, options);
  if (sent?.key?.id) store.markBotSent(sent.key.id);
  return sent;
}

/**
 * Edit pesan "sedang berpikir", otomatis fallback kirim pesan baru jika edit gagal
 * (umum terjadi di self-chat / versi WhatsApp tertentu)
 */
async function sendOrEdit(sock, jid, thinkingMsg, text, quoteOpt = {}) {
  if (thinkingMsg?.key?.id) {
    try {
      return await sendBotMessage(sock, jid, { text, edit: thinkingMsg.key });
    } catch (editErr) {
      panel.log('WARN', 'EDIT', `Edit pesan gagal, kirim pesan baru: ${editErr.message}`);
    }
  }
  try {
    return await sendBotMessage(sock, jid, { text }, quoteOpt);
  } catch {
    return await sendBotMessage(sock, jid, { text });
  }
}

/**
 * Dapatkan JID pribadi Owner / Bot (untuk kirim langsung view-once & laporan pribadi)
 */
function getOwnerJid(sock) {
  const selfNum = sock.user?.id
    ? sock.user.id.split(':')[0].split('@')[0]
    : store.normalizeNumber(store.state.ownerNumber || config.ownerNumber);
  return `${selfNum}@s.whatsapp.net`;
}

/**
 * Cek apakah JID adalah nomor Owner / Self-Chat (termasuk format @lid multi-device)
 */
function isOwnerOrSelfJid(sock, jid, subMeta = null) {
  if (!jid) return false;
  const cleanId = jid.split('@')[0].split(':')[0];
  const normId = store.normalizeNumber(cleanId);
  const aliases = store.resolveAliases(jid);

  const rawCandidates = [
    sock.user?.id?.split('@')[0]?.split(':')[0],
    sock.user?.lid?.split('@')[0]?.split(':')[0],
    store.normalizeNumber(sock.user?.id),
    store.normalizeNumber(sock.user?.lid),
    subMeta?.phone ? store.normalizeNumber(subMeta.phone) : '',
    ...(subMeta ? [] : [
      store.normalizeNumber(store.state.ownerNumber),
      store.normalizeNumber(store.state.botNumber),
      store.normalizeNumber(config.ownerNumber),
      store.normalizeNumber(config.botNumber)
    ])
  ].filter(Boolean);

  const candidates = new Set(rawCandidates);
  for (const c of rawCandidates) {
    for (const a of store.resolveAliases(c)) candidates.add(a);
  }

  return candidates.has(cleanId) || candidates.has(normId) || aliases.some((a) => candidates.has(a));
}

/**
 * Dapatkan JID tujuan untuk kirim ulang Anti Delete
 */
function getResendJid(sock, originJid) {
  if (store.state.resendTarget === 'chat') return originJid;
  return getOwnerJid(sock);
}

/**
 * Download media tanpa batas ukuran file
 */
async function safeDownloadMedia(sock, msg, logger) {
  const buffer = await downloadMediaMessage(
    msg,
    'buffer',
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );
  const size = media.checkFileSize(buffer);
  return { buffer, size };
}

const groupNameCache = new Map();
async function getGroupName(sock, groupJid) {
  if (!groupJid || !groupJid.endsWith('@g.us')) return '';
  if (groupNameCache.has(groupJid)) return groupNameCache.get(groupJid);
  try {
    const meta = await sock.groupMetadata(groupJid);
    const name = meta?.subject || groupJid.split('@')[0];
    groupNameCache.set(groupJid, name);
    return name;
  } catch {
    return groupJid.split('@')[0];
  }
}

const savedViewOnceIds = new Set();

/**
 * Handler Anti View-Once: SELALU kirim langsung ke owner (bukan ke pengirim/grup)
 * Berlaku untuk chat pribadi DAN grup, mendukung foto, video, video note, dan voice note.
 */
async function handleViewOnce(sock, msg, jid, pushName, logger) {
  if (!store.state.antiViewOnce) return false;
  const msgId = msg?.key?.id;
  if (msgId && savedViewOnceIds.has(msgId)) return true;

  const inner = media.unwrapViewOnceMessage(msg.message);
  if (!inner) return false;

  const vidObj = inner.videoMessage || inner.ptvMessage;
  const isImg = Boolean(inner.imageMessage);
  const isVid = Boolean(vidObj);
  const isAud = Boolean(inner.audioMessage);
  if (!isImg && !isVid && !isAud) return false;

  const ownerJid = getOwnerJid(sock);
  const isGroup = jid.endsWith('@g.us');
  const senderJid = isGroup ? (msg.key.participant || jid) : jid;
  const senderNum = senderJid.split('@')[0].split(':')[0];
  const senderLabel = pushName ? `${pushName} (+${senderNum})` : `+${senderNum}`;
  const groupLine = isGroup ? `\n• Grup : ${await getGroupName(sock, jid)}` : '';
  const mediaType = isImg ? 'FOTO' : isVid ? 'VIDEO' : 'VOICE NOTE';

  try {
    const normalizedInner = isVid && inner.ptvMessage && !inner.videoMessage
      ? { videoMessage: inner.ptvMessage }
      : inner;
    const fakeMsg = { ...msg, message: normalizedInner };
    let dl;
    try {
      dl = await safeDownloadMedia(sock, fakeMsg, logger);
    } catch {
      dl = await safeDownloadMedia(sock, msg, logger);
    }
    const { buffer, size } = dl;
    if (!buffer || buffer.length === 0) {
      throw new Error('Buffer media kosong dari server WhatsApp.');
    }

    const timeStr = panel.timestamp();
    const rawCaption = inner.imageMessage?.caption || vidObj?.caption || '';
    const caption =
      `*${mediaType} SEKALI LIHAT — ${config.botName}*\n` +
      `• Dari : ${senderLabel}${groupLine}\n` +
      `• Waktu : ${timeStr}\n` +
      `• Ukuran : ${size.mb} MB` +
      (rawCaption ? `\n• Caption : ${rawCaption}` : '');

    if (isImg) {
      await sendBotMessage(sock, ownerJid, {
        image: buffer,
        mimetype: inner.imageMessage?.mimetype || 'image/jpeg',
        caption
      });
    } else if (isVid) {
      await sendBotMessage(sock, ownerJid, {
        video: buffer,
        mimetype: vidObj?.mimetype || 'video/mp4',
        gifPlayback: Boolean(vidObj?.gifPlayback),
        caption
      });
    } else if (isAud) {
      await sendBotMessage(sock, ownerJid, { text: caption });
      await sendBotMessage(sock, ownerJid, {
        audio: buffer,
        mimetype: inner.audioMessage.mimetype || 'audio/ogg; codecs=opus',
        ptt: Boolean(inner.audioMessage.ptt)
      });
    }

    if (msgId) {
      savedViewOnceIds.add(msgId);
      if (savedViewOnceIds.size > 500) {
        const first = savedViewOnceIds.values().next().value;
        savedViewOnceIds.delete(first);
      }
    }
    store.stats.viewOnceSaved += 1;
    panel.log('SEC', 'VIEWONCE', `${mediaType} sekali lihat${isGroup ? ' (GRUP)' : ''} dari ${senderLabel} (${size.mb} MB) dikirim ke OWNER`);
    return true;
  } catch (err) {
    panel.log('WARN', 'VIEWONCE', `Gagal simpan ${mediaType} sekali lihat dari ${senderLabel}: ${err.message}`);
    return false;
  }
}

const sentRevokeIds = new Set();

/**
 * Handler Anti Delete: SELALU kirim pesan/media yang dihapus ke owner (chat pribadi & grup)
 */
async function handleRevoke(sock, msg, logger, forcedDeletedId = null) {
  if (!store.state.antiDelete) return;
  const proto = msg?.message?.protocolMessage;
  const deletedId = forcedDeletedId || (proto && proto.type === 0 ? proto.key?.id : null);
  if (!deletedId || store.isBotSent(deletedId)) return;
  if (sentRevokeIds.has(deletedId)) return;

  const cached = store.getCachedMessage(deletedId);
  if (!cached) {
    const who = (msg?.key?.participant || msg?.key?.remoteJid || 'unknown').split('@')[0];
    panel.log('WARN', 'ANTIDEL', `Pesan terhapus dari ${who} terdeteksi, tapi tidak ada di cache (dikirim sebelum bot aktif / gagal terdekripsi).`);
    return;
  }
  sentRevokeIds.add(deletedId);
  if (sentRevokeIds.size > 500) {
    const first = sentRevokeIds.values().next().value;
    sentRevokeIds.delete(first);
  }

  const targetJid = getOwnerJid(sock);
  const isGroup = cached.jid?.endsWith('@g.us');
  const senderNum = (cached.sender || cached.jid).split('@')[0].split(':')[0];
  const senderLabel = cached.pushName ? `${cached.pushName} (+${senderNum})` : `+${senderNum}`;
  const groupLine = isGroup ? `\n• Grup : ${await getGroupName(sock, cached.jid)}` : '';
  const header =
    `*ANTI DELETE — ${config.botName}*\n` +
    `• Dari : ${senderLabel}${groupLine}\n` +
    `• Waktu Hapus : ${panel.timestamp()}`;

  try {
    const m = unwrapContainer(cached.msg.message);
    if (m?.imageMessage || m?.videoMessage || m?.stickerMessage || m?.audioMessage) {
      const unwrappedMsg = { ...cached.msg, message: m };
      const { buffer, size } = await safeDownloadMedia(sock, unwrappedMsg, logger);
      const caption = `${header}\n• Ukuran : ${size.mb} MB${cached.text ? `\n• Caption : ${cached.text}` : ''}`;

      if (m.imageMessage) {
        await sendBotMessage(sock, targetJid, { image: buffer, caption });
      } else if (m.videoMessage) {
        await sendBotMessage(sock, targetJid, { video: buffer, caption });
      } else if (m.stickerMessage) {
        await sendBotMessage(sock, targetJid, { text: header });
        await sendBotMessage(sock, targetJid, { sticker: buffer });
      } else if (m.audioMessage) {
        await sendBotMessage(sock, targetJid, { text: header });
        await sendBotMessage(sock, targetJid, {
          audio: buffer,
          mimetype: m.audioMessage.mimetype || 'audio/ogg; codecs=opus'
        });
      }
    } else if (cached.text) {
      await sendBotMessage(sock, targetJid, {
        text: `${header}\n• Pesan : ${cached.text}`
      });
    } else {
      return;
    }

    store.stats.deletedSaved += 1;
    panel.log('SEC', 'ANTIDEL', `Pesan terhapus dari ${senderNum} berhasil dikirim ulang`);
  } catch (err) {
    panel.log('WARN', 'ANTIDEL', `Gagal kirim media terhapus: ${err.message} — mengirim teks/info cadangan.`);
    try {
      await sendBotMessage(sock, targetJid, {
        text: `${header}\n• Pesan : ${cached.text || '(media tidak bisa diunduh ulang)'}`
      });
      store.stats.deletedSaved += 1;
    } catch {}
  }
}

/**
 * Interactive CLI commands untuk Panel (Pterodactyl / Terminal)
 */
function setupPanelCLI() {
  if (cliInitialized) return;
  cliInitialized = true;

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY)
  });

  rl.on('line', async (line) => {
    const rawLine = line.trim();
    if (!rawLine) return;
    const parts = rawLine.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const argKey = (parts[1] || '').toLowerCase();
    const argVal = parts.slice(2).join(' ').trim();

    const maskKey = (k) => {
      if (!k) return '(belum diisi)';
      if (k.length <= 10) return '****';
      return `${k.slice(0, 6)}...${k.slice(-4)}`;
    };

    switch (cmd) {
      case 'help':
      case 'menu':
        panel.printBox('PANEL COMMANDS', [
          'status          - Tampilkan status lengkap bot',
          'config          - Tampilkan semua setting (pengganti .env)',
          'set <key> <val> - Ubah setting langsung dari panel',
          'aioff <08xxx>   - Matikan AI untuk nomor tertentu',
          'aion <08xxx>    - Aktifkan AI untuk nomor tertentu',
          'listaionaioff   - Lihat daftar nomor AI-Off',
          'models          - Tampilkan semua model dari API key',
          'refresh         - Muat ulang daftar model dari API key',
          'on / off        - Aktifkan / nonaktifkan auto-reply AI',
          'clear           - Bersihkan semua riwayat percakapan',
          'resume          - Hapus semua jeda 10 menit owner',
          'restart         - Restart bot'
        ]);
        break;

      case 'config':
      case 'env':
        panel.printBox('SETTING FAIBOT (PENGGANTI .ENV)', [
          `apikey   : ${maskKey(store.state.groqApiKey || config.groqApiKey)}`,
          `baseurl  : ${store.state.groqBaseUrl || config.groqBaseUrl}`,
          `number   : ${store.state.botNumber || config.botNumber}`,
          `owner    : ${store.state.ownerNumber || config.ownerNumber}`,
          `login    : ${(store.state.loginMethod || config.loginMethod).toUpperCase()}`,
          `prefix   : ${store.state.ownerPrefix || config.ownerPrefix}`,
          `jeda     : ${store.state.ownerPauseMinutes} menit`,
          `think    : ${store.state.thinkingDelaySec || 0} detik`,
          `viewonce : ${store.state.antiViewOnce ? 'ON' : 'OFF'} (selalu kirim ke owner)`,
          `antidel  : ${store.state.antiDelete ? 'ON' : 'OFF'} (target: ${store.state.resendTarget.toUpperCase()})`,
          `aioff    : ${store.state.blacklist.length} nomor`,
          `imgurl   : ${store.state.imageGenUrl || '(belum diisi)'}`,
          `imgkey   : ${maskKey(store.state.imageGenApiKey)}`,
          '',
          'Ubah setting: set <nama> <nilai>  |  Contoh: set apikey gsk_...'
        ]);
        break;

      case 'set': {
        if (!argKey || !argVal) {
          panel.log('WARN', 'PANEL', 'Format: set <apikey|baseurl|number|owner|login|prefix|jeda|think|target|viewonce|antidel|imgurl|imgkey> <nilai>');
          break;
        }
        switch (argKey) {
          case 'apikey':
            store.state.groqApiKey = argVal;
            store.saveState();
            panel.log('OK', 'CONFIG', `API key disimpan (${maskKey(argVal)}). Memuat ulang daftar model...`);
            await ai.fetchModels();
            break;
          case 'baseurl':
            store.state.groqBaseUrl = argVal;
            store.saveState();
            panel.log('OK', 'CONFIG', `Base URL disimpan: ${argVal}`);
            break;
          case 'number':
            store.state.botNumber = argVal.replace(/\D/g, '');
            store.saveState();
            panel.log('OK', 'CONFIG', `Nomor bot disimpan: ${store.state.botNumber} (restart untuk efek pairing baru)`);
            break;
          case 'owner':
            store.state.ownerNumber = argVal.replace(/\D/g, '');
            store.saveState();
            panel.log('OK', 'CONFIG', `Nomor owner disimpan: ${store.state.ownerNumber}`);
            break;
          case 'login':
            if (argVal.toLowerCase() !== 'pairing' && argVal.toLowerCase() !== 'qr') {
              panel.log('WARN', 'CONFIG', 'Pilih nilai login: pairing atau qr');
              break;
            }
            store.state.loginMethod = argVal.toLowerCase();
            store.saveState();
            panel.log('OK', 'CONFIG', `Login method diubah ke: ${store.state.loginMethod.toUpperCase()} (restart bot untuk menerapkan)`);
            break;
          case 'prefix':
            store.state.ownerPrefix = argVal;
            store.saveState();
            panel.log('OK', 'CONFIG', `Prefix kontrol owner diubah ke: ${argVal}`);
            break;
          case 'jeda': {
            const m = parseInt(argVal, 10);
            if (!m || m < 1) {
              panel.log('WARN', 'CONFIG', 'Masukkan angka menit >= 1');
              break;
            }
            store.state.ownerPauseMinutes = m;
            store.saveState();
            panel.log('OK', 'CONFIG', `Jeda otomatis owner diubah menjadi ${m} menit`);
            break;
          }
          case 'think':
          case 'thinking': {
            const s = Number(argVal);
            if (isNaN(s) || s < 0 || s > 60) {
              panel.log('WARN', 'CONFIG', 'Masukkan angka detik antara 0 - 60');
              break;
            }
            store.state.thinkingDelaySec = s;
            store.saveState();
            panel.log('OK', 'CONFIG', s === 0 ? 'Timer berpikir diset 0 detik (instan)' : `Timer berpikir diubah menjadi ${s} detik`);
            break;
          }
          case 'target':
            if (argVal.toLowerCase() !== 'self' && argVal.toLowerCase() !== 'chat') {
              panel.log('WARN', 'CONFIG', 'Pilih target anti-delete: self atau chat');
              break;
            }
            store.state.resendTarget = argVal.toLowerCase();
            store.saveState();
            panel.log('OK', 'CONFIG', `Target kirim ulang anti-delete: ${store.state.resendTarget.toUpperCase()}`);
            break;
          case 'viewonce':
            store.state.antiViewOnce = ['on', 'true', '1'].includes(argVal.toLowerCase());
            store.saveState();
            panel.log('OK', 'CONFIG', `Anti View-Once: ${store.state.antiViewOnce ? 'ON' : 'OFF'}`);
            break;
          case 'antidel':
          case 'antidelete':
            store.state.antiDelete = ['on', 'true', '1'].includes(argVal.toLowerCase());
            store.saveState();
            panel.log('OK', 'CONFIG', `Anti Delete: ${store.state.antiDelete ? 'ON' : 'OFF'}`);
            break;
          case 'imgurl':
            store.state.imageGenUrl = argVal;
            store.saveState();
            panel.log('OK', 'CONFIG', `URL generate gambar disimpan: ${argVal}`);
            break;
          case 'imgkey':
            store.state.imageGenApiKey = argVal;
            store.saveState();
            panel.log('OK', 'CONFIG', `API key generate gambar disimpan (${maskKey(argVal)})`);
            break;
          case 'webpass':
            store.state.webPassword = argVal;
            store.saveState();
            panel.log('OK', 'CONFIG', 'Password dashboard web berhasil diubah.');
            break;
          default:
            panel.log('WARN', 'CONFIG', `Key "${argKey}" tidak dikenal. Ketik "config" untuk daftar setting.`);
        }
        break;
      }

      case 'status': {
        const info = ai.getModelSummary();
        panel.printBox(`STATUS ${config.botName.toUpperCase()}`, [
          `Koneksi      : ${activeSock?.user ? 'TERHUBUNG (' + activeSock.user.id.split(':')[0] + ')' : 'BELUM TERHUBUNG'}`,
          `Auto-Reply   : ${store.state.enabled ? 'ON' : 'OFF'}`,
          `Uptime       : ${panel.formatUptime(Date.now() - store.startedAt)}`,
          `Model Aktif  : ${store.state.activeModel === 'auto' ? 'AUTO (' + info.activePreview + ')' : store.state.activeModel}`,
          `Total Model  : ${info.total} (${info.chat} chat, ${info.vision} vision, ${info.audio} audio)`,
          `Chat Di-jeda : ${store.getPausedList().length}`,
          `Anti ViewOnce: ${store.state.antiViewOnce ? 'ON (OWNER)' : 'OFF'} | Anti Delete: ${store.state.antiDelete ? 'ON' : 'OFF'}`,
          `Statistik    : ${store.stats.received} masuk | ${store.stats.replied} balas | ${store.stats.stickers} stiker | ${store.stats.images} gambar`
        ]);
        break;
      }

      case 'models': {
        if (ai.allModels.length === 0) await ai.fetchModels();
        panel.printBox(
          `SEMUA MODEL API (${ai.allModels.length})`,
          ai.allModels.length > 0
            ? ai.allModels.map((m, i) => `${String(i + 1).padStart(2, ' ')}. ${m}${store.state.activeModel === m ? ' [AKTIF]' : ''}`)
            : ['Belum ada model ditemukan.']
        );
        break;
      }

      case 'refresh':
        await ai.fetchModels();
        break;

      case 'on':
        store.state.enabled = true;
        store.saveState();
        panel.log('OK', 'PANEL', 'Auto-reply AI DIAKTIFKAN');
        break;

      case 'off':
        store.state.enabled = false;
        store.saveState();
        panel.log('WARN', 'PANEL', 'Auto-reply AI DINONAKTIFKAN');
        break;

      case 'clear': {
        const n = store.clearAllHistories();
        panel.log('OK', 'PANEL', `Semua memori percakapan dibersihkan (${n} chat)`);
        break;
      }

      case 'resume': {
        const n = store.resumeAllChats();
        panel.log('OK', 'PANEL', `Semua jeda owner dihapus (${n} chat)`);
        break;
      }

      case 'aioff':
      case 'aiof': {
        const targetNum = store.normalizeNumber(argKey);
        if (!targetNum) {
          panel.log('WARN', 'PANEL', 'Format: aioff <08xxx>');
          break;
        }
        if (store.isOwnerNumber(targetNum)) {
          panel.log('WARN', 'AIOFF', 'Nomor owner sendiri tidak bisa di-aioff.');
          break;
        }
        const ok = store.addBlacklist(targetNum);
        panel.log('OK', 'AIOFF', ok === true ? `AI dimatikan untuk ${targetNum}` : `AI memang sudah mati untuk ${targetNum}`);
        break;
      }

      case 'aion': {
        const targetNum = store.normalizeNumber(argKey);
        if (!targetNum) {
          panel.log('WARN', 'PANEL', 'Format: aion <08xxx>');
          break;
        }
        if (store.isOwnerNumber(targetNum)) {
          panel.log('INFO', 'AION', 'Nomor owner sendiri selalu aktif AI.');
          break;
        }
        const ok = store.removeBlacklist(targetNum);
        panel.log('OK', 'AION', ok === true ? `AI diaktifkan kembali untuk ${targetNum}` : `Nomor ${targetNum} tidak ada di daftar AI-Off`);
        break;
      }

      case 'listaionaioff':
      case 'listaioff':
      case 'listai': {
        const offList = store.state.blacklist || [];
        panel.printBox(
          `DAFTAR AI-OFF (${offList.length} | Global AI: ${store.state.enabled ? 'ON' : 'OFF'})`,
          offList.length > 0
            ? offList.map((n, i) => `${i + 1}. ${n}`)
            : ['Tidak ada nomor yang di-aioff.']
        );
        break;
      }

      case 'restart':
        panel.log('WARN', 'PANEL', 'Merestart bot (in-process soft restart)...');
        await global.restartFaiBot();
        break;

      default:
        panel.log('WARN', 'PANEL', `Perintah "${cmd}" tidak dikenal. Ketik "help" untuk daftar command.`);
    }
  });
}

/**
 * Soft restart tanpa mematikan proses Node.js (agar KiosPanel tidak ikut stop)
 */
global.restartFaiBot = async () => {
  reconnectAttempts = 0;
  store.loadState();
  await ai.fetchModels();
  panel.log('INFO', 'RESTART', 'Menyambung ulang koneksi WhatsApp...');
  await startBot();
};

/**
 * Fungsi utama menjalankan koneksi WhatsApp Baileys
 */
async function startBot() {
  if (isStarting) {
    panel.log('WARN', 'CONN', 'Proses koneksi sedang berjalan, lewati startBot duplikat.');
    return;
  }
  isStarting = true;
  try {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  // Bersihkan socket lama agar tidak bentrok (440 Connection Replaced / restart loop)
  if (activeSock) {
    const oldSock = activeSock;
    activeSock = null;
    try {
      oldSock.ev.removeAllListeners();
      oldSock.ws?.close();
    } catch {}
  }

  // Muat model & tampilkan banner hanya sekali saat awal start
  if (!bannerShown) {
    await ai.fetchModels();
    panel.printBanner(config, store.state, ai.getModelSummary());
    setupPanelCLI();
    jadibot.init(attachMessageHandlers);
    web.startWebDashboard(() => activeSock, jadibot);
    setTimeout(() => jadibot.autoRestore(), 4000);
    bannerShown = true;
  }

  const logger = pino({ level: 'silent' });
  const { state, saveCreds } = await useMultiFileAuthState(config.sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    printQRInTerminal: false,
    browser: ['FaiBot', 'Chrome', '126.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000,
    getMessage: async (key) => store.getCachedMessage(key.id)?.msg?.message || undefined
  });

  activeSock = sock;

  const activeLoginMethod = (store.state.loginMethod || config.loginMethod).toLowerCase();
  const activeBotNumber = store.state.botNumber || config.botNumber;

  // Pairing Code otomatis jika belum terdaftar & mode pairing
  if (!sock.authState.creds.registered && activeLoginMethod === 'pairing') {
    setTimeout(async () => {
      if (activeSock !== sock || sock.authState.creds.registered) return;
      try {
        const code = await sock.requestPairingCode(activeBotNumber);
        const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
        panel.printBox(
          'KODE PAIRING WHATSAPP',
          [
            `Nomor Bot   : ${activeBotNumber}`,
            `Kode Pairing: ${chalk.bold.green(formatted)}`,
            '',
            'Buka WA -> Perangkat Tautan -> Tautkan dengan Nomor Telepon'
          ],
          chalk.green
        );
      } catch (err) {
        panel.log('ERR', 'PAIRING', `Gagal meminta kode pairing: ${err.message}`);
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  attachMessageHandlers(sock, logger, { isSubBot: false, subBotMeta: null });

  sock.ev.on('connection.update', (update) => {
    if (activeSock !== sock) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) web.setLastQr(qr);
    if (qr && activeLoginMethod === 'qr') {
      panel.log('INFO', 'LOGIN', 'Scan QR Code berikut menggunakan WhatsApp:');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      reconnectAttempts = 0;
      web.setLastQr(null);
      if (sock.user?.id && sock.user?.lid) {
        store.recordLidMapping(sock.user.id, sock.user.lid);
      }
      store.registerSelfIds([sock.user?.id, sock.user?.lid]);
      const botId = sock.user?.id?.split(':')[0] || config.botNumber;
      panel.log('OK', 'CONN', `${store.state.botName || config.botName} terhubung sebagai ${botId}`);
      panel.log('INFO', 'READY', `Menunggu pesan baru (pesan sebelum run diabaikan)...`);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const isReplaced = statusCode === DisconnectReason.connectionReplaced;

      if (isLoggedOut) {
        panel.log('ERR', 'CONN', 'Sesi WhatsApp logged out (401). Hapus folder session/ lalu scan QR ulang.');
        return;
      }

      if (isReplaced) {
        panel.log('ERR', 'CONN', 'Sesi digantikan perangkat/proses lain (440). Hentikan duplikat bot lalu restart.');
        return;
      }

      reconnectAttempts += 1;
      const delayMs = Math.min(30000, 5000 * Math.pow(1.5, Math.min(reconnectAttempts - 1, 5)));
      const delaySec = Math.round(delayMs / 1000);

      panel.log(
        'WARN',
        'CONN',
        `Koneksi terputus (code: ${statusCode || 'unknown'}). Menyambung ulang dalam ${delaySec}d (percobaan ${reconnectAttempts})...`
      );

      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          startBot().catch((err) => {
            panel.log('ERR', 'CONN', `Gagal reconnect: ${err.message}`);
          });
        }, delayMs);
      }
    }
  });

  // (Handler pesan utama dipasang lewat attachMessageHandlers di bawah)
  } finally {
    isStarting = false;
  }
}

/**
 * Pasang listener kontak & pesan untuk Bot Utama maupun setiap Sub-Bot (Jadi Bot)
 */
function attachMessageHandlers(sock, logger, ctx = {}) {
  const isSubBot = Boolean(ctx.isSubBot);
  const subMeta = ctx.subBotMeta || null;

  const syncContactLids = (contacts = []) => {
    for (const c of contacts) {
      if (c?.id && c?.lid) store.recordLidMapping(c.id, c.lid);
    }
  };
  sock.ev.on('contacts.upsert', syncContactLids);
  sock.ev.on('contacts.update', syncContactLids);

  // Tangkap event hapus pesan (revoke) yang masuk via messages.update
  sock.ev.on('messages.update', async (updates = []) => {
    try {
      if (!store.state.antiDelete) return;
      if (isSubBot && subMeta && subMeta.antiDelete === false) return;
      for (const u of updates) {
        const stubType = u?.update?.messageStubType;
        const msgId = u?.key?.id;
        // 1 = REVOKE (WAMessageStubType.REVOKE)
        if (msgId && (stubType === 1 || u?.update?.message?.protocolMessage?.type === 0)) {
          await handleRevoke(sock, { key: u.key, message: u.update?.message || {} }, logger, msgId);
        }
      }
    } catch {}
  });

  sock.ev.on('messages.upsert', async (upsert) => {
    const isNotify = upsert.type === 'notify';
    const isAppend = upsert.type === 'append';
    if (!isNotify && !isAppend) return;

    for (const msg of upsert.messages) {
      try {
        if (!msg?.message) continue;

        const jid = msg.key.remoteJid;
        const msgId = msg.key.id;
        const fromMe = Boolean(msg.key.fromMe);
        const pushName = msg.pushName || '';
        const ts = Number(msg.messageTimestamp || 0);
        const innerMsg = unwrapContainer(msg.message);

        // 1. Tangani event pesan terhapus (Anti Delete) — baik tipe notify maupun append
        if (innerMsg?.protocolMessage?.type === 0) {
          if ((ts === 0 || ts >= store.startUnix) && (!isSubBot || !subMeta || subMeta.antiDelete !== false)) {
            await handleRevoke(sock, { ...msg, message: innerMsg }, logger);
          }
          continue;
        }

        // Simpan Story / Status WA (status@broadcast) SEBELUM filter waktu startUnix
        // agar semua SW yang masih aktif (< 24 jam) tetap tertangkap walau bot baru restart
        if (jid === 'status@broadcast') {
          if (!fromMe && innerMsg && !innerMsg.protocolMessage) {
            const swSender = msg.key.participant || msg.key.participantPn || msg.key.remoteJid;
            const swText = extractText(msg.message);
            const swCutoff = Math.floor(Date.now() / 1000) - 86400;
            if (ts === 0 || ts >= swCutoff) {
              store.cacheStatus(msg, { sender: swSender, pushName, text: swText, timestamp: ts || Math.floor(Date.now() / 1000) });
              panel.log('INFO', 'SWD', `Story WA disimpan dari ${pushName || String(swSender).split('@')[0]}`);
            }
          }
          continue;
        }

        // Abaikan pesan sebelum bot di-run (beri toleransi 5 detik untuk beda jam HP vs server)
        if (ts > 0 && ts < store.startUnix - 5) continue;

        // 2. Grup (termasuk grup diarsipkan): selalu cache & cek view-once (notify maupun append),
        //    tetapi AI tetap TIDAK membalas grup.
        if (jid && jid.endsWith('@g.us')) {
          if (!fromMe) {
            const groupSender = msg.key.participant || jid;
            const groupText = extractText(msg.message);
            store.cacheMessage(msg, { sender: groupSender, pushName, text: groupText });
            if (media.unwrapViewOnceMessage(innerMsg)) {
              await handleViewOnce(sock, { ...msg, message: innerMsg }, jid, pushName, logger);
            }
          }
          continue;
        }

        // Abaikan channel / tipe non-private lainnya
        if (!isPrivateChat(jid)) continue;

        const textPreCheck = extractText(msg.message);
        const activePrefixPre = (isSubBot && subMeta?.ownerPrefix) || store.state.ownerPrefix || config.ownerPrefix;
        const isOwnerCmdMsg = fromMe && !store.isBotSent(msgId) && textPreCheck.startsWith(activePrefixPre);

        // Untuk tipe append di private chat: tetap proses command owner (.model list, dll),
        // selain itu cukup cache saja (jangan balas AI otomatis).
        if (!isNotify && !isOwnerCmdMsg) {
          if (!fromMe) {
            store.cacheMessage(msg, { sender: jid, pushName, text: textPreCheck });
            if (media.unwrapViewOnceMessage(innerMsg)) {
              await handleViewOnce(sock, { ...msg, message: innerMsg }, jid, pushName, logger);
            }
          }
          continue;
        }

        const text = extractText(msg.message);

        // 4. Tangani pesan dari Owner sendiri (fromMe) — nomor sendiri & @lid tidak pernah dijeda
        const isSelfChat = isOwnerOrSelfJid(sock, jid, isSubBot ? subMeta : null);

        if (fromMe) {
          // Jika dikirim oleh bot sendiri, abaikan agar tidak loop & tidak trigger pause
          if (store.isBotSent(msgId)) continue;

          // Cek apakah command kontrol owner (.menu, .status, .jadibot, dll)
          const activePrefix = (isSubBot && subMeta?.ownerPrefix) || store.state.ownerPrefix || config.ownerPrefix;
          if (text.startsWith(activePrefix)) {
            const handled = await handleOwnerCommand({
              sock,
              msg,
              jid,
              text,
              logger,
              jadibot,
              subMeta: isSubBot ? subMeta : null,
              sendBotMessage: (to, content, opt) => sendBotMessage(sock, to, content, opt)
            });
            if (handled) continue;
          }

          // Jika bukan self-chat (owner membalas manual orang lain) -> jeda otomatis
          if (!isSelfChat) {
            const pauseMins = (isSubBot && subMeta?.ownerPauseMinutes) || store.state.ownerPauseMinutes || 10;
            const ownerDisp = (isSubBot && subMeta?.ownerDisplay) || store.state.ownerDisplay || config.ownerDisplay;
            store.pauseChat(jid, pauseMins);
            panel.log(
              'PAUSE',
              'OWNER',
              `${ownerDisp} membalas ${jid.split('@')[0]} — Bot jeda ${pauseMins} menit`
            );
            continue;
          }
          // Jika di self-chat (Note to Self) -> lanjut ke AI / stiker / gambar agar owner bisa ngobrol langsung!
        }

        // 5. Simpan pesan ke cache untuk Anti Delete (hanya pesan dari orang lain)
        if (!fromMe) {
          store.cacheMessage(msg, { sender: jid, pushName, text });
          store.stats.received += 1;
        }

        // 6. Cek & kirim ulang media sekali lihat (Anti View-Once, termasuk pesan sementara / ephemeral)
        const isViewOnce = Boolean(media.unwrapViewOnceMessage(innerMsg));
        if (isViewOnce && !fromMe && (!isSubBot || !subMeta || subMeta.antiViewOnce !== false)) {
          await handleViewOnce(sock, { ...msg, message: innerMsg }, jid, pushName, logger);
          continue;
        }

        // Catat mapping @lid <-> nomor HP jika tersedia pada key pesan
        const altJid = msg.key.senderPn || msg.key.remoteJidAlt || '';
        if (altJid && jid !== altJid) {
          store.recordLidMapping(jid, altJid);
        }

        // 7. Cek status AI (bypass untuk self-chat agar owner selalu bisa ngobrol dengan AI)
        if (!isSelfChat) {
          if (isSubBot && subMeta && subMeta.enabled === false) continue;
          if (!store.state.enabled) continue;
          if (store.isBlacklisted(jid, altJid)) {
            panel.log('INFO', 'AIOFF', `Melewati ${jid.split('@')[0]} (terdaftar di .aioff)`);
            continue;
          }
          if (store.isChatPaused(jid)) {
            const remain = Math.ceil(store.getPauseRemaining(jid) / 60);
            panel.log('PAUSE', 'SKIP', `Melewati ${jid.split('@')[0]} (sisa jeda owner ~${remain} menit)`);
            continue;
          }
        }

        const hasImage = Boolean(innerMsg?.imageMessage);
        const hasVideo = Boolean(innerMsg?.videoMessage);
        const hasAudio = Boolean(innerMsg?.audioMessage);
        const quotedMsg = innerMsg?.extendedTextMessage?.contextInfo?.quotedMessage;
        const hasQuotedImage = Boolean(quotedMsg?.imageMessage);
        const hasQuotedVideo = Boolean(quotedMsg?.videoMessage);

        let userText = text;
        let mediaBufferForVision = null;
        let imageMime = 'image/jpeg';

        // 8. Transkripsi Voice Note jika user mengirim audio
        if (hasAudio && !userText) {
          try {
            const { buffer } = await safeDownloadMedia(sock, msg, logger);
            userText = await ai.transcribeAudio(buffer, 'ogg');
          } catch (err) {
            panel.log('WARN', 'AUDIO', `Skip audio: ${err.message}`);
          }
        }

        // 9. Deteksi apakah user mengirim pertanyaan (untuk reply/quote)
        const asking = intent.isQuestion(userText);
        const shortCasual = intent.isShortCasual(userText);
        const quoteOpt = asking ? { quoted: msg } : {};

        panel.log('MSG', 'IN', `${pushName || jid.split('@')[0]}: "${(userText || (hasImage ? '[Gambar]' : '[Media]')).slice(0, 60)}"`);

        // 10a. Cek permintaan STIKER BRAT tanpa prefix (contoh: "brat halo", "bratputih halo")
        const bratReq = intent.detectBratRequest(userText);
        if (bratReq && !hasImage && !hasQuotedImage) {
          const thinkingMsg = await sendBotMessage(sock, jid, { text: config.thinkingText }, quoteOpt);
          try {
            const webp = await media.bratToSticker(bratReq.text);
            await sendBotMessage(sock, jid, { sticker: webp }, quoteOpt);
            await sendOrEdit(sock, jid, thinkingMsg, 'Stiker bratnya sudah jadi.', quoteOpt);
            store.stats.stickers += 1;
            panel.log('MEDIA', 'BRAT', `Stiker brat (putih) berhasil dikirim ke ${jid.split('@')[0]}`);
          } catch (err) {
            await sendOrEdit(sock, jid, thinkingMsg, `Gagal buat stiker brat: ${err.message}`, quoteOpt);
          }
          continue;
        }

        // 10b. Cek permintaan STIKER / STIKER VIDEO / AUDIO-LAGU tanpa prefix (toleran typo)
        const stickerReq = intent.detectStickerRequest(userText, hasImage, hasQuotedImage, hasVideo, hasQuotedVideo);
        if (stickerReq) {
          const thinkingMsg = await sendBotMessage(sock, jid, { text: config.thinkingText }, quoteOpt);
          try {
            if (stickerReq.type === 'image-to-sticker') {
              let imgBuf;
              if (hasImage) {
                const res = await safeDownloadMedia(sock, { ...msg, message: innerMsg }, logger);
                imgBuf = res.buffer;
              } else {
                const qFake = {
                  key: {
                    remoteJid: jid,
                    id: innerMsg?.extendedTextMessage?.contextInfo?.stanzaId
                  },
                  message: quotedMsg
                };
                const res = await safeDownloadMedia(sock, qFake, logger);
                imgBuf = res.buffer;
              }
              const webp = await media.imageBufferToSticker(imgBuf);
              await sendBotMessage(sock, jid, { sticker: webp }, quoteOpt);
              await sendOrEdit(sock, jid, thinkingMsg, 'Sudah jadi stikernya.', quoteOpt);
              store.stats.stickers += 1;
              panel.log('MEDIA', 'STICKER', `Stiker gambar berhasil dikirim ke ${jid.split('@')[0]}`);
            } else if (stickerReq.type === 'video-to-sticker') {
              let vidBuf;
              if (hasVideo) {
                const res = await safeDownloadMedia(sock, { ...msg, message: innerMsg }, logger);
                vidBuf = res.buffer;
              } else {
                const qFake = {
                  key: {
                    remoteJid: jid,
                    id: innerMsg?.extendedTextMessage?.contextInfo?.stanzaId
                  },
                  message: quotedMsg
                };
                const res = await safeDownloadMedia(sock, qFake, logger);
                vidBuf = res.buffer;
              }
              const webp = await media.videoBufferToSticker(vidBuf);
              await sendBotMessage(sock, jid, { sticker: webp }, quoteOpt);
              if (stickerReq.withAudio) {
                try {
                  const aud = await media.extractAudioFromVideo(vidBuf);
                  await sendBotMessage(sock, jid, {
                    audio: aud.buffer,
                    mimetype: aud.mimetype,
                    ptt: false
                  }, quoteOpt);
                  await sendOrEdit(
                    sock, jid, thinkingMsg,
                    'Stiker video + audionya sudah jadi. (WhatsApp tidak mendukung suara di dalam file stiker, jadi audionya dikirim terpisah.)',
                    quoteOpt
                  );
                } catch (audErr) {
                  await sendOrEdit(
                    sock, jid, thinkingMsg,
                    `Stiker videonya sudah jadi, tapi audio gagal diambil (${audErr.message}).`,
                    quoteOpt
                  );
                }
              } else {
                await sendOrEdit(sock, jid, thinkingMsg, 'Stiker videonya sudah jadi.', quoteOpt);
              }
              store.stats.stickers += 1;
              panel.log('MEDIA', 'STICKER', `Stiker video${stickerReq.withAudio ? ' + audio' : ''} berhasil dikirim ke ${jid.split('@')[0]}`);
            } else if (stickerReq.type === 'video-to-audio') {
              let vidBuf;
              if (hasVideo) {
                const res = await safeDownloadMedia(sock, { ...msg, message: innerMsg }, logger);
                vidBuf = res.buffer;
              } else {
                const qFake = {
                  key: {
                    remoteJid: jid,
                    id: innerMsg?.extendedTextMessage?.contextInfo?.stanzaId
                  },
                  message: quotedMsg
                };
                const res = await safeDownloadMedia(sock, qFake, logger);
                vidBuf = res.buffer;
              }
              const aud = await media.extractAudioFromVideo(vidBuf);
              await sendBotMessage(sock, jid, {
                audio: aud.buffer,
                mimetype: aud.mimetype,
                ptt: false
              }, quoteOpt);
              await sendOrEdit(sock, jid, thinkingMsg, 'Audio/lagu dari videonya sudah jadi.', quoteOpt);
              panel.log('MEDIA', 'AUDIO', `Audio dari video berhasil dikirim ke ${jid.split('@')[0]}`);
            } else if (stickerReq.type === 'text-to-sticker') {
              const webp = await media.textToSticker(stickerReq.text);
              await sendBotMessage(sock, jid, { sticker: webp }, quoteOpt);
              await sendOrEdit(sock, jid, thinkingMsg, 'Stiker teksnya sudah jadi.', quoteOpt);
              store.stats.stickers += 1;
              panel.log('MEDIA', 'STICKER', `Stiker teks berhasil dikirim ke ${jid.split('@')[0]}`);
            } else {
              await sendOrEdit(
                sock, jid, thinkingMsg,
                'Kirim atau reply gambar/video dengan kata stiker (bisa tambah "ada suara" untuk sekalian ambil audionya), atau tulis teks setelah kata buat stiker.',
                quoteOpt
              );
            }
          } catch (err) {
            await sendOrEdit(sock, jid, thinkingMsg, `Gagal buat stiker: ${err.message}`, quoteOpt);
          }
          continue;
        }

        // 11. Cek permintaan GENERATE GAMBAR tanpa prefix
        const imgPrompt = intent.detectImageGenRequest(userText);
        if (imgPrompt) {
          const thinkingMsg = await sendBotMessage(sock, jid, { text: config.thinkingText }, quoteOpt);
          try {
            const imgBuf = await media.generateImage(imgPrompt);
            await sendBotMessage(sock, jid, { image: imgBuf, caption: `Ini hasil gambarnya.` }, quoteOpt);
            await sendOrEdit(sock, jid, thinkingMsg, 'Gambarnya sudah selesai dibuat.', quoteOpt);
            store.stats.images += 1;
          } catch (err) {
            await sendOrEdit(sock, jid, thinkingMsg, `Belum bisa buat gambar sekarang (${err.message}).`, quoteOpt);
          }
          continue;
        }

        // 12. Jika ada gambar tanpa perintah stiker -> baca gambar dengan AI Vision
        if (hasImage) {
          try {
            const res = await safeDownloadMedia(sock, { ...msg, message: innerMsg }, logger);
            mediaBufferForVision = res.buffer.toString('base64');
            imageMime = innerMsg?.imageMessage?.mimetype || 'image/jpeg';
          } catch (err) {
            await sendBotMessage(sock, jid, { text: err.message }, quoteOpt);
            continue;
          }
        }

        // Jika tidak ada teks dan tidak ada gambar, lewati
        if (!userText && !mediaBufferForVision) continue;

        // 13. Kirim pesan "Fhrydl AI sedang berpikir..." lalu edit dengan jawaban AI
        const thinkStartedAt = Date.now();
        const thinkingMsg = await sendBotMessage(sock, jid, { text: config.thinkingText }, quoteOpt);

        let replyText = '';
        if (intent.isAskingAboutModel(userText)) {
          // Larangan keras: jangan jawab model AI apa
          replyText = intent.getModelRefusalReply();
        } else if (intent.isAskingIdentity(userText)) {
          replyText = intent.getIdentityReply();
        } else {
          replyText = await ai.chat(jid, userText, {
            isQuestion: asking,
            isShort: shortCasual,
            imageBase64: mediaBufferForVision,
            imageMime
          });
        }

        // Tunggu sisa durasi timer "sedang berpikir" jika belum tercapai
        const thinkSec = isSubBot && subMeta?.thinkingDelaySec !== undefined
          ? Number(subMeta.thinkingDelaySec)
          : Number(store.state.thinkingDelaySec || 0);
        const minThinkMs = Math.max(0, thinkSec || 0) * 1000;
        const elapsedMs = Date.now() - thinkStartedAt;
        if (minThinkMs > elapsedMs) {
          await new Promise((r) => setTimeout(r, minThinkMs - elapsedMs));
        }

        await sendOrEdit(sock, jid, thinkingMsg, replyText, quoteOpt);
        store.stats.replied += 1;
      } catch (err) {
        panel.log('ERR', 'UPSERT', err.message);
      }
    }
  });
}

startBot().catch((err) => {
  panel.log('ERR', 'FATAL', err.message);
  process.exit(1);
});
