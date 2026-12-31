const http = require('http');
const crypto = require('crypto');
const config = require('../config');
const store = require('./store');
const ai = require('./ai');
const panel = require('./panel');

let server = null;
let lastQr = null;
let getSockFn = () => null;
let jadibotRef = null;
const authTokens = new Set();

function setLastQr(qr) {
  lastQr = qr || null;
}

function getWebPassword() {
  return String(store.state.webPassword || process.env.WEB_PASSWORD || 'faibot123');
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function isAuthed(req) {
  const cookies = parseCookies(req);
  if (cookies.faibot_token && authTokens.has(cookies.faibot_token)) return true;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ') && authTokens.has(auth.slice(7).trim())) return true;
  return false;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) {
        req.destroy();
        reject(new Error('Body terlalu besar'));
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('JSON tidak valid'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

const HTML_PAGE = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
<title>FaiBot • Control Panel</title>
<style>
  :root {
    --bg: #110f12;
    --card: rgba(27, 23, 30, 0.92);
    --border: rgba(232, 162, 178, 0.16);
    --border-strong: rgba(232, 162, 178, 0.34);
    --text: #f5efe6;
    --muted: #a69ba6;
    --sakura: #e8a2b2;
    --torii: #d94b43;
    --matcha: #8fb996;
    --kin: #dfb870;
    --sumi: #0b0a0c;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    color: var(--text);
    background-color: var(--bg);
    background-image:
      radial-gradient(ellipse 60% 45% at 88% 8%, rgba(232,162,178,0.14), transparent 70%),
      radial-gradient(ellipse 50% 40% at 12% 92%, rgba(217,75,67,0.10), transparent 72%),
      linear-gradient(180deg, rgba(255,255,255,0.015) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255,255,255,0.015) 1px, transparent 1px);
    background-size: auto, auto, 34px 34px, 34px 34px;
    padding: 16px 14px 40px;
  }
  .serif { font-family: Georgia, "Times New Roman", serif; }
  .wrap { max-width: 760px; margin: 0 auto; position: relative; }
  .petal {
    position: fixed; width: 10px; height: 10px; border-radius: 70% 0 70% 50%;
    background: rgba(232,162,178,0.28); pointer-events: none; z-index: 0;
    animation: drift 14s linear infinite;
  }
  @keyframes drift {
    0% { transform: translateY(-10vh) translateX(0) rotate(0deg); opacity: 0; }
    15% { opacity: 0.8; }
    85% { opacity: 0.6; }
    100% { transform: translateY(108vh) translateX(-45px) rotate(320deg); opacity: 0; }
  }
  .header {
    display: flex; justify-content: space-between; align-items: center;
    padding: 12px 14px; margin-bottom: 10px;
    background: var(--card); border: 1px solid var(--border);
    border-radius: 16px; position: relative; z-index: 1;
  }
  .brand { display: flex; align-items: center; gap: 11px; }
  .stamp {
    width: 38px; height: 38px; border-radius: 9px;
    border: 2px solid var(--torii); color: var(--torii);
    background: rgba(217,75,67,0.08);
    display: flex; align-items: center; justify-content: center;
    font-size: 20px; font-weight: 700; flex-shrink: 0;
    box-shadow: inset 0 0 0 1px rgba(217,75,67,0.2);
  }
  .title { font-size: 20px; font-weight: 700; letter-spacing: 0.03em; line-height: 1.1; }
  .subtitle { font-size: 11px; color: var(--muted); margin-top: 3px; }
  .badge {
    font-size: 11px; font-weight: 600; padding: 4px 10px;
    border-radius: 999px; border: 1px solid var(--border);
    background: rgba(255,255,255,0.04); color: var(--muted);
  }
  .badge.ok { background: rgba(143,185,150,0.16); border-color: rgba(143,185,150,0.45); color: #b6d8bc; }
  .badge.warn { background: rgba(223,184,112,0.15); border-color: rgba(223,184,112,0.45); color: #f0d093; }
  .badge.off { background: rgba(217,75,67,0.15); border-color: rgba(217,75,67,0.45); color: #f29d97; }

  .switcher {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    background: var(--card); border: 1px solid var(--border-strong);
    border-radius: 14px; padding: 10px 12px; margin-bottom: 12px;
    position: relative; z-index: 1;
  }
  .switcher-label { font-size: 12px; color: var(--sakura); font-weight: 600; white-space: nowrap; }
  .switcher select { flex: 1; font-weight: 600; padding: 8px 10px; }

  .tabs {
    display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px;
    margin-bottom: 12px; position: relative; z-index: 1;
  }
  .tab {
    background: var(--card); border: 1px solid var(--border); color: var(--muted);
    border-radius: 12px; padding: 9px 4px; text-align: center; cursor: pointer;
    font-size: 12px; font-weight: 600; transition: all .18s ease;
  }
  .tab.active {
    border-color: var(--sakura); color: var(--sakura);
    background: linear-gradient(180deg, rgba(232,162,178,0.14), rgba(27,23,30,0.95));
  }

  .card {
    background: var(--card); border: 1px solid var(--border);
    border-radius: 16px; padding: 15px; margin-bottom: 12px;
    position: relative; z-index: 1;
  }
  .card-head {
    display: flex; justify-content: space-between; align-items: center; gap: 8px;
    margin-bottom: 12px; padding-bottom: 8px;
    border-bottom: 1px solid rgba(232,162,178,0.12);
  }
  .card-head h2 { margin: 0; font-size: 13px; letter-spacing: 0.06em; color: var(--sakura); text-transform: uppercase; }
  .card-head span { font-size: 11px; color: var(--muted); }

  .grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 9px; }
  .stat {
    background: rgba(255,255,255,0.025); border: 1px solid rgba(232,162,178,0.09);
    border-radius: 12px; padding: 11px;
  }
  .stat .k { font-size: 11px; color: var(--muted); }
  .stat .v { font-size: 20px; font-weight: 700; margin-top: 3px; color: var(--text); }

  .row {
    display: flex; justify-content: space-between; align-items: center; gap: 10px;
    padding: 9px 0; border-bottom: 1px dashed rgba(232,162,178,0.1);
    font-size: 14px;
  }
  .row:last-child { border-bottom: 0; }

  .field { margin-bottom: 10px; }
  .field label { display: block; font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .field input, .field select, .field textarea { width: 100%; }
  .field textarea {
    min-height: 76px; resize: vertical;
    font: inherit; border-radius: 10px; border: 1px solid var(--border);
    background: var(--sumi); color: var(--text); padding: 9px 12px; outline: none;
  }

  button, select, input {
    font: inherit; border-radius: 10px; border: 1px solid var(--border);
    background: var(--sumi); color: var(--text); padding: 9px 12px;
    outline: none;
  }
  input:focus, select:focus, textarea:focus { border-color: var(--sakura); }
  button {
    cursor: pointer; font-weight: 600;
    background: rgba(232,162,178,0.18); border-color: var(--border-strong); color: var(--text);
  }
  button.primary { background: var(--torii); border-color: var(--torii); color: #fffaf5; }
  button.matcha { background: rgba(143,185,150,0.22); border-color: rgba(143,185,150,0.5); color: #d6edd9; }
  button.danger { background: rgba(217,75,67,0.2); border-color: rgba(217,75,67,0.5); color: #f6b2ad; }
  button.ghost { background: rgba(255,255,255,0.04); border-color: var(--border); color: var(--muted); }
  button.sm { padding: 6px 10px; font-size: 12px; border-radius: 8px; }

  .flex { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .flex input, .flex select { flex: 1; min-width: 130px; }

  .sub-card {
    background: rgba(12,10,14,0.6); border: 1px solid var(--border);
    border-radius: 14px; padding: 13px; margin-top: 10px;
  }
  .pair-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 24px; font-weight: 700; letter-spacing: 0.14em;
    color: var(--kin); background: rgba(223,184,112,0.1);
    border: 1px dashed rgba(223,184,112,0.45);
    border-radius: 10px; padding: 10px 14px; text-align: center; margin: 8px 0;
  }
  .list-item {
    display: flex; justify-content: space-between; align-items: center;
    padding: 8px 0; border-bottom: 1px dashed rgba(232,162,178,0.1); font-size: 14px;
  }
  .list-item:last-child { border-bottom: 0; }

  .log-box {
    background: #09080a; border: 1px solid var(--border);
    border-radius: 12px; padding: 10px; height: 390px; overflow-y: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px; line-height: 1.55;
  }
  .log-line { word-break: break-word; padding: 1px 0; }
  .log-time { color: #6e636e; margin-right: 6px; }
  .log-tag { font-weight: 700; margin-right: 6px; }
  .lvl-OK .log-tag { color: var(--matcha); }
  .lvl-WARN .log-tag { color: var(--kin); }
  .lvl-ERR .log-tag { color: #f2746c; }
  .lvl-SEC .log-tag { color: var(--sakura); }
  .lvl-MSG .log-tag { color: #8fb8e8; }
  .lvl-AI .log-tag { color: #c7a2e8; }
  .lvl-INFO .log-tag { color: #9fc5d0; }

  .login-box { max-width: 350px; margin: 16vh auto; text-align: center; }
  .toast {
    position: fixed; bottom: 18px; left: 50%; transform: translateX(-50%);
    background: #211c24; border: 1px solid var(--sakura); color: var(--text);
    padding: 10px 16px; border-radius: 12px; font-size: 13px; display: none; z-index: 99;
    box-shadow: 0 10px 30px rgba(0,0,0,0.45);
  }
  .hidden { display: none !important; }
  .note { font-size: 12px; color: var(--muted); margin-top: 6px; line-height: 1.45; }
</style>
</head>
<body>
<div class="petal" style="left:12%;animation-delay:0s;"></div>
<div class="petal" style="left:42%;animation-delay:4.5s;width:8px;height:8px;"></div>
<div class="petal" style="left:76%;animation-delay:9s;"></div>
<div class="petal" style="left:90%;animation-delay:2.2s;width:7px;height:7px;"></div>

<div class="wrap">
  <div id="loginView" class="card login-box">
    <div class="stamp serif" style="margin:0 auto 12px;">F</div>
    <div class="serif" style="font-size:22px;font-weight:700;letter-spacing:0.04em;">FaiBot Panel</div>
    <div style="font-size:12px;color:var(--muted);margin:4px 0 16px;">Kontrol Bot WhatsApp</div>
    <div class="flex">
      <input id="pwInput" type="password" placeholder="Masukkan password panel" onkeydown="if(event.key==='Enter')login()" />
      <button class="primary" onclick="login()">Masuk</button>
    </div>
    <div id="loginErr" style="color:#f29d97;font-size:12px;margin-top:9px;"></div>
  </div>

  <div id="appView" class="hidden">
    <div class="header">
      <div class="brand">
        <div class="stamp serif" id="headerStamp">F</div>
        <div>
          <div class="title serif" id="headerTitle">FaiBot</div>
          <div class="subtitle" id="botInfo">Memuat status...</div>
        </div>
      </div>
      <div class="flex" style="gap:6px;">
        <span id="connBadge" class="badge">OFFLINE</span>
        <button class="ghost sm" onclick="logout()">Keluar</button>
      </div>
    </div>

    <!-- SWITCH AKUN / BOT -->
    <div class="switcher">
      <span class="switcher-label">Akun Aktif:</span>
      <select id="botSwitch" onchange="onSwitchBot(this.value)">
        <option value="main">Bot Utama</option>
      </select>
    </div>

    <div class="tabs">
      <div class="tab active" data-tab="home" onclick="switchTab('home')">Utama</div>
      <div class="tab" data-tab="jadibot" onclick="switchTab('jadibot')">Jadi Bot</div>
      <div class="tab" data-tab="config" onclick="switchTab('config')">Config</div>
      <div class="tab" data-tab="aioff" onclick="switchTab('aioff')">AI-Off</div>
      <div class="tab" data-tab="logs" onclick="switchTab('logs')">Log</div>
    </div>

    <!-- TAB: UTAMA -->
    <div id="tab-home">
      <div class="card">
        <div class="card-head"><h2 class="serif">Statistik</h2><span id="subSummary">0 sub-bot</span></div>
        <div class="grid">
          <div class="stat"><div class="k">Pesan Masuk</div><div class="v" id="stRecv">0</div></div>
          <div class="stat"><div class="k">Dibalas AI</div><div class="v" id="stReply">0</div></div>
          <div class="stat"><div class="k">Stiker Dibuat</div><div class="v" id="stSticker">0</div></div>
          <div class="stat"><div class="k">ViewOnce / Del</div><div class="v" id="stSec">0 / 0</div></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2 class="serif" id="ctrlTitle">Kontrol Bot Utama</h2><span id="ctrlScope">Bot Utama</span></div>
        <div class="row">
          <span>Auto-Reply AI</span>
          <button id="btnEnabled" class="sm" onclick="toggleSelected('enabled')">ON</button>
        </div>
        <div class="row">
          <span>Anti View-Once (ke Owner)</span>
          <button id="btnVO" class="sm" onclick="toggleSelected('antiViewOnce')">ON</button>
        </div>
        <div class="row">
          <span>Anti Delete</span>
          <button id="btnDel" class="sm" onclick="toggleSelected('antiDelete')">ON</button>
        </div>
        <div class="row">
          <span>Model AI</span>
          <select id="modelSel" onchange="quickSaveModel(this.value)" style="max-width:58%;"></select>
        </div>
      </div>

      <div class="card" id="homeQuickMain">
        <div class="card-head"><h2 class="serif">Aksi Cepat</h2><span>Server</span></div>
        <div class="flex">
          <button class="ghost sm" onclick="action('resume')">Resume Semua Jeda</button>
          <button class="ghost sm" onclick="action('clear')">Hapus Memori Chat</button>
          <button class="ghost sm" onclick="action('refresh')">Muat Ulang Model</button>
          <button class="primary sm" onclick="action('restart')">Restart Bot Utama</button>
        </div>
      </div>

      <div class="card hidden" id="homeQuickSub">
        <div class="card-head"><h2 class="serif">Kontrol Sub-Bot</h2><span id="subQuickStatus">-</span></div>
        <div id="subQuickAuth"></div>
        <div class="flex" style="margin-top:8px;">
          <button class="ghost sm" onclick="jbAction(selectedBot,'start')">Start</button>
          <button class="ghost sm" onclick="jbAction(selectedBot,'stop')">Stop</button>
          <button class="ghost sm" onclick="jbAction(selectedBot,'restart')">Restart</button>
          <button class="danger sm" onclick="jbAction(selectedBot,'delete')">Hapus</button>
        </div>
      </div>
    </div>

    <!-- TAB: JADI BOT -->
    <div id="tab-jadibot" class="hidden">
      <div class="card">
        <div class="card-head"><h2 class="serif">Buat Jadi Bot</h2><span>Multi-Device</span></div>
        <div class="flex" style="margin-bottom:8px;">
          <input id="jbName" type="text" placeholder="Nama bot (misal: Bot Kedua)" />
          <input id="jbPhone" type="text" placeholder="Nomor WA (08xxx)" />
        </div>
        <div class="flex">
          <select id="jbMethod">
            <option value="pairing">Pairing Code (Rekomendasi)</option>
            <option value="qr">QR Code (Scan dari HP)</option>
          </select>
          <button class="primary" onclick="createSubBot()">+ Buat Bot</button>
        </div>
        <div class="note">
          Untuk <b>Pairing Code</b>: isi nomor WA lalu masukkan 8 digit kode di <i>Perangkat Tautan → Tautkan dengan nomor telepon</i>. Untuk <b>QR Code</b>: scan QR langsung dari kartu sub-bot.
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2 class="serif">Daftar Sub-Bot</h2><span id="jbCount">0 aktif</span></div>
        <div id="jbList" class="note">Belum ada sub-bot dibuat.</div>
      </div>
    </div>

    <!-- TAB: CONFIG LENGKAP -->
    <div id="tab-config" class="hidden">
      <div class="card">
        <div class="card-head"><h2 class="serif" id="cfgTitle">Config Bot Utama</h2><span id="cfgScope">Identitas &amp; Perilaku</span></div>
        <div class="grid">
          <div class="field">
            <label>Nama Bot</label>
            <input id="cfgBotName" type="text" placeholder="Contoh: FaiBot / Bot Kedua" />
          </div>
          <div class="field">
            <label>Prefix Perintah WA</label>
            <input id="cfgPrefix" type="text" placeholder="." maxlength="4" />
          </div>
          <div class="field">
            <label>Nama Owner</label>
            <input id="cfgOwnerName" type="text" placeholder="Contoh: Fahri" />
          </div>
          <div class="field">
            <label>Panggilan Owner (di Persona)</label>
            <input id="cfgOwnerDisplay" type="text" placeholder="Contoh: Fhrydl" />
          </div>
          <div class="field">
            <label>Jeda Manual Owner (menit)</label>
            <input id="cfgPause" type="number" min="1" />
          </div>
          <div class="field">
            <label>Timer Berpikir (detik)</label>
            <input id="cfgThink" type="number" min="0" max="60" />
          </div>
          <div class="field">
            <label>Model AI</label>
            <select id="cfgModel"></select>
          </div>
          <div class="field">
            <label>Target Anti Delete</label>
            <select id="cfgTarget">
              <option value="self">Kirim ke Owner (self)</option>
              <option value="chat">Kirim ke Chat Asal (chat)</option>
            </select>
          </div>
        </div>
        <div class="field">
          <label>Custom Prompt / Instruksi Tambahan</label>
          <textarea id="cfgPrompt" placeholder="Kosongkan untuk pakai persona default"></textarea>
        </div>

        <!-- GLOBAL-ONLY CONFIG (BOT UTAMA) -->
        <div id="cfgGlobalBox">
          <div class="card-head" style="margin-top:14px;"><h2 class="serif">Koneksi, API &amp; Keamanan</h2><span>Khusus Bot Utama</span></div>
          <div class="grid">
            <div class="field">
              <label>Nomor Bot Utama</label>
              <input id="cfgBotNumber" type="text" placeholder="628xxx" />
            </div>
            <div class="field">
              <label>Nomor Owner</label>
              <input id="cfgOwnerNumber" type="text" placeholder="628xxx" />
            </div>
            <div class="field">
              <label>Metode Login Bot Utama</label>
              <select id="cfgLoginMethod">
                <option value="qr">QR Code</option>
                <option value="pairing">Pairing Code</option>
              </select>
            </div>
            <div class="field">
              <label>Password Dashboard Web (opsional)</label>
              <input id="cfgWebPass" type="password" placeholder="Kosongkan jika tidak diubah" />
            </div>
          </div>
          <div class="field">
            <label>Groq API Key (kosongkan jika tidak diubah)</label>
            <input id="cfgApiKey" type="password" placeholder="gsk_..." />
          </div>
          <div class="field">
            <label>Groq Base URL</label>
            <input id="cfgBaseUrl" type="text" placeholder="https://api.groq.com/openai/v1" />
          </div>
          <div class="grid">
            <div class="field">
              <label>URL Generate Gambar</label>
              <input id="cfgImgUrl" type="text" placeholder="https://..." />
            </div>
            <div class="field">
              <label>API Key Generate Gambar</label>
              <input id="cfgImgKey" type="password" placeholder="Kosongkan jika tidak diubah" />
            </div>
          </div>
        </div>

        <div class="flex" style="margin-top:10px;">
          <button class="primary" onclick="saveFullConfig()">Simpan Config</button>
          <button class="ghost" onclick="loadConfigForm()">Reset Form</button>
        </div>
      </div>
    </div>

    <!-- TAB: AI-OFF -->
    <div id="tab-aioff" class="hidden">
      <div class="card">
        <div class="card-head"><h2 class="serif">Daftar AI-Off</h2><span>Berlaku Global</span></div>
        <div class="flex" style="margin-bottom:10px;">
          <input id="aioffInp" type="text" placeholder="Contoh: 081234567890" />
          <button class="primary" onclick="addAioff()">Matikan AI</button>
        </div>
        <div id="aioffList" class="note">Tidak ada nomor di daftar AI-Off.</div>
      </div>
    </div>

    <!-- TAB: LOGS -->
    <div id="tab-logs" class="hidden">
      <div class="card">
        <div class="card-head">
          <h2 class="serif">Live Log</h2>
          <div class="flex" style="gap:6px;">
            <select id="logFilter" onchange="loadLogs()" style="padding:4px 8px;font-size:12px;">
              <option value="ALL">Semua</option>
              <option value="JADIBOT">JADIBOT</option>
              <option value="MSG">MSG</option>
              <option value="SEC">SEC</option>
              <option value="OK">OK</option>
              <option value="WARN">WARN</option>
              <option value="ERR">ERR</option>
            </select>
            <button class="ghost sm" onclick="clearLogs()">Bersihkan</button>
          </div>
        </div>
        <div id="logBox" class="log-box">Memuat log...</div>
      </div>
    </div>
  </div>
</div>

<div id="toast" class="toast"></div>

<script>
let mainState = null;
let subBots = [];
let selectedBot = 'main';
let activeTab = 'home';

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg; el.style.display = 'block';
  setTimeout(() => el.style.display = 'none', 2600);
}

function esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

function switchTab(name) {
  activeTab = name;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === name));
  ['home','jadibot','config','aioff','logs'].forEach(t => {
    document.getElementById('tab-' + t).classList.toggle('hidden', t !== name);
  });
  if (name === 'jadibot') loadSubBots();
  if (name === 'config') loadConfigForm();
  if (name === 'logs') loadLogs();
}

function onSwitchBot(val) {
  selectedBot = val || 'main';
  renderSelectedBot();
  if (activeTab === 'config') loadConfigForm();
  toast(selectedBot === 'main' ? 'Beralih ke Bot Utama' : 'Beralih ke ' + (getSelectedSub()?.botName || 'Sub-Bot'));
}

function getSelectedSub() {
  if (selectedBot === 'main') return null;
  return subBots.find(s => s.id === selectedBot) || null;
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts
  });
  if (res.status === 401) {
    document.getElementById('appView').classList.add('hidden');
    document.getElementById('loginView').classList.remove('hidden');
    throw new Error('Unauthorized');
  }
  return res.json();
}

async function login() {
  const pw = document.getElementById('pwInput').value;
  const err = document.getElementById('loginErr');
  err.textContent = '';
  const res = await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pw })
  });
  const data = await res.json();
  if (!res.ok) { err.textContent = data.error || 'Password salah'; return; }
  document.getElementById('loginView').classList.add('hidden');
  document.getElementById('appView').classList.remove('hidden');
  await refreshAll();
}

async function logout() {
  await api('/api/logout', { method: 'POST' });
  document.getElementById('appView').classList.add('hidden');
  document.getElementById('loginView').classList.remove('hidden');
}

function setBtn(id, on) {
  const b = document.getElementById(id);
  b.textContent = on ? 'ON' : 'OFF';
  b.className = 'sm ' + (on ? 'matcha' : 'danger');
}

function populateBotSwitcher() {
  const sel = document.getElementById('botSwitch');
  const mainName = mainState?.botName || 'FaiBot';
  let opts = '<option value="main">Bot Utama — ' + esc(mainName) + '</option>';
  subBots.forEach((s, idx) => {
    const label = s.botName || s.name || ('Bot ' + (idx + 2));
    const st = s.connected ? 'ONLINE' : s.status;
    opts += '<option value="' + esc(s.id) + '">' + esc(label) + ' (' + esc(st) + ')</option>';
  });
  sel.innerHTML = opts;
  if (selectedBot !== 'main' && !subBots.some(s => s.id === selectedBot)) {
    selectedBot = 'main';
  }
  sel.value = selectedBot;
}

function renderSelectedBot() {
  if (!mainState) return;
  const sub = getSelectedSub();
  const displayName = sub ? (sub.botName || sub.name) : (mainState.botName || 'FaiBot');
  document.getElementById('headerTitle').textContent = displayName;
  document.getElementById('headerStamp').textContent = (displayName[0] || 'F').toUpperCase();

  const cb = document.getElementById('connBadge');
  if (!sub) {
    cb.textContent = mainState.connected ? 'ONLINE' : 'OFFLINE';
    cb.className = 'badge ' + (mainState.connected ? 'ok' : 'off');
    document.getElementById('botInfo').textContent = 'Utama • ' + (mainState.botId || '-') + ' • Uptime ' + mainState.uptime;
    document.getElementById('ctrlTitle').textContent = 'Kontrol ' + displayName;
    document.getElementById('ctrlScope').textContent = 'Bot Utama';
    setBtn('btnEnabled', mainState.enabled);
    setBtn('btnVO', mainState.antiViewOnce);
    setBtn('btnDel', mainState.antiDelete);
    document.getElementById('homeQuickMain').classList.remove('hidden');
    document.getElementById('homeQuickSub').classList.add('hidden');
  } else {
    const isOk = sub.connected;
    const isWait = ['WAITING_QR','WAITING_PAIRING','CONNECTING','RECONNECTING'].includes(sub.status);
    cb.textContent = sub.status;
    cb.className = 'badge ' + (isOk ? 'ok' : isWait ? 'warn' : 'off');
    document.getElementById('botInfo').textContent = 'Sub-Bot • ' + (sub.phone || 'Belum terhubung');
    document.getElementById('ctrlTitle').textContent = 'Kontrol ' + displayName;
    document.getElementById('ctrlScope').textContent = 'Sub-Bot';
    setBtn('btnEnabled', sub.enabled);
    setBtn('btnVO', sub.antiViewOnce);
    setBtn('btnDel', sub.antiDelete);
    document.getElementById('homeQuickMain').classList.add('hidden');
    document.getElementById('homeQuickSub').classList.remove('hidden');
    document.getElementById('subQuickStatus').textContent = sub.status;
    let authHtml = '';
    if (!sub.connected && sub.pairingCode) {
      authHtml = '<div class="pair-code">' + esc(sub.pairingCode) + '</div>' +
        '<button class="ghost sm" style="width:100%;" onclick="copyText(\\'' + esc(sub.pairingCode) + '\\')">Salin Kode Pairing</button>';
    } else if (!sub.connected && sub.qrSvg) {
      authHtml = '<div style="margin:8px 0;">' + sub.qrSvg + '</div>';
    }
    document.getElementById('subQuickAuth').innerHTML = authHtml;
  }

  const sel = document.getElementById('modelSel');
  const curModel = sub ? (sub.activeModel || 'auto') : (mainState.activeModel || 'auto');
  sel.innerHTML = '';
  for (const m of ['auto', ...(mainState.models || [])]) {
    const o = document.createElement('option');
    o.value = m; o.textContent = m === 'auto' ? 'AUTO' : m;
    if (curModel === m) o.selected = true;
    sel.appendChild(o);
  }
}

async function refreshAll() {
  try {
    const [d, jb] = await Promise.all([api('/api/status'), api('/api/jadibot')]);
    mainState = d;
    subBots = jb.sessions || [];
    document.getElementById('loginView').classList.add('hidden');
    document.getElementById('appView').classList.remove('hidden');
    document.getElementById('subSummary').textContent = (d.subBotOnline || 0) + '/' + (d.subBotTotal || 0) + ' sub-bot online';
    document.getElementById('stRecv').textContent = d.stats?.received || 0;
    document.getElementById('stReply').textContent = d.stats?.replied || 0;
    document.getElementById('stSticker').textContent = d.stats?.stickers || 0;
    document.getElementById('stSec').textContent = (d.stats?.viewOnceSaved || 0) + ' / ' + (d.stats?.deletedSaved || 0);
    populateBotSwitcher();
    renderSelectedBot();

    const list = document.getElementById('aioffList');
    if (!d.blacklist || d.blacklist.length === 0) {
      list.textContent = 'Tidak ada nomor di daftar AI-Off.';
    } else {
      list.innerHTML = d.blacklist.map(n =>
        '<div class="list-item"><span>' + esc(n) + '</span><button class="matcha sm" onclick="removeAioff(\\'' + esc(n) + '\\')">Aktifkan</button></div>'
      ).join('');
    }
  } catch {}
}

async function toggleSelected(key) {
  const sub = getSelectedSub();
  if (!sub) {
    await api('/api/setting', { method: 'POST', body: JSON.stringify({ key, value: !mainState[key] }) });
  } else {
    await api('/api/jadibot/setting', { method: 'POST', body: JSON.stringify({ id: sub.id, patch: { [key]: !sub[key] } }) });
  }
  toast('Pengaturan disimpan');
  refreshAll();
}

async function quickSaveModel(val) {
  const sub = getSelectedSub();
  if (!sub) {
    await api('/api/setting', { method: 'POST', body: JSON.stringify({ key: 'activeModel', value: val }) });
  } else {
    await api('/api/jadibot/setting', { method: 'POST', body: JSON.stringify({ id: sub.id, patch: { activeModel: val } }) });
  }
  toast('Model diubah ke ' + val);
  refreshAll();
}

async function loadConfigForm() {
  try {
    const d = await api('/api/config');
    const sub = getSelectedSub();
    const mSel = document.getElementById('cfgModel');
    mSel.innerHTML = '';
    for (const m of ['auto', ...(d.models || [])]) {
      const o = document.createElement('option');
      o.value = m; o.textContent = m === 'auto' ? 'AUTO' : m;
      mSel.appendChild(o);
    }

    if (!sub) {
      document.getElementById('cfgTitle').textContent = 'Config Bot Utama';
      document.getElementById('cfgScope').textContent = 'Bot Utama';
      document.getElementById('cfgGlobalBox').classList.remove('hidden');
      document.getElementById('cfgBotName').value = d.botName || '';
      document.getElementById('cfgPrefix').value = d.ownerPrefix || '.';
      document.getElementById('cfgOwnerName').value = d.ownerName || '';
      document.getElementById('cfgOwnerDisplay').value = d.ownerDisplay || '';
      document.getElementById('cfgPause').value = d.ownerPauseMinutes || 10;
      document.getElementById('cfgThink').value = d.thinkingDelaySec || 0;
      mSel.value = d.activeModel || 'auto';
      document.getElementById('cfgTarget').value = d.resendTarget || 'self';
      document.getElementById('cfgPrompt').value = d.customPrompt || '';
      document.getElementById('cfgBotNumber').value = d.botNumber || '';
      document.getElementById('cfgOwnerNumber').value = d.ownerNumber || '';
      document.getElementById('cfgLoginMethod').value = d.loginMethod || 'qr';
      document.getElementById('cfgBaseUrl').value = d.groqBaseUrl || '';
      document.getElementById('cfgImgUrl').value = d.imageGenUrl || '';
      document.getElementById('cfgApiKey').value = '';
      document.getElementById('cfgImgKey').value = '';
      document.getElementById('cfgWebPass').value = '';
    } else {
      document.getElementById('cfgTitle').textContent = 'Config ' + (sub.botName || sub.name);
      document.getElementById('cfgScope').textContent = 'Sub-Bot';
      document.getElementById('cfgGlobalBox').classList.add('hidden');
      document.getElementById('cfgBotName').value = sub.botName || sub.name || '';
      document.getElementById('cfgPrefix').value = sub.ownerPrefix || '.';
      document.getElementById('cfgOwnerName').value = sub.ownerName || '';
      document.getElementById('cfgOwnerDisplay').value = sub.ownerDisplay || '';
      document.getElementById('cfgPause').value = sub.ownerPauseMinutes || 10;
      document.getElementById('cfgThink').value = sub.thinkingDelaySec || 0;
      mSel.value = sub.activeModel || 'auto';
      document.getElementById('cfgTarget').value = sub.resendTarget || 'self';
      document.getElementById('cfgPrompt').value = sub.customPrompt || '';
    }
  } catch {}
}

async function saveFullConfig() {
  const sub = getSelectedSub();
  const common = {
    botName: document.getElementById('cfgBotName').value.trim(),
    ownerPrefix: document.getElementById('cfgPrefix').value.trim() || '.',
    ownerName: document.getElementById('cfgOwnerName').value.trim(),
    ownerDisplay: document.getElementById('cfgOwnerDisplay').value.trim(),
    ownerPauseMinutes: Number(document.getElementById('cfgPause').value) || 10,
    thinkingDelaySec: Number(document.getElementById('cfgThink').value) || 0,
    activeModel: document.getElementById('cfgModel').value,
    resendTarget: document.getElementById('cfgTarget').value,
    customPrompt: document.getElementById('cfgPrompt').value
  };

  if (!sub) {
    const payload = {
      ...common,
      botNumber: document.getElementById('cfgBotNumber').value.trim(),
      ownerNumber: document.getElementById('cfgOwnerNumber').value.trim(),
      loginMethod: document.getElementById('cfgLoginMethod').value,
      groqBaseUrl: document.getElementById('cfgBaseUrl').value.trim(),
      imageGenUrl: document.getElementById('cfgImgUrl').value.trim()
    };
    const ak = document.getElementById('cfgApiKey').value.trim();
    const ik = document.getElementById('cfgImgKey').value.trim();
    const wp = document.getElementById('cfgWebPass').value.trim();
    if (ak) payload.groqApiKey = ak;
    if (ik) payload.imageGenApiKey = ik;
    if (wp) payload.webPassword = wp;
    const r = await api('/api/config', { method: 'POST', body: JSON.stringify(payload) });
    toast(r.message || r.error || 'Config Bot Utama disimpan');
  } else {
    const r = await api('/api/jadibot/setting', { method: 'POST', body: JSON.stringify({ id: sub.id, patch: common }) });
    toast(r.ok ? ('Config ' + (common.botName || sub.name) + ' disimpan') : (r.error || 'Gagal menyimpan'));
  }
  await refreshAll();
  loadConfigForm();
}

async function addAioff() {
  const num = document.getElementById('aioffInp').value.trim();
  if (!num) return;
  const r = await api('/api/aioff', { method: 'POST', body: JSON.stringify({ number: num }) });
  toast(r.message || r.error || 'Selesai');
  if (r.ok) document.getElementById('aioffInp').value = '';
  refreshAll();
}

async function removeAioff(num) {
  const r = await api('/api/aion', { method: 'POST', body: JSON.stringify({ number: num }) });
  toast(r.message || r.error || 'Selesai');
  refreshAll();
}

async function action(name) {
  const r = await api('/api/action', { method: 'POST', body: JSON.stringify({ action: name }) });
  toast(r.message || 'Selesai');
  setTimeout(refreshAll, 900);
}

async function createSubBot() {
  const name = document.getElementById('jbName').value.trim();
  const phone = document.getElementById('jbPhone').value.trim();
  const loginMethod = document.getElementById('jbMethod').value;
  const r = await api('/api/jadibot/create', {
    method: 'POST',
    body: JSON.stringify({ name, phone, loginMethod })
  });
  if (!r.ok) { toast(r.error || 'Gagal membuat sub-bot'); return; }
  document.getElementById('jbName').value = '';
  document.getElementById('jbPhone').value = '';
  toast('Sub-bot dibuat! Tunggu QR / Kode Pairing...');
  setTimeout(loadSubBots, 1200);
}

async function jbAction(id, act) {
  if (act === 'delete' && !confirm('Hapus sub-bot ini beserta sesinya?')) return;
  const r = await api('/api/jadibot/action', {
    method: 'POST',
    body: JSON.stringify({ id, action: act })
  });
  toast(r.message || r.error || 'Selesai');
  if (act === 'delete' && selectedBot === id) selectedBot = 'main';
  setTimeout(refreshAll, 600);
  setTimeout(loadSubBots, 600);
}

async function jbToggle(id, key, val) {
  await api('/api/jadibot/setting', {
    method: 'POST',
    body: JSON.stringify({ id, patch: { [key]: val } })
  });
  toast('Pengaturan sub-bot disimpan');
  refreshAll();
  loadSubBots();
}

function selectAndConfig(id) {
  selectedBot = id;
  populateBotSwitcher();
  renderSelectedBot();
  switchTab('config');
}

function copyText(txt) {
  navigator.clipboard?.writeText(txt).then(() => toast('Kode disalin: ' + txt)).catch(() => toast(txt));
}

async function loadSubBots() {
  try {
    const d = await api('/api/jadibot');
    subBots = d.sessions || [];
    populateBotSwitcher();
    const online = subBots.filter(s => s.connected).length;
    document.getElementById('jbCount').textContent = online + '/' + subBots.length + ' online';
    const box = document.getElementById('jbList');
    if (subBots.length === 0) {
      box.innerHTML = '<div class="note">Belum ada sub-bot dibuat. Isi form di atas untuk menautkan WhatsApp lain.</div>';
      return;
    }
    box.innerHTML = subBots.map((s, i) => {
      const bCls = s.connected ? 'ok' : (['WAITING_QR','WAITING_PAIRING','CONNECTING','RECONNECTING'].includes(s.status)) ? 'warn' : 'off';
      let loginBlock = '';
      if (!s.connected && s.pairingCode) {
        loginBlock = '<div class="pair-code">' + esc(s.pairingCode) + '</div>' +
          '<button class="ghost sm" style="width:100%;margin-bottom:8px;" onclick="copyText(\\'' + esc(s.pairingCode) + '\\')">Salin Kode Pairing</button>';
      } else if (!s.connected && s.qrSvg) {
        loginBlock = '<div style="margin:10px 0;">' + s.qrSvg + '</div>' +
          '<div class="note" style="text-align:center;">Scan QR dari WhatsApp → Perangkat Tautan</div>';
      }
      const errBlock = s.lastError ? '<div class="note" style="color:#f29d97;">' + esc(s.lastError) + '</div>' : '';
      const display = s.botName || s.name || ('Bot ' + (i + 2));
      return '<div class="sub-card">' +
        '<div class="flex" style="justify-content:space-between;">' +
          '<div><b>' + esc(display) + '</b><div class="note" style="margin-top:2px;">' + esc(s.phone || 'Belum terhubung') + ' • ' + esc(s.loginMethod.toUpperCase()) + '</div></div>' +
          '<span class="badge ' + bCls + '">' + esc(s.status) + '</span>' +
        '</div>' +
        loginBlock + errBlock +
        '<div class="flex" style="margin-top:10px;">' +
          '<button class="sm ' + (s.enabled ? 'matcha' : 'danger') + '" onclick="jbToggle(\\'' + esc(s.id) + '\\',\\'enabled\\',' + (!s.enabled) + ')">AI: ' + (s.enabled ? 'ON' : 'OFF') + '</button>' +
          '<button class="sm ' + (s.antiViewOnce ? 'matcha' : 'ghost') + '" onclick="jbToggle(\\'' + esc(s.id) + '\\',\\'antiViewOnce\\',' + (!s.antiViewOnce) + ')">VO: ' + (s.antiViewOnce ? 'ON' : 'OFF') + '</button>' +
          '<button class="sm ' + (s.antiDelete ? 'matcha' : 'ghost') + '" onclick="jbToggle(\\'' + esc(s.id) + '\\',\\'antiDelete\\',' + (!s.antiDelete) + ')">Del: ' + (s.antiDelete ? 'ON' : 'OFF') + '</button>' +
        '</div>' +
        '<div class="flex" style="margin-top:8px;">' +
          '<button class="ghost sm" onclick="selectAndConfig(\\'' + esc(s.id) + '\\')">Atur Config</button>' +
          '<button class="ghost sm" onclick="jbAction(\\'' + esc(s.id) + '\\',\\'start\\')">Start</button>' +
          '<button class="ghost sm" onclick="jbAction(\\'' + esc(s.id) + '\\',\\'stop\\')">Stop</button>' +
          '<button class="ghost sm" onclick="jbAction(\\'' + esc(s.id) + '\\',\\'restart\\')">Restart</button>' +
          '<button class="danger sm" onclick="jbAction(\\'' + esc(s.id) + '\\',\\'delete\\')">Hapus</button>' +
        '</div>' +
      '</div>';
    }).join('');
  } catch {}
}

async function loadLogs() {
  try {
    const f = document.getElementById('logFilter').value;
    const d = await api('/api/logs');
    let logs = d.logs || [];
    if (f !== 'ALL') {
      logs = logs.filter(l => l.level === f || l.tag === f);
    }
    const box = document.getElementById('logBox');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    if (logs.length === 0) {
      box.innerHTML = '<div style="color:#6e636e;">Belum ada log untuk filter ini.</div>';
      return;
    }
    box.innerHTML = logs.map(l =>
      '<div class="log-line lvl-' + esc(l.level) + '">' +
        '<span class="log-time">[' + esc(l.time) + ']</span>' +
        '<span class="log-tag">[' + esc(l.tag) + ']</span>' +
        '<span>' + esc(l.message) + '</span>' +
      '</div>'
    ).join('');
    if (atBottom) box.scrollTop = box.scrollHeight;
  } catch {}
}

async function clearLogs() {
  await api('/api/logs/clear', { method: 'POST' });
  loadLogs();
  toast('Log tampilan dibersihkan');
}

refreshAll();
setInterval(() => {
  if (document.getElementById('appView').classList.contains('hidden')) return;
  if (activeTab === 'home' || activeTab === 'aioff') refreshAll();
  if (activeTab === 'jadibot') loadSubBots();
  if (activeTab === 'logs') loadLogs();
}, 3500);
</script>
</body>
</html>`;

function startWebDashboard(getSock, jadibot = null) {
  if (server) return server;
  getSockFn = getSock || (() => null);
  jadibotRef = jadibot || null;

  const port = Number(process.env.SERVER_PORT || process.env.PORT || 10027);
  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

      if (url.pathname === '/' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(HTML_PAGE);
        return;
      }

      if (url.pathname === '/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, bot: store.state.botName || config.botName });
      }

      if (url.pathname === '/api/login' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (String(body.password || '') !== getWebPassword()) {
          return sendJson(res, 401, { ok: false, error: 'Password salah' });
        }
        const token = crypto.randomBytes(24).toString('hex');
        authTokens.add(token);
        return sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': `faibot_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800` }
        );
      }

      if (url.pathname === '/api/logout' && req.method === 'POST') {
        const cookies = parseCookies(req);
        if (cookies.faibot_token) authTokens.delete(cookies.faibot_token);
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'faibot_token=; Path=/; Max-Age=0' });
      }

      if (!isAuthed(req)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }

      if (url.pathname === '/api/status' && req.method === 'GET') {
        const sock = getSockFn();
        const subs = jadibotRef ? jadibotRef.listSessions() : [];
        return sendJson(res, 200, {
          ok: true,
          botName: store.state.botName || config.botName,
          connected: Boolean(sock?.user),
          botId: sock?.user?.id ? sock.user.id.split(':')[0] : '',
          uptime: panel.formatUptime(Date.now() - store.startedAt),
          enabled: Boolean(store.state.enabled),
          antiViewOnce: Boolean(store.state.antiViewOnce),
          antiDelete: Boolean(store.state.antiDelete),
          activeModel: store.state.activeModel || 'auto',
          models: ai.allModels || [],
          ownerPauseMinutes: store.state.ownerPauseMinutes,
          thinkingDelaySec: store.state.thinkingDelaySec || 0,
          blacklist: store.state.blacklist || [],
          pausedCount: store.getPausedList().length,
          stats: store.stats,
          subBotTotal: subs.length,
          subBotOnline: subs.filter((s) => s.connected).length,
          hasQr: Boolean(lastQr)
        });
      }

      if (url.pathname === '/api/config' && req.method === 'GET') {
        return sendJson(res, 200, {
          ok: true,
          botName: store.state.botName || config.botName,
          ownerName: store.state.ownerName || config.ownerName,
          ownerDisplay: store.state.ownerDisplay || config.ownerDisplay,
          ownerPrefix: store.state.ownerPrefix || config.ownerPrefix,
          botNumber: store.state.botNumber || config.botNumber,
          ownerNumber: store.state.ownerNumber || config.ownerNumber,
          loginMethod: store.state.loginMethod || config.loginMethod,
          activeModel: store.state.activeModel || 'auto',
          models: ai.allModels || [],
          ownerPauseMinutes: store.state.ownerPauseMinutes,
          thinkingDelaySec: store.state.thinkingDelaySec || 0,
          resendTarget: store.state.resendTarget || 'self',
          customPrompt: store.state.customPrompt || '',
          groqBaseUrl: store.state.groqBaseUrl || config.groqBaseUrl,
          imageGenUrl: store.state.imageGenUrl || ''
        });
      }

      if (url.pathname === '/api/config' && req.method === 'POST') {
        const b = await readJsonBody(req);
        if (typeof b.botName === 'string' && b.botName.trim()) store.state.botName = b.botName.trim().slice(0, 40);
        if (typeof b.ownerName === 'string') store.state.ownerName = b.ownerName.trim().slice(0, 40);
        if (typeof b.ownerDisplay === 'string') store.state.ownerDisplay = b.ownerDisplay.trim().slice(0, 40);
        if (typeof b.ownerPrefix === 'string' && b.ownerPrefix.trim()) store.state.ownerPrefix = b.ownerPrefix.trim().slice(0, 4);
        if (typeof b.botNumber === 'string' && b.botNumber.trim()) store.state.botNumber = b.botNumber.replace(/\D/g, '');
        if (typeof b.ownerNumber === 'string' && b.ownerNumber.trim()) store.state.ownerNumber = b.ownerNumber.replace(/\D/g, '');
        if (b.loginMethod === 'qr' || b.loginMethod === 'pairing') store.state.loginMethod = b.loginMethod;
        if (typeof b.activeModel === 'string' && b.activeModel.trim()) store.state.activeModel = b.activeModel.trim();
        if (b.ownerPauseMinutes !== undefined) store.state.ownerPauseMinutes = Math.max(1, parseInt(b.ownerPauseMinutes, 10) || 10);
        if (b.thinkingDelaySec !== undefined) store.state.thinkingDelaySec = Math.min(60, Math.max(0, Number(b.thinkingDelaySec) || 0));
        if (b.resendTarget === 'self' || b.resendTarget === 'chat') store.state.resendTarget = b.resendTarget;
        if (typeof b.customPrompt === 'string') store.state.customPrompt = b.customPrompt.slice(0, 2000);
        if (typeof b.groqBaseUrl === 'string' && b.groqBaseUrl.trim()) store.state.groqBaseUrl = b.groqBaseUrl.trim();
        if (typeof b.imageGenUrl === 'string') store.state.imageGenUrl = b.imageGenUrl.trim();
        if (typeof b.groqApiKey === 'string' && b.groqApiKey.trim()) {
          store.state.groqApiKey = b.groqApiKey.trim();
          await ai.fetchModels();
        }
        if (typeof b.imageGenApiKey === 'string' && b.imageGenApiKey.trim()) store.state.imageGenApiKey = b.imageGenApiKey.trim();
        if (typeof b.webPassword === 'string' && b.webPassword.trim()) store.state.webPassword = b.webPassword.trim();
        store.saveState();
        panel.log('OK', 'CONFIG', 'Config Bot Utama diperbarui lewat web dashboard.');
        return sendJson(res, 200, { ok: true, message: 'Config Bot Utama tersimpan.' });
      }

      if (url.pathname === '/api/logs' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, logs: panel.getRecentLogs(200) });
      }

      if (url.pathname === '/api/logs/clear' && req.method === 'POST') {
        panel.clearRecentLogs();
        return sendJson(res, 200, { ok: true });
      }

      if (url.pathname === '/api/jadibot' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, sessions: jadibotRef ? jadibotRef.listSessions() : [] });
      }

      if (url.pathname === '/api/jadibot/create' && req.method === 'POST') {
        if (!jadibotRef) return sendJson(res, 500, { ok: false, error: 'Modul jadibot belum aktif' });
        const body = await readJsonBody(req);
        try {
          const created = await jadibotRef.createSession(body);
          return sendJson(res, 200, { ok: true, session: created });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (url.pathname === '/api/jadibot/action' && req.method === 'POST') {
        if (!jadibotRef) return sendJson(res, 500, { ok: false, error: 'Modul jadibot belum aktif' });
        const { id, action } = await readJsonBody(req);
        try {
          if (action === 'start') {
            await jadibotRef.startSession(id);
            return sendJson(res, 200, { ok: true, message: 'Sub-bot dijalankan' });
          }
          if (action === 'stop') {
            jadibotRef.stopSession(id);
            return sendJson(res, 200, { ok: true, message: 'Sub-bot dihentikan' });
          }
          if (action === 'restart') {
            await jadibotRef.restartSession(id);
            return sendJson(res, 200, { ok: true, message: 'Sub-bot direstart' });
          }
          if (action === 'delete') {
            jadibotRef.deleteSession(id);
            return sendJson(res, 200, { ok: true, message: 'Sub-bot dihapus' });
          }
          return sendJson(res, 400, { ok: false, error: 'Aksi tidak dikenal' });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (url.pathname === '/api/jadibot/setting' && req.method === 'POST') {
        if (!jadibotRef) return sendJson(res, 500, { ok: false, error: 'Modul jadibot belum aktif' });
        const { id, patch } = await readJsonBody(req);
        try {
          const updated = jadibotRef.updateSession(id, patch);
          return sendJson(res, 200, { ok: true, session: updated });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }

      if (url.pathname === '/api/setting' && req.method === 'POST') {
        const { key, value } = await readJsonBody(req);
        if (['enabled', 'antiViewOnce', 'antiDelete'].includes(key)) {
          store.state[key] = Boolean(value);
          store.saveState();
          return sendJson(res, 200, { ok: true, message: `${key} = ${store.state[key] ? 'ON' : 'OFF'}` });
        }
        if (key === 'activeModel') {
          store.state.activeModel = String(value || 'auto');
          store.saveState();
          return sendJson(res, 200, { ok: true, message: `Model diubah ke ${store.state.activeModel}` });
        }
        if (key === 'ownerPauseMinutes') {
          const m = Math.max(1, parseInt(value, 10) || 10);
          store.state.ownerPauseMinutes = m;
          store.saveState();
          return sendJson(res, 200, { ok: true, message: `Jeda manual: ${m} menit` });
        }
        if (key === 'thinkingDelaySec') {
          const s = Math.min(60, Math.max(0, Number(value) || 0));
          store.state.thinkingDelaySec = s;
          store.saveState();
          return sendJson(res, 200, { ok: true, message: `Timer berpikir: ${s} detik` });
        }
        return sendJson(res, 400, { ok: false, error: 'Setting tidak dikenal' });
      }

      if (url.pathname === '/api/aioff' && req.method === 'POST') {
        const { number } = await readJsonBody(req);
        const r = store.addBlacklist(number);
        if (r === 'owner') return sendJson(res, 400, { ok: false, error: 'Nomor owner tidak bisa di-aioff.' });
        if (r === 'invalid') return sendJson(res, 400, { ok: false, error: 'Nomor tidak valid (minimal 7 digit).' });
        return sendJson(res, 200, { ok: true, message: r ? 'AI dimatikan.' : 'Sudah ada di daftar AI-Off.' });
      }

      if (url.pathname === '/api/aion' && req.method === 'POST') {
        const { number } = await readJsonBody(req);
        const r = store.removeBlacklist(number);
        if (r === 'owner') return sendJson(res, 400, { ok: false, error: 'Nomor owner selalu aktif.' });
        return sendJson(res, 200, { ok: true, message: r ? 'AI diaktifkan kembali.' : 'Nomor tidak ada di daftar.' });
      }

      if (url.pathname === '/api/action' && req.method === 'POST') {
        const { action } = await readJsonBody(req);
        if (action === 'resume') {
          const n = store.resumeAllChats();
          return sendJson(res, 200, { ok: true, message: `Jeda dihapus (${n} chat)` });
        }
        if (action === 'clear') {
          const n = store.clearAllHistories();
          return sendJson(res, 200, { ok: true, message: `Memori dibersihkan (${n} chat)` });
        }
        if (action === 'refresh') {
          await ai.fetchModels();
          return sendJson(res, 200, { ok: true, message: `${ai.allModels.length} model dimuat` });
        }
        if (action === 'restart') {
          sendJson(res, 200, { ok: true, message: 'Merestart bot...' });
          if (typeof global.restartFaiBot === 'function') {
            setTimeout(() => global.restartFaiBot(), 200);
          }
          return;
        }
        return sendJson(res, 400, { ok: false, error: 'Aksi tidak dikenal' });
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  server.listen(port, '0.0.0.0', () => {
    panel.log('OK', 'WEB', `Dashboard aktif di port ${port} (default pass: faibot123)`);
  });

  return server;
}

module.exports = { startWebDashboard, setLastQr };
