const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const store = require('./store');
const panel = require('./panel');

const DATA_FILE = path.join(__dirname, '..', 'data', 'jadibot.json');
const SESSIONS_ROOT = path.join(__dirname, '..', 'session');

let attachHandlersFn = null;
let sessionsMeta = [];
const runtimes = new Map(); // id -> { sock, status, qr, qrSvg, pairingCode, phone, lastError, timer, attempts, stopped }

function ensureDirs() {
  const dataDir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(SESSIONS_ROOT)) fs.mkdirSync(SESSIONS_ROOT, { recursive: true });
}

function loadMeta() {
  ensureDirs();
  try {
    if (fs.existsSync(DATA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (Array.isArray(parsed)) {
        sessionsMeta = parsed;
        return;
      }
    }
  } catch (err) {
    panel.log('WARN', 'JADIBOT', `Gagal baca jadibot.json: ${err.message}`);
  }
  sessionsMeta = [];
}

function saveMeta() {
  ensureDirs();
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(sessionsMeta, null, 2));
  } catch (err) {
    panel.log('WARN', 'JADIBOT', `Gagal simpan jadibot.json: ${err.message}`);
  }
}

/**
 * Render string QR menjadi SVG inline tanpa dependensi eksternal (memanfaatkan qrcode-terminal/vendor/QRCode)
 */
