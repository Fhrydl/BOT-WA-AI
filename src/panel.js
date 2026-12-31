const chalk = require('chalk');

const MAX_LOGS = 250;
const recentLogs = [];

function timestamp() {
  return new Date().toLocaleTimeString('id-ID', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function pad(str, len) {
  const plain = stripAnsi(str);
  if (plain.length >= len) return String(str);
  return String(str) + ' '.repeat(len - plain.length);
}

function printBanner(config, state, modelInfo) {
  const w = 62;
  const line = '═'.repeat(w);
  const sep = '─'.repeat(w);

  console.clear();
  console.log(chalk.cyan(`╔${line}╗`));
  console.log(chalk.cyan('║') + chalk.bold.white(pad(`        ${config.botName.toUpperCase()}  •  FHRYDL AI WHATSAPP ASSISTANT`, w)) + chalk.cyan('║'));
  console.log(chalk.cyan(`╠${line}╣`));

  const row = (label, value, color = chalk.white) => {
    const left = chalk.gray(`  ${label.padEnd(18)}: `);
    const right = color(value);
    console.log(chalk.cyan('║') + pad(left + right, w) + chalk.cyan('║'));
  };

  row('Nama Bot', config.botName, chalk.bold.cyan);
  row('Owner', `${config.ownerName} (${config.ownerDisplay})`, chalk.white);
  row('Nomor Bot', config.botNumber, chalk.green);
  row('Login Method', config.loginMethod.toUpperCase(), chalk.yellow);
  row('Auto-Reply AI', state.enabled ? 'AKTIF (ON)' : 'NONAKTIF (OFF)', state.enabled ? chalk.green : chalk.red);
  row('Mode Model', state.activeModel === 'auto' ? `AUTO (${modelInfo.activePreview || 'Memuat...'})` : state.activeModel, chalk.magenta);
  row('Total Model API', `${modelInfo.total || 0} model (${modelInfo.chat || 0} chat, ${modelInfo.vision || 0} vision)`, chalk.cyan);
  row('Jeda Owner Balas', `${state.ownerPauseMinutes} menit`, chalk.yellow);
  row('Anti View-Once', state.antiViewOnce ? 'AKTIF -> LANGSUNG OWNER' : 'NONAKTIF', state.antiViewOnce ? chalk.green : chalk.gray);
  row('Anti Delete', state.antiDelete ? `AKTIF -> ${state.resendTarget.toUpperCase()}` : 'NONAKTIF', state.antiDelete ? chalk.green : chalk.gray);
  row('Chat Grup', 'DIABAIKAN (Khusus Private Chat)', chalk.gray);

  console.log(chalk.cyan(`╠${sep}╣`));
  console.log(chalk.cyan('║') + pad(chalk.bold.white('  PANEL COMMANDS: ') + chalk.gray('status | models | on | off | clear | help'), w) + chalk.cyan('║'));
  console.log(chalk.cyan(`╚${line}╝\n`));
}

function log(level, tag, message) {
  const ts = timestamp();
  const time = chalk.gray(`[${ts}]`);
  const colors = {
    INFO: chalk.cyan,
    OK: chalk.green,
    WARN: chalk.yellow,
    ERR: chalk.red,
    MSG: chalk.blue,
    AI: chalk.magenta,
    MEDIA: chalk.greenBright,
    PAUSE: chalk.yellowBright,
    SEC: chalk.redBright,
    CTRL: chalk.cyanBright
  };
  const colorFn = colors[level] || chalk.white;
  const badge = colorFn(`[${tag.padEnd(8)}]`);
  const cleanMsg = stripAnsi(message);
  console.log(`${time} ${badge} ${message}`);

  recentLogs.push({
    time: ts,
    level: String(level || 'INFO'),
    tag: String(tag || 'SYS'),
    message: cleanMsg
  });
  if (recentLogs.length > MAX_LOGS) {
    recentLogs.splice(0, recentLogs.length - MAX_LOGS);
  }
}

function getRecentLogs(limit = 150) {
  const n = Math.max(1, Math.min(MAX_LOGS, Number(limit) || 150));
  return recentLogs.slice(-n);
}

function clearRecentLogs() {
  recentLogs.length = 0;
}

function printBox(title, lines, borderColor = chalk.cyan) {
  const maxLen = Math.max(
    title.length + 4,
    ...lines.map((l) => stripAnsi(l).length + 4),
    44
  );
  const bar = '─'.repeat(maxLen);
  console.log(borderColor(`┌${bar}┐`));
  console.log(borderColor('│ ') + chalk.bold.white(pad(title, maxLen - 2)) + borderColor(' │'));
  console.log(borderColor(`├${bar}┤`));
  for (const line of lines) {
    console.log(borderColor('│ ') + pad(line, maxLen - 2) + borderColor(' │'));
  }
  console.log(borderColor(`└${bar}┘`));
}

function formatUptime(ms) {
  const sec = Math.floor(ms / 1000);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts = [];
  if (d > 0) parts.push(`${d}h`);
  if (h > 0) parts.push(`${h}j`);
  if (m > 0) parts.push(`${m}m`);
  parts.push(`${s}d`);
  return parts.join(' ');
}

module.exports = {
  printBanner,
  log,
  getRecentLogs,
  clearRecentLogs,
  printBox,
  formatUptime,
  timestamp
};
