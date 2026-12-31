const config = require('../config');
const store = require('./store');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');
const ai = require('./ai');
const panel = require('./panel');

/**
 * Handler command kontrol penuh dari nomor WA sendiri (Owner Self-Control)
 */
async function handleOwnerCommand({ sock, msg, jid, text, sendBotMessage, logger, jadibot = null, subMeta = null }) {
  const prefix = (subMeta && subMeta.ownerPrefix) || store.state.ownerPrefix || config.ownerPrefix;
  const botName = (subMeta && subMeta.botName) || store.state.botName || config.botName;
  const ownerDisplay = (subMeta && subMeta.ownerDisplay) || store.state.ownerDisplay || config.ownerDisplay;
  if (!text.startsWith(prefix)) return false;

  const withoutPrefix = text.slice(prefix.length).trim();
  if (!withoutPrefix) return false;

  const parts = withoutPrefix.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const argText = parts.slice(1).join(' ').trim();
  const arg1 = (parts[1] || '').toLowerCase();

  const reply = async (content) => {
    try {
      await sendBotMessage(jid, { text: content }, { quoted: msg });
    } catch {
      await sendBotMessage(jid, { text: content });
    }
  };

  panel.log('CTRL', 'OWNER', `Command: ${prefix}${cmd} ${argText}`.trim());

  switch (cmd) {
    case 'menu':
    case 'help': {
      const menu = `*${botName} Control*

*Bot*
${prefix}on / ${prefix}off
${prefix}status
${prefix}restart
${prefix}jadibot [list|add|start|stop|restart|del]

*Chat*
${prefix}pause [menit]
${prefix}resume [all]
${prefix}jeda <menit>
${prefix}think <detik>
${prefix}clear [all]

*AI & Story*
${prefix}model [list|auto|set]
${prefix}aioff / ${prefix}aion [08xxx]
${prefix}listaioff
${prefix}swd [nomor]
${prefix}prompt <teks>
${prefix}resetprompt

*Keamanan*
${prefix}antiviewonce on/off
${prefix}antidelete on/off
${prefix}target self/chat
${prefix}block / ${prefix}unblock [no]`;
      await reply(menu);
      return true;
    }

    case 'status': {
      const info = ai.getModelSummary();
      const paused = store.getPausedList();
      const uptime = panel.formatUptime(Date.now() - store.startedAt);
      const statusText = `*${config.botName} Status*
AI        : ${store.state.enabled ? 'ON' : 'OFF'}
Model     : ${store.state.activeModel === 'auto' ? `AUTO (${info.total})` : store.state.activeModel}
AI-Off    : ${store.state.blacklist.length} nomor
Jeda      : ${store.state.ownerPauseMinutes}m (${paused.length} aktif)
Think     : ${store.state.thinkingDelaySec || 0} detik
View-Once : ${store.state.antiViewOnce ? 'ON' : 'OFF'}
Anti-Del  : ${store.state.antiDelete ? 'ON' : 'OFF'} (${store.state.resendTarget})
Uptime    : ${uptime}

*Sesi:* ${store.stats.received} masuk | ${store.stats.replied} balas | ${store.stats.viewOnceSaved} VO | ${store.stats.deletedSaved} del`;
      await reply(statusText);
      return true;
    }

    case 'on': {
      store.state.enabled = true;
      store.saveState();
      panel.log('OK', 'CTRL', 'Auto-reply AI DIAKTIFKAN');
      await reply(`${config.botName} diaktifkan. Auto-reply AI berjalan normal.`);
      return true;
    }

    case 'off': {
      store.state.enabled = false;
      store.saveState();
      panel.log('WARN', 'CTRL', 'Auto-reply AI DINONAKTIFKAN');
      await reply(`${config.botName} dinonaktifkan. Auto-reply AI dijeda sementara.`);
      return true;
    }

    case 'pause': {
      const minutes = parseInt(arg1, 10) || store.state.ownerPauseMinutes;
      store.pauseChat(jid, minutes);
      panel.log('PAUSE', 'CTRL', `Chat ${jid.split('@')[0]} di-jeda ${minutes} menit`);
      await reply(`Bot dijeda di chat ini selama ${minutes} menit.`);
      return true;
    }

    case 'resume': {
      if (arg1 === 'all') {
        const count = store.resumeAllChats();
        await reply(`Semua jeda dihapus (${count} chat aktif kembali).`);
      } else {
        const ok = store.resumeChat(jid);
        await reply(ok ? 'Bot di chat ini aktif kembali.' : 'Chat ini memang tidak sedang dijeda.');
      }
      return true;
    }

    case 'jeda': {
      const minutes = parseInt(arg1, 10);
      if (!minutes || minutes < 1 || minutes > 1440) {
        await reply(`Gunakan: ${prefix}jeda <menit> (contoh: ${prefix}jeda 10). Sekarang: ${store.state.ownerPauseMinutes} menit.`);
        return true;
      }
      store.state.ownerPauseMinutes = minutes;
      store.saveState();
      await reply(`Jeda otomatis saat ${config.ownerDisplay} membalas diubah menjadi ${minutes} menit.`);
      return true;
    }

    case 'think':
    case 'thinking':
    case 'berpikir': {
      const sec = Number(arg1);
      if (arg1 === '' || isNaN(sec) || sec < 0 || sec > 60) {
        await reply(`Gunakan: ${prefix}think <detik> (0 - 60). Sekarang: ${store.state.thinkingDelaySec || 0} detik.`);
        return true;
      }
      store.state.thinkingDelaySec = sec;
      store.saveState();
      await reply(
        sec === 0
          ? 'Timer "sedang berpikir" diset ke 0 detik (langsung edit begitu jawaban siap).'
          : `Timer "sedang berpikir" diset ke ${sec} detik.`
      );
      return true;
    }

    case 'clear': {
      if (arg1 === 'all') {
        const count = store.clearAllHistories();
        await reply(`Semua memori percakapan dihapus (${count} chat).`);
      } else {
        store.clearHistory(jid);
        await reply('Memori percakapan di chat ini sudah dibersihkan.');
      }
      return true;
    }

    case 'model': {
      if (ai.allModels.length === 0) await ai.fetchModels();

      if (!arg1) {
        const info = ai.getModelSummary();
        await reply(
          `*MODEL AI*\n• Mode aktif: ${store.state.activeModel}\n• Prioritas saat ini: ${info.activePreview}\n• Total tersedia: ${info.total} model\n\nGunakan:\n• ${prefix}model list\n• ${prefix}model set <no|id>\n• ${prefix}model auto`
        );
        return true;
      }

      if (arg1 === 'list' || arg1 === 'refresh') {
        if (arg1 === 'refresh') await ai.fetchModels();
        if (ai.chatModels.length === 0) {
          await reply('Daftar model kosong. Periksa GROQ_API_KEY di file .env.');
          return true;
        }
        const lines = ai.chatModels.map((m, i) => `${i + 1}. ${m}${store.state.activeModel === m ? ' ✅' : ''}`);
        await reply(`*DAFTAR MODEL CHAT (${ai.chatModels.length})*\n${lines.join('\n')}\n\nPilih dengan: ${prefix}model set <nomor>\nAtau otomatis: ${prefix}model auto`);
        return true;
      }

      if (arg1 === 'auto') {
        store.state.activeModel = 'auto';
        store.saveState();
        await reply('Mode model diubah ke AUTO (fallback otomatis semua model dari API key).');
        return true;
      }

      if (arg1 === 'set') {
        const targetArg = parts.slice(2).join(' ').trim();
        if (!targetArg) {
          await reply(`Gunakan: ${prefix}model set <nomor|id_model>`);
          return true;
        }
        let chosen = targetArg;
        const asNum = parseInt(targetArg, 10);
        if (!isNaN(asNum) && asNum >= 1 && asNum <= ai.chatModels.length) {
          chosen = ai.chatModels[asNum - 1];
        } else if (!ai.allModels.includes(targetArg)) {
          await reply(`Model "${targetArg}" tidak ditemukan di API key. Cek ${prefix}model list`);
          return true;
        }
        store.state.activeModel = chosen;
        store.saveState();
        await reply(`Model utama diubah ke: ${chosen} (tetap auto-fallback jika error).`);
        return true;
      }

      await reply(`Sub-perintah tidak dikenal. Gunakan ${prefix}model list / set / auto`);
      return true;
    }

    case 'antiviewonce': {
      if (arg1 === 'on' || arg1 === 'off') {
        store.state.antiViewOnce = arg1 === 'on';
        store.saveState();
        await reply(`Fitur Anti View-Once sekarang ${store.state.antiViewOnce ? 'ON' : 'OFF'}.`);
      } else {
        await reply(`Anti View-Once: ${store.state.antiViewOnce ? 'ON' : 'OFF'}\nUbah: ${prefix}antiviewonce on|off`);
      }
      return true;
    }

    case 'antidelete': {
      if (arg1 === 'on' || arg1 === 'off') {
        store.state.antiDelete = arg1 === 'on';
        store.saveState();
        await reply(`Fitur Anti Delete sekarang ${store.state.antiDelete ? 'ON' : 'OFF'}.`);
      } else {
        await reply(`Anti Delete: ${store.state.antiDelete ? 'ON' : 'OFF'}\nUbah: ${prefix}antidelete on|off`);
      }
      return true;
    }

    case 'target': {
      if (arg1 === 'self' || arg1 === 'chat') {
        store.state.resendTarget = arg1;
        store.saveState();
        await reply(`Target kirim ulang view-once & pesan terhapus: ${arg1.toUpperCase()}.`);
      } else {
        await reply(`Target sekarang: ${store.state.resendTarget.toUpperCase()}\nPilih: ${prefix}target self (ke nomor sendiri) atau ${prefix}target chat (ke chat pengirim).`);
      }
      return true;
    }

    case 'prompt': {
      if (!argText) {
        await reply(
          store.state.customPrompt
            ? `Instruksi tambahan aktif:\n${store.state.customPrompt}`
            : `Belum ada instruksi tambahan. Gunakan: ${prefix}prompt <teks>`
        );
        return true;
      }
      store.state.customPrompt = argText;
      store.saveState();
      await reply('Instruksi tambahan berhasil disimpan.');
      return true;
    }

    case 'resetprompt': {
      store.state.customPrompt = '';
      store.saveState();
      await reply('Instruksi tambahan direset ke default.');
      return true;
    }

    case 'aioff':
    case 'aiof':
    case 'block': {
      const rawTarget = argText ? argText : jid;
      const targetNum = store.normalizeNumber(rawTarget);
      if (!targetNum || targetNum.length < 7) {
        await reply(`Format: ${prefix}aioff 08xxx (jangan cuma kode negara).`);
        return true;
      }
      const extraAliases = [];
      if (!argText) {
        if (msg?.key?.senderPn) extraAliases.push(msg.key.senderPn);
        if (msg?.key?.remoteJidAlt) extraAliases.push(msg.key.remoteJidAlt);
      } else {
        try {
          const waRes = await sock.onWhatsApp(targetNum);
          if (waRes?.[0]?.jid) extraAliases.push(waRes[0].jid);
          if (waRes?.[0]?.lid) extraAliases.push(waRes[0].lid);
        } catch {}
      }
      if (store.isOwnerNumber(targetNum) || extraAliases.some((a) => store.isOwnerNumber(a))) {
        await reply('Nomor kamu sendiri tidak bisa di-aioff. AI tetap selalu aktif untuk nomor owner.');
        return true;
      }
      const added = store.addBlacklist(targetNum, extraAliases);
      await reply(
        added === 'invalid'
          ? `Nomor tidak valid. Format: ${prefix}aioff 08xxx`
          : added === true
            ? `AI dimatikan untuk ${targetNum}.`
            : `AI memang sudah mati untuk ${targetNum}.`
      );
      return true;
    }

    case 'aion':
    case 'unblock': {
      const rawTarget = argText ? argText : jid;
      const targetNum = store.normalizeNumber(rawTarget);
      if (!targetNum || targetNum.length < 7) {
        await reply(`Format: ${prefix}aion 08xxx`);
        return true;
      }
      const extraAliases = [];
      if (!argText) {
        if (msg?.key?.senderPn) extraAliases.push(msg.key.senderPn);
        if (msg?.key?.remoteJidAlt) extraAliases.push(msg.key.remoteJidAlt);
      } else {
        try {
          const waRes = await sock.onWhatsApp(targetNum);
          if (waRes?.[0]?.jid) extraAliases.push(waRes[0].jid);
          if (waRes?.[0]?.lid) extraAliases.push(waRes[0].lid);
        } catch {}
      }
      if (store.isOwnerNumber(targetNum) || extraAliases.some((a) => store.isOwnerNumber(a))) {
        await reply('Nomor kamu sendiri selalu aktif AI (tidak perlu .aion).');
        return true;
      }
      const removed = store.removeBlacklist(targetNum, extraAliases);
      await reply(
        removed === true
          ? `AI diaktifkan kembali untuk ${targetNum}.`
          : `Nomor ${targetNum} tidak ada di daftar AI-Off.`
      );
      return true;
    }

    case 'listaionaioff':
    case 'listaioff':
    case 'listai': {
      const offList = store.state.blacklist || [];
      if (offList.length === 0) {
        await reply(`*Daftar AI-Off*\nTidak ada nomor yang dimatikan. Semua nomor aktif AI (global: ${store.state.enabled ? 'ON' : 'OFF'}).`);
        return true;
      }
      const lines = offList.map((n, i) => `${i + 1}. ${n}`).join('\n');
      await reply(
        `*Daftar AI-Off (${offList.length})*\n${lines}\n\nGlobal AI: ${store.state.enabled ? 'ON' : 'OFF'}\nAktifkan kembali: ${prefix}aion <nomor>`
      );
      return true;
    }

    case 'swd':
    case 'sw':
    case 'story': {
      const targetJid = sock.user?.id
        ? `${sock.user.id.split(':')[0].split('@')[0]}@s.whatsapp.net`
        : store.toJid(store.state.ownerNumber || config.ownerNumber);

      if (!arg1) {
        const list = store.getSwSendersSorted();
        if (list.length === 0) {
          await reply('Belum ada Story WA (SW) tersimpan dalam 24 jam terakhir.');
          return true;
        }
        const lines = list.map((item, i) => `${i + 1}. ${item.name} (${item.count} SW)`);
        await reply(
          `*DAFTAR STORY WA (24 JAM)*\n` +
          lines.join('\n') +
          `\n\nBalas: *${prefix}swd <nomor>* untuk ambil semua SW dia.`
        );
        return true;
      }

      const num = parseInt(arg1, 10);
      if (!num || num < 1) {
        await reply(`Format: ${prefix}swd <nomor>\nKetik ${prefix}swd untuk lihat daftar nama.`);
        return true;
      }

      const chosen = store.getStatusesByIndex(num);
      if (!chosen) {
        await reply(`Nomor ${num} tidak ada di daftar. Ketik ${prefix}swd untuk lihat ulang daftarnya.`);
        return true;
      }

      await reply(`Mengirim ${chosen.items.length} SW dari *${chosen.name}* ke WA kamu...`);
      let sentCount = 0;
      for (let i = 0; i < chosen.items.length; i++) {
        const entry = chosen.items[i];
        const rawM = entry.msg?.message || {};
        const m = rawM.ephemeralMessage?.message || rawM.documentWithCaptionMessage?.message || rawM;
        const timeStr = new Date(entry.timestamp * 1000).toLocaleTimeString('id-ID', {
          hour12: false, hour: '2-digit', minute: '2-digit'
        });
        const caption =
          `*SW ${i + 1}/${chosen.items.length} — ${chosen.name}*\n` +
          `• Jam : ${timeStr}` +
          (entry.text ? `\n• Teks : ${entry.text}` : '');

        try {
          if (m.imageMessage) {
            const buf = await downloadMediaMessage({ ...entry.msg, message: m }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            await sendBotMessage(targetJid, { image: buf, mimetype: m.imageMessage.mimetype || 'image/jpeg', caption });
            sentCount++;
          } else if (m.videoMessage) {
            const buf = await downloadMediaMessage({ ...entry.msg, message: m }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            await sendBotMessage(targetJid, { video: buf, mimetype: m.videoMessage.mimetype || 'video/mp4', caption });
            sentCount++;
          } else if (m.audioMessage) {
            const buf = await downloadMediaMessage({ ...entry.msg, message: m }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
            await sendBotMessage(targetJid, { text: caption });
            await sendBotMessage(targetJid, { audio: buf, mimetype: m.audioMessage.mimetype || 'audio/ogg; codecs=opus', ptt: Boolean(m.audioMessage.ptt) });
            sentCount++;
          } else if (entry.text) {
            await sendBotMessage(targetJid, { text: caption });
            sentCount++;
          }
        } catch (err) {
          panel.log('WARN', 'SWD', `Gagal kirim SW #${i + 1} dari ${chosen.name}: ${err.message}`);
          await sendBotMessage(targetJid, { text: `${caption}\n(Media gagal diunduh: ${err.message})` });
        }
      }
      panel.log('OK', 'SWD', `Mengirim ${sentCount}/${chosen.items.length} SW dari ${chosen.name} ke owner.`);
      return true;
    }

    case 'jadibot': {
      if (!jadibot) {
        await reply('Modul jadibot belum aktif di bot ini.');
        return true;
      }
      const subAction = arg1 || 'list';
      const sessions = jadibot.listSessions();

      if (subAction === 'list') {
        if (sessions.length === 0) {
          await reply(
            `*JADI BOT (0)*
Belum ada sub-bot dibuat.

` +
            `Buat baru:
` +
            `• ${prefix}jadibot add <nama> <nomor> [pairing|qr]
` +
            `Kontrol:
` +
            `• ${prefix}jadibot start|stop|restart|del <no|id>`
          );
          return true;
        }
        const lines = sessions.map((s, i) => {
          const label = s.botName || s.name || `Bot ${i + 2}`;
          const codeHint = !s.connected && s.pairingCode ? ` | Kode: ${s.pairingCode}` : '';
          return `${i + 1}. *${label}* (${s.id})
   ${s.phone || '-'} • ${s.status}${codeHint}`;
        });
        await reply(
          `*DAFTAR JADI BOT (${sessions.length})*
${lines.join('\n')}

` +
          `Gunakan: ${prefix}jadibot start|stop|restart|del <nomor|id>`
        );
        return true;
      }

      if (subAction === 'add' || subAction === 'create') {
        const name = parts[2] || '';
        const phone = parts[3] || '';
        const method = (parts[4] || (phone ? 'pairing' : 'qr')).toLowerCase();
        if (!name) {
          await reply(`Format: ${prefix}jadibot add <nama> <nomor> [pairing|qr]\nContoh: ${prefix}jadibot add Bot2 081234567890 pairing`);
          return true;
        }
        try {
          const created = await jadibot.createSession({ name, phone, loginMethod: method });
          const note = created.loginMethod === 'pairing'
            ? 'Tunggu beberapa detik lalu cek kode pairing dengan ' + prefix + 'jadibot list atau buka web panel.'
            : 'Buka web dashboard untuk scan QR sub-bot ini.';
          await reply(`Sub-bot *${created.botName || created.name}* (${created.id}) berhasil dibuat.\n${note}`);
        } catch (err) {
          await reply(`Gagal membuat sub-bot: ${err.message}`);
        }
        return true;
      }

      const targetRef = parts[2] || '';
      if (!targetRef) {
        await reply(`Format: ${prefix}jadibot ${subAction} <nomor|id>\nLihat daftar: ${prefix}jadibot list`);
        return true;
      }

      let target = sessions.find((s) => s.id === targetRef);
      if (!target) {
        const idx = parseInt(targetRef, 10);
        if (!isNaN(idx) && idx >= 1 && idx <= sessions.length) target = sessions[idx - 1];
      }
      if (!target) {
        await reply(`Sub-bot "${targetRef}" tidak ditemukan. Cek ${prefix}jadibot list`);
        return true;
      }

      try {
        if (subAction === 'start') {
          await jadibot.startSession(target.id);
          await reply(`Sub-bot *${target.botName || target.name}* (${target.id}) dijalankan.`);
        } else if (subAction === 'stop') {
          jadibot.stopSession(target.id);
          await reply(`Sub-bot *${target.botName || target.name}* (${target.id}) dihentikan.`);
        } else if (subAction === 'restart') {
          await jadibot.restartSession(target.id);
          await reply(`Sub-bot *${target.botName || target.name}* (${target.id}) direstart.`);
        } else if (subAction === 'del' || subAction === 'delete' || subAction === 'hapus') {
          jadibot.deleteSession(target.id);
          await reply(`Sub-bot *${target.botName || target.name}* (${target.id}) dihapus.`);
        } else {
          await reply(`Sub-perintah tidak dikenal.\nGunakan: ${prefix}jadibot list|add|start|stop|restart|del`);
        }
      } catch (err) {
        await reply(`Gagal menjalankan .jadibot ${subAction}: ${err.message}`);
      }
      return true;
    }

    case 'restart': {
      await reply(`Merestart ${botName}...`);
      panel.log('WARN', 'CTRL', 'Owner meminta soft restart bot...');
      setTimeout(async () => {
        if (typeof global.restartFaiBot === 'function') {
          await global.restartFaiBot();
        }
      }, 1000);
      return true;
    }

    default: {
      const suggestions = findClosestCommands(cmd);
      if (suggestions.length > 0) {
        const lines = suggestions.map((s) => `• *${prefix}${s.usage}* — ${s.desc}`).join('\n');
        await reply(`Perintah *${prefix}${cmd}* tidak ada.\nMungkin maksudnya:\n${lines}`);
      } else {
        await reply(`Perintah *${prefix}${cmd}* tidak dikenal. Ketik *${prefix}menu* untuk daftar perintah.`);
      }
      return true;
    }
  }
}

const COMMAND_CATALOG = [
  { name: 'menu', usage: 'menu', desc: 'Daftar semua perintah' },
  { name: 'help', usage: 'help', desc: 'Daftar semua perintah' },
  { name: 'status', usage: 'status', desc: 'Cek status & statistik bot' },
  { name: 'jadibot', usage: 'jadibot [list|add|start|stop|restart|del]', desc: 'Kelola sub-bot WhatsApp' },
  { name: 'swd', usage: 'swd [nomor]', desc: 'Lihat & ambil Story WA (SW)' },
  { name: 'sw', usage: 'sw [nomor]', desc: 'Alias lihat & ambil Story WA' },
  { name: 'story', usage: 'story [nomor]', desc: 'Alias lihat & ambil Story WA' },
  { name: 'listaioff', usage: 'listaioff', desc: 'Alias daftar nomor AI-Off' },
  { name: 'listai', usage: 'listai', desc: 'Alias daftar nomor AI-Off' },
  { name: 'on', usage: 'on', desc: 'Nyalakan auto-reply AI' },
  { name: 'off', usage: 'off', desc: 'Matikan auto-reply AI' },
  { name: 'restart', usage: 'restart', desc: 'Restart bot' },
  { name: 'pause', usage: 'pause [menit]', desc: 'Jeda bot di chat ini' },
  { name: 'resume', usage: 'resume [all]', desc: 'Aktifkan lagi bot dari jeda' },
  { name: 'jeda', usage: 'jeda <menit>', desc: 'Atur durasi jeda owner balas' },
  { name: 'think', usage: 'think <detik>', desc: 'Atur timer teks sedang berpikir (0-60)' },
  { name: 'clear', usage: 'clear [all]', desc: 'Hapus memori percakapan AI' },
  { name: 'model', usage: 'model [list|auto|set]', desc: 'Kelola semua model AI' },
  { name: 'aioff', usage: 'aioff 08xxx', desc: 'Matikan AI untuk satu nomor' },
  { name: 'aion', usage: 'aion 08xxx', desc: 'Aktifkan AI untuk satu nomor' },
  { name: 'listaionaioff', usage: 'listaionaioff', desc: 'Lihat daftar nomor AI-Off' },
  { name: 'prompt', usage: 'prompt <teks>', desc: 'Tambah instruksi gaya bot' },
  { name: 'resetprompt', usage: 'resetprompt', desc: 'Reset instruksi tambahan' },
  { name: 'antiviewonce', usage: 'antiviewonce on/off', desc: 'Toggle kirim foto sekali lihat' },
  { name: 'antidelete', usage: 'antidelete on/off', desc: 'Toggle kirim pesan terhapus' },
  { name: 'target', usage: 'target self/chat', desc: 'Tujuan kirim pesan terhapus' },
  { name: 'block', usage: 'block [08xxx]', desc: 'Matikan AI untuk nomor' },
  { name: 'unblock', usage: 'unblock [08xxx]', desc: 'Aktifkan lagi nomor' }
];

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function findClosestCommands(input) {
  const q = String(input || '').toLowerCase();
  if (!q) return [];
  return COMMAND_CATALOG
    .map((item) => {
      const dist = levenshtein(q, item.name);
      const starts = item.name.startsWith(q) || q.startsWith(item.name) ? -1.5 : 0;
      const contains = item.name.includes(q) || q.includes(item.name) ? -0.8 : 0;
      return { ...item, score: dist + starts + contains, dist };
    })
    .filter((item) => item.dist <= 3 || item.name.includes(q) || q.includes(item.name))
    .sort((a, b) => a.score - b.score)
    .slice(0, 3);
}

module.exports = { handleOwnerCommand };
