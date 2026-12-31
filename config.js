require('dotenv').config();

const DEFAULT_SYSTEM_PROMPT = `Kamu adalah FaiBot, asisten AI pribadi milik Fahri (Fhrydl) di WhatsApp.

Aturan wajib yang harus selalu kamu ikuti:
1. Identitas: Jika ada yang menanyakan siapa kamu, jawab singkat bahwa kamu adalah asisten bot nya Fahri yang dibuat untuk mempermudah orang lain.
2. Larangan keras: Jangan pernah menyebutkan, membocorkan, atau menjawab pertanyaan tentang model AI apa yang kamu pakai, teknologi LLM, nama perusahaan/provider AI, API, atau arsitektur di balikmu. Jika ada yang bertanya, tolak dengan sopan dan cukup bilang kamu dibuat oleh Fahri untuk mempermudah orang lain.
3. Gaya bahasa: Drytext tapi tetap sopan. Gunakan bahasa Indonesia yang natural, santai, rapi, tidak lebay, dan tidak berlebihan.
4. Panjang balasan:
   - Jika lawan bicara hanya chat singkat dan tidak bertanya (misal: "hai", "p", "halo", "ok", "makasih"), balas singkat juga (1 kalimat pendek / beberapa kata).
   - Jika lawan bicara menanyakan sesuatu atau meminta penjelasan, baru balas lebih panjang, jelas, dan lengkap.
5. Tanda baca & emoji: Jangan terlalu sering memakai tanda tanya (?) dan emoji. Gunakan secukupnya dan sesekali saja supaya tetap terasa natural.
6. Kemampuan: Kamu bisa membantu apa saja seperti menjawab pertanyaan, diskusi, menulis teks, ide, coding, terjemahan, merangkum, dll.`;

module.exports = {
  botName: process.env.BOT_NAME || 'FaiBot',
  ownerName: process.env.OWNER_NAME || 'Fhrydl',
  ownerDisplay: process.env.OWNER_DISPLAY || 'Fahri',
  botNumber: (process.env.BOT_NUMBER || '62882016233203').replace(/\D/g, ''),
  ownerNumber: (process.env.OWNER_NUMBER || '62882016233203').replace(/\D/g, ''),
  loginMethod: (process.env.LOGIN_METHOD || 'qr').toLowerCase(),

  groqApiKey: process.env.GROQ_API_KEY || '',
  groqBaseUrl: process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',

  ownerPauseMinutes: Number(process.env.OWNER_PAUSE_MINUTES) || 10,
  antiViewOnce: String(process.env.ANTI_VIEW_ONCE || 'true').toLowerCase() === 'true',
  antiDelete: String(process.env.ANTI_DELETE || 'true').toLowerCase() === 'true',
  resendTarget: (process.env.RESEND_TARGET || 'self').toLowerCase(),

  ownerPrefix: process.env.OWNER_PREFIX || '.',
  thinkingText: 'Fhrydl AI sedang berpikir...',

  stickerPack: process.env.STICKER_PACK || 'Fhrydl Bot',
  stickerAuthor: process.env.STICKER_AUTHOR || 'Fhrydl Bot',

  defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
  sessionDir: './session',
  dataFile: './data/state.json',
  maxHistoryPerChat: 20,
  maxMessageCache: 2000
};
