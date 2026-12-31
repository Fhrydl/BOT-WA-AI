const fs = require('fs');
const path = require('path');
const { BufferJSON } = require('@whiskeysockets/baileys');
const config = require('../config');
const MSG_CACHE_FILE = path.join(__dirname, '..', 'data', 'msg_cache.json');
const MAX_PERSISTENT_CACHE = 1500;
const SW_CACHE_FILE = path.join(__dirname, '..', 'data', 'sw_cache.json');
const SW_TTL_SEC = 24 * 60 * 60;
const MAX_SW_CACHE = 400;

class BotStore {
  constructor() {
    this.startedAt = Date.now();
    this.startUnix = Math.floor(this.startedAt / 1000);

    // Persistent settings (bisa diatur langsung dari Panel CLI tanpa perlu file .env)
    this.state = {
      enabled: true,
      activeModel: 'auto', // 'auto' atau ID model spesifik
      botNumber: config.botNumber,
      ownerNumber: config.ownerNumber,
      loginMethod: config.loginMethod,
      ownerPrefix: config.ownerPrefix,
      groqApiKey: config.groqApiKey,
      groqBaseUrl: config.groqBaseUrl,
      imageGenUrl: process.env.IMAGE_GEN_URL || '',
      imageGenApiKey: process.env.IMAGE_GEN_API_KEY || '',
      ownerPauseMinutes: config.ownerPauseMinutes,
      thinkingDelaySec: 0,
      antiViewOnce: config.antiViewOnce,
      antiDelete: config.antiDelete,
      resendTarget: config.resendTarget, // 'self' | 'chat'
      customPrompt: '',
      blacklist: []
    };

    // Runtime trackers
    this.pausedChats = new Map(); // jid -> expiresAtMs
    this.botSentIds = new Map(); // msgId -> savedAtMs
    this.messageCache = new Map(); // msgId -> { msg, jid, sender, text, timestamp }
    this.statusCache = new Map(); // msgId -> { msg, sender, pushName, text, timestamp }
    this.lastSwList = []; // [{ sender, name, count }]
    this.histories = new Map(); // jid -> [{ role, content }]
    this.stats = {
      received: 0,
      replied: 0,
      stickers: 0,
      images: 0,
      viewOnceSaved: 0,
      deletedSaved: 0
    };

    this._cacheSaveTimer = null;
    this.loadState();
    this.loadMessageCache();
    this.loadStatusCache();
    this._startCleanupTimer();
  }

  loadState() {
    try {
      const fullPath = path.resolve(config.dataFile);
      if (fs.existsSync(fullPath)) {
        const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        this.state = { ...this.state, ...raw };
      } else {
        this.saveState();
      }
    } catch {
      this.saveState();
    }
  }