function qrToSvg(qrText) {
  if (!qrText) return '';
  try {
    const QRCode = require('qrcode-terminal/vendor/QRCode');
    const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel');
    const qr = new QRCode(-1, QRErrorCorrectLevel.L);
    qr.addData(qrText);
    qr.make();
    const count = qr.getModuleCount();
    const cell = 4;
    const pad = 16;
    const size = count * cell + pad * 2;
    let rects = '';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) {
          rects += `<rect x="${pad + c * cell}" y="${pad + r * cell}" width="${cell}" height="${cell}" fill="#171417"/>`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="220" height="220" style="border-radius:12px;background:#faf6f0;display:block;margin:0 auto;">${rects}</svg>`;
  } catch {
    return '';
  }
}

function getSessionDir(id) {
  return path.join(SESSIONS_ROOT, `jadibot_${id}`);
}

function getMeta(id) {
  return sessionsMeta.find((s) => s.id === id) || null;
}

function init(attachHandlers) {
  attachHandlersFn = attachHandlers;
  loadMeta();
  panel.log('INFO', 'JADIBOT', `Modul Jadi Bot siap (${sessionsMeta.length} sesi tersimpan)`);
}

function autoRestore() {
  for (const meta of sessionsMeta) {
    if (meta.autoStart !== false) {
      startSession(meta.id).catch((err) => {
        panel.log('WARN', 'JADIBOT', `Gagal auto-start ${meta.name}: ${err.message}`);
      });
    }
  }
}

function listSessions() {
  return sessionsMeta.map((m) => {
    const rt = runtimes.get(m.id);
    const connected = Boolean(rt?.sock?.user);
    return {
      id: m.id,
      name: m.name,
      botName: m.botName || m.name,
      ownerName: m.ownerName || '',
      ownerDisplay: m.ownerDisplay || m.ownerName || '',
      ownerPrefix: m.ownerPrefix || '.',
      activeModel: m.activeModel || 'auto',
      ownerPauseMinutes: Number(m.ownerPauseMinutes || 10),
      thinkingDelaySec: Number(m.thinkingDelaySec || 0),
      resendTarget: m.resendTarget || 'self',
      customPrompt: m.customPrompt || '',
      phone: rt?.phone || m.phone || '',
      loginMethod: m.loginMethod || 'pairing',
      enabled: m.enabled !== false,
      autoStart: m.autoStart !== false,
      antiViewOnce: m.antiViewOnce !== false,
      antiDelete: m.antiDelete !== false,
      status: rt?.status || 'STOPPED',
      connected,
      qrSvg: rt?.qrSvg || '',
      hasQr: Boolean(rt?.qr),
      pairingCode: rt?.pairingCode || '',
      lastError: rt?.lastError || '',
      createdAt: m.createdAt || 0
    };
  });
}

async function createSession({ name, phone, loginMethod }) {
  const cleanName = String(name || '').trim() || `SubBot-${sessionsMeta.length + 1}`;
  const cleanPhone = store.normalizeNumber(phone || '');
  const method = String(loginMethod || 'pairing').toLowerCase() === 'qr' ? 'qr' : 'pairing';

  if (method === 'pairing' && (!cleanPhone || cleanPhone.length < 9)) {
    throw new Error('Nomor WhatsApp wajib diisi untuk metode Pairing Code (contoh: 081234567890).');
  }

  const id = crypto.randomBytes(4).toString('hex');
  const meta = {
    id,
    name: cleanName.slice(0, 32),
    botName: cleanName.slice(0, 32),
    ownerName: '',
    ownerDisplay: '',
    ownerPrefix: '.',
    activeModel: 'auto',
    ownerPauseMinutes: 10,
    thinkingDelaySec: 0,
    resendTarget: 'self',
    customPrompt: '',
    phone: cleanPhone,
    loginMethod: method,
    enabled: true,
    autoStart: true,
    antiViewOnce: true,
    antiDelete: true,
    createdAt: Date.now()
  };

  sessionsMeta.push(meta);
  saveMeta();
  panel.log('OK', 'JADIBOT', `Membuat sub-bot "${meta.name}" (${method.toUpperCase()})`);
  await startSession(id);
  return listSessions().find((s) => s.id === id);
}

function cleanupRuntime(id) {
  const rt = runtimes.get(id);
  if (!rt) return;
  if (rt.timer) {
    clearTimeout(rt.timer);
    rt.timer = null;
  }
  if (rt.sock) {
    try {
      rt.sock.ev.removeAllListeners();
      rt.sock.ws?.close();
    } catch {}
    rt.sock = null;
  }
}

async function startSession(id) {
  const meta = getMeta(id);
  if (!meta) throw new Error('Sub-bot tidak ditemukan.');

  cleanupRuntime(id);

  const rt = {
    sock: null,
    status: 'CONNECTING',
    qr: '',
    qrSvg: '',
    pairingCode: '',
    phone: meta.phone || '',
    lastError: '',
    timer: null,
    attempts: 0,
    stopped: false
  };
  runtimes.set(id, rt);
  meta.autoStart = true;
  saveMeta();

  const logger = pino({ level: 'silent' });
  const dir = getSessionDir(id);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    printQRInTerminal: false,
    browser: [`FaiBot-${meta.name}`, 'Chrome', '126.0.0'],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000,
    getMessage: async (key) => store.getCachedMessage(key.id)?.msg?.message || undefined
  });

  rt.sock = sock;
  sock.ev.on('creds.update', saveCreds);

  // Pairing Code otomatis jika belum terdaftar & mode pairing
  if (!sock.authState.creds.registered && meta.loginMethod === 'pairing' && meta.phone) {
    rt.status = 'WAITING_PAIRING';
    setTimeout(async () => {
      if (rt.stopped || rt.sock !== sock || sock.authState.creds.registered) return;
      try {
        const code = await sock.requestPairingCode(meta.phone);
        const formatted = code?.match(/.{1,4}/g)?.join('-') || code;
        rt.pairingCode = formatted;
        rt.status = 'WAITING_PAIRING';
        panel.log('INFO', 'JADIBOT', `Kode pairing [${meta.name}]: ${formatted}`);
      } catch (err) {
        rt.lastError = err.message;
        panel.log('WARN', 'JADIBOT', `Gagal pairing [${meta.name}]: ${err.message}`);
      }
    }, 2500);
  }

  sock.ev.on('connection.update', (update) => {
    if (rt.stopped || rt.sock !== sock) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr && meta.loginMethod === 'qr') {
      rt.qr = qr;
      rt.qrSvg = qrToSvg(qr);
      rt.status = 'WAITING_QR';
      panel.log('INFO', 'JADIBOT', `QR baru tersedia untuk [${meta.name}] — buka website untuk scan.`);
    }

    if (connection === 'open') {
      rt.attempts = 0;
      rt.qr = '';
      rt.qrSvg = '';
      rt.pairingCode = '';
      rt.lastError = '';
      rt.status = 'ONLINE';
      const selfNum = sock.user?.id?.split(':')[0]?.split('@')[0] || meta.phone;
      rt.phone = selfNum;
      meta.phone = selfNum;
      saveMeta();
      panel.log('OK', 'JADIBOT', `Sub-bot [${meta.name}] terhubung sebagai ${selfNum}`);
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        rt.status = 'LOGGED_OUT';
        rt.lastError = 'Sesi logged out (401). Hapus & buat ulang atau login ulang.';
        panel.log('WARN', 'JADIBOT', `[${meta.name}] logged out (401).`);
        return;
      }
      if (statusCode === DisconnectReason.connectionReplaced) {
        rt.status = 'REPLACED';
        rt.lastError = 'Sesi digantikan koneksi lain (440).';
        panel.log('WARN', 'JADIBOT', `[${meta.name}] digantikan (440).`);
        return;
      }
      if (rt.stopped) {
        rt.status = 'STOPPED';
        return;
      }
      rt.attempts += 1;
      const delayMs = Math.min(30000, 5000 * Math.pow(1.4, Math.min(rt.attempts - 1, 5)));
      rt.status = 'RECONNECTING';
      rt.lastError = `Terputus (code ${statusCode || 'unknown'}), reconnect...`;
      rt.timer = setTimeout(() => {
        rt.timer = null;
        if (!rt.stopped) {
          startSession(id).catch((err) => {
            rt.lastError = err.message;
          });
        }
      }, delayMs);
    }
  });

  if (typeof attachHandlersFn === 'function') {
    attachHandlersFn(sock, logger, { isSubBot: true, subBotMeta: meta });
  }
}

function stopSession(id) {
  const meta = getMeta(id);
  if (!meta) throw new Error('Sub-bot tidak ditemukan.');
  const rt = runtimes.get(id);
  if (rt) {
    rt.stopped = true;
    rt.status = 'STOPPED';
    rt.qr = '';
    rt.qrSvg = '';
    rt.pairingCode = '';
  }
  cleanupRuntime(id);
  meta.autoStart = false;
  saveMeta();
  panel.log('INFO', 'JADIBOT', `Sub-bot [${meta.name}] dihentikan.`);
}

async function restartSession(id) {
  const meta = getMeta(id);
  if (!meta) throw new Error('Sub-bot tidak ditemukan.');
  await startSession(id);
}

function deleteSession(id) {
  const meta = getMeta(id);
  if (!meta) throw new Error('Sub-bot tidak ditemukan.');
  const rt = runtimes.get(id);
  if (rt) rt.stopped = true;
  cleanupRuntime(id);
  runtimes.delete(id);
  sessionsMeta = sessionsMeta.filter((s) => s.id !== id);
  saveMeta();
  const dir = getSessionDir(id);
  try {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
  panel.log('WARN', 'JADIBOT', `Sub-bot [${meta.name}] dihapus beserta sesinya.`);
}

function updateSession(id, patch = {}) {
  const meta = getMeta(id);
  if (!meta) throw new Error('Sub-bot tidak ditemukan.');
  if (typeof patch.enabled === 'boolean') meta.enabled = patch.enabled;
  if (typeof patch.antiViewOnce === 'boolean') meta.antiViewOnce = patch.antiViewOnce;
  if (typeof patch.antiDelete === 'boolean') meta.antiDelete = patch.antiDelete;
  if (typeof patch.name === 'string' && patch.name.trim()) meta.name = patch.name.trim().slice(0, 32);
  if (typeof patch.botName === 'string' && patch.botName.trim()) {
    meta.botName = patch.botName.trim().slice(0, 40);
    meta.name = meta.botName;
  }
  if (typeof patch.ownerName === 'string') meta.ownerName = patch.ownerName.trim().slice(0, 40);
  if (typeof patch.ownerDisplay === 'string') meta.ownerDisplay = patch.ownerDisplay.trim().slice(0, 40);
  if (typeof patch.ownerPrefix === 'string' && patch.ownerPrefix.trim()) meta.ownerPrefix = patch.ownerPrefix.trim().slice(0, 4);
  if (typeof patch.activeModel === 'string' && patch.activeModel.trim()) meta.activeModel = patch.activeModel.trim();
  if (patch.ownerPauseMinutes !== undefined) meta.ownerPauseMinutes = Math.max(1, parseInt(patch.ownerPauseMinutes, 10) || 10);
  if (patch.thinkingDelaySec !== undefined) meta.thinkingDelaySec = Math.min(60, Math.max(0, Number(patch.thinkingDelaySec) || 0));
  if (patch.resendTarget === 'self' || patch.resendTarget === 'chat') meta.resendTarget = patch.resendTarget;
  if (typeof patch.customPrompt === 'string') meta.customPrompt = patch.customPrompt.slice(0, 2000);
  saveMeta();
  return listSessions().find((s) => s.id === id);
}

module.exports = {
  init,
  autoRestore,
  listSessions,
  createSession,
  startSession,
  stopSession,
  restartSession,
  deleteSession,
  updateSession,
  qrToSvg
};