  saveState() {
    try {
      const fullPath = path.resolve(config.dataFile);
      const dir = path.dirname(fullPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(fullPath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      // Ignore write failure on restricted fs
    }
  }

  _startCleanupTimer() {
    setInterval(() => {
      const now = Date.now();
      for (const [jid, exp] of this.pausedChats.entries()) {
        if (exp <= now) this.pausedChats.delete(jid);
      }
      // Bersihkan ID pesan bot yang lebih dari 30 menit
      for (const [id, ts] of this.botSentIds.entries()) {
        if (now - ts > 30 * 60 * 1000) this.botSentIds.delete(id);
      }
    }, 60 * 1000).unref();
  }

  // === TRACKER PESAN BOT (agar bisa bedakan balasan bot vs balasan manual owner) ===
  markBotSent(msgId) {
    if (!msgId) return;
    this.botSentIds.set(msgId, Date.now());
  }

  isBotSent(msgId) {
    return msgId ? this.botSentIds.has(msgId) : false;
  }

  // === PROTEKSI NOMOR OWNER / SELF ===
  registerSelfIds(ids = []) {
    if (!this.selfIds) this.selfIds = new Set();
    for (const raw of ids) {
      if (!raw) continue;
      const clean = String(raw).split('@')[0].split(':')[0];
      const norm = this.normalizeNumber(clean);
      if (clean) this.selfIds.add(clean);
      if (norm) this.selfIds.add(norm);
    }
  }

  isOwnerNumber(input = '') {
    if (!input) return false;
    const clean = String(input).split('@')[0].split(':')[0];
    const norm = this.normalizeNumber(clean);
    const ownerSet = new Set([
      this.normalizeNumber(this.state.ownerNumber),
      this.normalizeNumber(this.state.botNumber),
      this.normalizeNumber(config.ownerNumber),
      this.normalizeNumber(config.botNumber),
      ...(this.selfIds ? Array.from(this.selfIds) : [])
    ].filter(Boolean));
    return ownerSet.has(clean) || ownerSet.has(norm);
  }

  // === JEDA OTOMATIS PER CHAT ===
  pauseChat(jid, minutes = this.state.ownerPauseMinutes) {
    // Nomor owner sendiri TIDAK PERNAH dijeda
    if (this.isOwnerNumber(jid)) return false;
    const ms = Math.max(1, Number(minutes)) * 60 * 1000;
    this.pausedChats.set(jid, Date.now() + ms);
    return true;
  }

  resumeChat(jid) {
    return this.pausedChats.delete(jid);
  }

  resumeAllChats() {
    const count = this.pausedChats.size;
    this.pausedChats.clear();
    return count;
  }

  isChatPaused(jid) {
    // Nomor owner sendiri selalu bebas dari jeda
    if (this.isOwnerNumber(jid)) {
      this.pausedChats.delete(jid);
      return false;
    }
    const exp = this.pausedChats.get(jid);
    if (!exp) return false;
    if (Date.now() >= exp) {
      this.pausedChats.delete(jid);
      return false;
    }
    return true;
  }

  getPauseRemaining(jid) {
    if (this.isOwnerNumber(jid)) return 0;
    const exp = this.pausedChats.get(jid);
    if (!exp) return 0;
    const diff = exp - Date.now();
    return diff > 0 ? Math.ceil(diff / 1000) : 0;
  }

  getPausedList() {
    const now = Date.now();
    const list = [];
    for (const [jid, exp] of this.pausedChats.entries()) {
      if (exp > now && !this.isOwnerNumber(jid)) {
        list.push({ jid, remainingSec: Math.ceil((exp - now) / 1000) });
      }
    }
    return list;
  }

  // === NORMALISASI NOMOR (08xxx -> 628xxx) ===
  normalizeNumber(input = '') {
    let num = String(input).split('@')[0].split(':')[0].replace(/\D/g, '');
    if (!num) return '';
    if (num.startsWith('0')) num = '62' + num.slice(1);
    return num;
  }

  toJid(input = '') {
    const num = this.normalizeNumber(input);
    return num ? `${num}@s.whatsapp.net` : '';
  }

  // === MAPPING LID <-> NOMOR HP ===
  recordLidMapping(a, b) {
    if (!a || !b) return;
    if (!this.state.lidMap || typeof this.state.lidMap !== 'object') {
      this.state.lidMap = {};
    }
    const idA = this.normalizeNumber(a);
    const idB = this.normalizeNumber(b);
    if (!idA || !idB || idA === idB || idA.length < 7 || idB.length < 7) return;
    if (this.state.lidMap[idA] !== idB || this.state.lidMap[idB] !== idA) {
      this.state.lidMap[idA] = idB;
      this.state.lidMap[idB] = idA;
      this.saveState();
    }
  }

  resolveAliases(...inputs) {
    const out = new Set();
    const map = this.state.lidMap && typeof this.state.lidMap === 'object' ? this.state.lidMap : {};
    for (const raw of inputs) {
      if (!raw) continue;
      const num = this.normalizeNumber(raw);
      if (!num) continue;
      out.add(num);
      const mapped = map[num];
      if (mapped) out.add(this.normalizeNumber(mapped));
    }
    // Cek juga reverse lookup jika ada di values lidMap
    for (const [k, v] of Object.entries(map)) {
      if (out.has(k) && v) out.add(this.normalizeNumber(v));
      if (out.has(v) && k) out.add(this.normalizeNumber(k));
    }
    return Array.from(out).filter(Boolean);
  }

  // === BLACKLIST / AIOFF ===
  isBlacklisted(...jids) {
    if (jids.some((j) => this.isOwnerNumber(j))) return false;
    const aliases = this.resolveAliases(...jids);
    if (aliases.length === 0) return false;
    const blSet = new Set(
      (this.state.blacklist || [])
        .map((x) => this.normalizeNumber(x))
        .filter((x) => x && x.length >= 7)
    );
    return aliases.some((a) => blSet.has(a));
  }

  addBlacklist(input, extraAliases = []) {
    const allAliases = this.resolveAliases(input, ...extraAliases);
    if (allAliases.some((a) => this.isOwnerNumber(a))) return 'owner';
    const num = this.normalizeNumber(input);
    if (!num || num.length < 7) return 'invalid';

    // Simpan mapping lid <-> nomor jika ada lebih dari 1 alias
    if (extraAliases && extraAliases.length > 0) {
      for (const ex of extraAliases) {
        this.recordLidMapping(num, ex);
      }
    }

    // Bersihkan entri sampah pendek seperti "62"
    this.state.blacklist = (this.state.blacklist || []).filter(
      (x) => this.normalizeNumber(x).length >= 7
    );

    if (!this.isBlacklisted(num, ...extraAliases)) {
      this.state.blacklist.push(num);
      this.saveState();
      return true;
    }
    this.saveState();
    return false;
  }

  removeBlacklist(input, extraAliases = []) {
    const allAliases = this.resolveAliases(input, ...extraAliases);
    if (allAliases.some((a) => this.isOwnerNumber(a))) return 'owner';
    if (allAliases.length === 0) return false;
    const targetSet = new Set(allAliases);
    const before = this.state.blacklist.length;
    this.state.blacklist = (this.state.blacklist || []).filter((x) => {
      const n = this.normalizeNumber(x);
      return n.length >= 7 && !targetSet.has(n);
    });
    if (this.state.blacklist.length !== before) {
      this.saveState();
      return true;
    }
    return false;
  }

  // === CACHE PESAN PERSISTEN (untuk Anti Delete — tahan restart!) ===
  loadMessageCache() {
    try {
      if (!fs.existsSync(MSG_CACHE_FILE)) return;
      const raw = fs.readFileSync(MSG_CACHE_FILE, 'utf8');
      if (!raw) return;
      const arr = JSON.parse(raw, BufferJSON.reviver);
      if (!Array.isArray(arr)) return;
      for (const item of arr.slice(-MAX_PERSISTENT_CACHE)) {
        if (item && item.id && item.data) {
          this.messageCache.set(item.id, item.data);
        }
      }
    } catch {}
  }

  scheduleSaveMessageCache() {
    if (this._cacheSaveTimer) return;
    this._cacheSaveTimer = setTimeout(() => {
      this._cacheSaveTimer = null;
      this.saveMessageCacheNow();
    }, 1500);
  }

  saveMessageCacheNow() {
    try {
      const dir = path.dirname(MSG_CACHE_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const entries = Array.from(this.messageCache.entries())
        .slice(-MAX_PERSISTENT_CACHE)
        .map(([id, data]) => ({ id, data }));
      fs.writeFileSync(MSG_CACHE_FILE, JSON.stringify(entries, BufferJSON.replacer));
    } catch {}
  }

  cacheMessage(msg, meta = {}) {
    const id = msg?.key?.id;
    if (!id) return;
    const cap = Math.max(MAX_PERSISTENT_CACHE, Number(config.maxMessageCache || 0));
    if (this.messageCache.size >= cap) {
      const oldestKey = this.messageCache.keys().next().value;
      if (oldestKey) this.messageCache.delete(oldestKey);
    }
    this.messageCache.set(id, {
      msg,
      jid: msg.key.remoteJid,
      sender: meta.sender || msg.key.remoteJid,
      pushName: meta.pushName || '',
      text: meta.text || '',
      timestamp: Number(msg.messageTimestamp || Math.floor(Date.now() / 1000))
    });
    this.scheduleSaveMessageCache();
  }

  getCachedMessage(msgId) {
    return msgId ? this.messageCache.get(msgId) : null;
  }

  // === CACHE STORY / STATUS WA (untuk perintah .swd — 24 jam, tahan restart) ===
  loadStatusCache() {
    try {
      if (!fs.existsSync(SW_CACHE_FILE)) return;
      const raw = fs.readFileSync(SW_CACHE_FILE, 'utf8');
      if (!raw) return;
      const arr = JSON.parse(raw, BufferJSON.reviver);
      if (!Array.isArray(arr)) return;
      const cutoff = Math.floor(Date.now() / 1000) - SW_TTL_SEC;
      for (const item of arr.slice(-MAX_SW_CACHE)) {
        if (item && item.id && item.data && Number(item.data.timestamp || 0) >= cutoff) {
          this.statusCache.set(item.id, item.data);
        }
      }
    } catch {}
  }

  scheduleSaveStatusCache() {
    if (this._swSaveTimer) return;
    this._swSaveTimer = setTimeout(() => {
      this._swSaveTimer = null;
      this.saveStatusCacheNow();
    }, 1500);
  }

  saveStatusCacheNow() {
    try {
      const dir = path.dirname(SW_CACHE_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const cutoff = Math.floor(Date.now() / 1000) - SW_TTL_SEC;
      const entries = Array.from(this.statusCache.entries())
        .filter(([, data]) => Number(data.timestamp || 0) >= cutoff)
        .slice(-MAX_SW_CACHE)
        .map(([id, data]) => ({ id, data }));
      fs.writeFileSync(SW_CACHE_FILE, JSON.stringify(entries, BufferJSON.replacer));
    } catch {}
  }

  cacheStatus(msg, meta = {}) {
    const id = msg?.key?.id;
    const sender = meta.sender || msg?.key?.participant || '';
    if (!id || !sender) return;
    const cutoff = Math.floor(Date.now() / 1000) - SW_TTL_SEC;
    for (const [k, v] of this.statusCache.entries()) {
      if (Number(v.timestamp || 0) < cutoff) this.statusCache.delete(k);
    }
    if (this.statusCache.size >= MAX_SW_CACHE) {
      const oldestKey = this.statusCache.keys().next().value;
      if (oldestKey) this.statusCache.delete(oldestKey);
    }
    const ts = Number(meta.timestamp || msg.messageTimestamp || Math.floor(Date.now() / 1000));
    this.statusCache.set(id, {
      msg,
      sender,
      pushName: (meta.pushName || '').trim(),
      text: (meta.text || '').trim(),
      timestamp: ts
    });
    this.scheduleSaveStatusCache();
  }

  getSwSendersSorted() {
    const cutoff = Math.floor(Date.now() / 1000) - SW_TTL_SEC;
    const map = new Map(); // normSender -> { sender, name, count, items }
    for (const item of this.statusCache.values()) {
      if (Number(item.timestamp || 0) < cutoff) continue;
      const norm = this.normalizeNumber(item.sender) || item.sender;
      if (!map.has(norm)) {
        map.set(norm, {
          norm,
          sender: item.sender,
          name: item.pushName || ('+' + norm),
          count: 0,
          items: []
        });
      }
      const entry = map.get(norm);
      if (item.pushName && entry.name.startsWith('+')) entry.name = item.pushName;
      entry.count += 1;
      entry.items.push(item);
    }
    const list = Array.from(map.values()).sort((a, b) =>
      a.name.toLowerCase().localeCompare(b.name.toLowerCase(), 'id')
    );
    for (const entry of list) {
      entry.items.sort((a, b) => a.timestamp - b.timestamp);
    }
    this.lastSwList = list;
    return list;
  }

  getStatusesByIndex(indexOneBased) {
    const list = this.lastSwList.length > 0 ? this.lastSwList : this.getSwSendersSorted();
    const idx = Number(indexOneBased) - 1;
    if (isNaN(idx) || idx < 0 || idx >= list.length) return null;
    return list[idx];
  }


  // === RIWAYAT PERCAKAPAN AI ===
  getHistory(jid) {
    return this.histories.get(jid) || [];
  }

  addHistory(jid, role, content) {
    if (!content) return;
    const list = this.histories.get(jid) || [];
    list.push({ role, content: String(content) });
    if (list.length > config.maxHistoryPerChat) {
      list.splice(0, list.length - config.maxHistoryPerChat);
    }
    this.histories.set(jid, list);
  }

  clearHistory(jid) {
    return this.histories.delete(jid);
  }

  clearAllHistories() {
    const count = this.histories.size;
    this.histories.clear();
    return count;
  }
}

module.exports = new BotStore();
