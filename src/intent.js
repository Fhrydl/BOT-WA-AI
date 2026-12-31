const config = require('../config');

/**
 * Deteksi apakah pesan mengandung pertanyaan (untuk menentukan reply/quote & panjang jawaban)
 */
function isQuestion(text = '') {
  const clean = text.trim().toLowerCase();
  if (!clean) return false;
  if (clean.includes('?')) return true;

  const questionPatterns = [
    /^(apa|apakah|siapa|siapakah|dimana|di mana|kemana|ke mana|darimana|dari mana|kapan|kenapa|mengapa|bagaimana|gimana|berapa|mana|bisakah|bolehkah|maukah|ada yang tahu)\b/i,
    /\b(gimana ya|apa ya|siapa ya|kenapa ya|kapan ya|dimana ya|cara\s+\w+|bisa\s+gak|bisa\s+ga|bisa\s+tidak|tolong\s+jelaskan|jelasin|jelaskan|maksudnya|artinya|rekomendasi|bedanya|lebih\s+bagus)\b/i,
    /\b(what|who|where|when|why|how|which|can you|could you)\b/i
  ];
  return questionPatterns.some((re) => re.test(clean));
}

/**
 * Deteksi larangan keras: pertanyaan tentang model AI / API / provider / LLM
 */
function isAskingAboutModel(text = '') {
  const clean = text.trim().toLowerCase();
  if (!clean) return false;
  const patterns = [
    /\b(model\s*ai|ai\s*model|pakai\s*model|pake\s*model|model\s*apa|pake\s*ai\s*apa|pakai\s*ai\s*apa)\b/i,
    /\b(chatgpt|openai|gpt-?3|gpt-?4|gpt-?5|gemini|claude|anthropic|groq|llama|mistral|deepseek|qwen|gemma|mixtral)\b/i,
    /\b(api\s*key|apikey|provider\s*ai|engine\s*ai|otak\s*ai|llm\s*apa|sistem\s*ai|powered\s*by)\b/i
  ];
  return patterns.some((re) => re.test(clean));
}

/**
 * Deteksi pertanyaan identitas bot ("kamu siapa", "siapa ini")
 */
function isAskingIdentity(text = '') {
  const clean = text.trim().toLowerCase();
  const patterns = [
    /^(kamu|lu|lo|elu|ente|kalian|ini)\s+siapa\??$/i,
    /^(siapa|sapa)\s+(kamu|lu|lo|ini|namamu|nama kamu)\??$/i,
    /\b(kamu\s+ini\s+siapa|siapa\s+yang\s+buat|yang\s+buat\s+kamu|pembuat\s+kamu|owner\s+kamu)\b/i
  ];
  return patterns.some((re) => re.test(clean));
}

/**
 * Hitung jarak edit Levenshtein untuk toleransi typo perintah stiker / audio / video
 */
function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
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

function hasFuzzyToken(text, targets, maxDist = 2) {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  for (const w of words) {
    if (w.length < 2) continue;
    for (const t of targets) {
      if (w === t) return true;
      const limit = t.length <= 3 ? 1 : maxDist;
      if (Math.abs(w.length - t.length) <= limit && editDistance(w, t) <= limit) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Deteksi permintaan stiker / stiker video / audio-lagu tanpa prefix (toleran typo)
 */
function detectStickerRequest(text = '', hasImage = false, hasQuotedImage = false, hasVideo = false, hasQuotedVideo = false) {
  const raw = text.trim();
  const clean = raw.toLowerCase();
  const stickerTargets = ['stiker', 'sticker', 'stkr', 'siker', 'stker', 'stiekr', 'tikcer', 'stikernya'];
  const audioTargets = ['suara', 'suaranya', 'audio', 'lagu', 'lagunya', 'musik', 'music', 'sound', 'mp3', 'vn'];
  const cmdTargets = ['buat', 'buatkan', 'bikin', 'bikinin', 'jadiin', 'jadikan', 'ubah', 'ganti', 'generate', 'ambil', 'ekstrak', 'jadikn', 'bikn', 'buatin'];

  const hasStickerWord = hasFuzzyToken(clean, stickerTargets, 2);
  const hasAudioWord = hasFuzzyToken(clean, audioTargets, 2);
  const hasCmdWord = hasFuzzyToken(clean, cmdTargets, 2);
  const wordCount = clean.split(/\s+/).filter(Boolean).length;

  // 1. Jika ada VIDEO langsung atau reply video
  if (hasVideo || hasQuotedVideo) {
    const isShortCmd = wordCount > 0 && wordCount <= 10;
    const isQuestionOnly = isQuestion(clean) && !hasCmdWord && !hasStickerWord && !hasAudioWord;
    if (isQuestionOnly) return null;

    if (hasStickerWord && hasAudioWord) {
      return { type: 'video-to-sticker', withAudio: true };
    }
    if (hasStickerWord && (hasCmdWord || isShortCmd)) {
      return { type: 'video-to-sticker', withAudio: false };
    }
    if (hasAudioWord && (hasCmdWord || wordCount <= 4)) {
      return { type: 'video-to-audio' };
    }
    return null;
  }

  // 2. Jika ada GAMBAR langsung atau reply gambar
  if (hasImage || hasQuotedImage) {
    const isQuestionAboutSticker = isQuestion(clean) && !hasCmdWord;
    if (hasStickerWord && (wordCount <= 4 || hasCmdWord) && !isQuestionAboutSticker) {
      return { type: 'image-to-sticker' };
    }
    return null;
  }

  // 3. Tanpa media: stiker teks jika diawali perintah eksplisit (toleran typo ringan)
  const stickerWord = '(?:stiker|sticker|stkr|siker|stker|stiekr|stikerr|sitker|stikre|stikr)';
  const cmdRegex = new RegExp(
    `^(?:tolong\\s+|coba\\s+)?(?:buatkan|buat|buatin|bikinin|bikin|bikn|generate|jadiin|jadikan|jadikn)\\s+${stickerWord}(?:\\s+(?:tulisan|teks|kata))?\\s*[:\\-]?\\s*(.*)$`,
    'i'
  );
  const labelRegex = new RegExp(`^${stickerWord}\\s*[:\\-]\\s*(.+)$`, 'i');
  const bareStickerRegex = new RegExp(`^${stickerWord}$`, 'i');

  const cmdMatch = raw.match(cmdRegex);
  if (cmdMatch) {
    const promptText = (cmdMatch[1] || '').trim();
    if (promptText.length > 0 && promptText.length <= 120) {
      return { type: 'text-to-sticker', text: promptText };
    }
    if (promptText.length === 0) {
      return { type: 'need-media' };
    }
    return null;
  }

  const labelMatch = raw.match(labelRegex);
  if (labelMatch) {
    const promptText = (labelMatch[1] || '').trim();
    if (promptText.length > 0 && promptText.length <= 120) {
      return { type: 'text-to-sticker', text: promptText };
    }
    return null;
  }

  if (bareStickerRegex.test(clean) || (wordCount === 1 && hasStickerWord)) {
    return { type: 'need-media' };
  }

  return null;
}

/**
 * Deteksi permintaan generate gambar tanpa prefix
 */
function detectImageGenRequest(text = '') {
  const clean = text.trim();
  const patterns = [
    /^(?:tolong\s+|coba\s+)?(?:buatkan|buat|bikinin|bikin|generate|gambarkan|gambarin|lukiskan)\s+(?:gambar|foto|ilustrasi|image|art|wallpaper|poster|logo)\s+(?:tentang\s+|berupa\s+|yang\s+)?(.+)/i,
    /^(?:gambar|ilustrasi|image|generate)\s*:\s*(.+)/i,
    /^(?:tolong\s+|coba\s+)?gambarkan\s+(.+)/i
  ];

  for (const re of patterns) {
    const match = clean.match(re);
    if (match && match[1] && match[1].trim().length >= 3) {
      return match[1].trim();
    }
  }
  return null;
}

/**
 * Deteksi apakah pesan singkat (bukan pertanyaan)
 */
function isShortCasual(text = '') {
  const clean = text.trim();
  const words = clean.split(/\s+/).filter(Boolean);
  return words.length <= 4 && !isQuestion(clean);
}

/**
 * Jawaban aman untuk pertanyaan model AI (larangan keras)
 */
function getModelRefusalReply() {
  const replies = [
    `Maaf, itu tidak bisa saya bahas. Saya dibuat oleh ${config.ownerDisplay} untuk mempermudah orang lain.`,
    `Rahasia ya, yang jelas saya adalah asisten buatan ${config.ownerDisplay} untuk membantu mempermudah urusan kamu.`,
    `Bagian itu tidak bisa saya jawab. Cukup tahu saya dibuat oleh ${config.ownerDisplay} buat mempermudah orang lain.`
  ];
  return replies[Math.floor(Math.random() * replies.length)];
}

/**
 * Deteksi permintaan stiker BRAT tanpa prefix (contoh: "brat halo", "brat putih mantap", "stiker brat kamu lucu")
 */
function detectBratRequest(text = '') {
  const raw = text.trim();
  const patterns = [
    { re: /^(?:tolong\s+|coba\s+)?(?:buat(?:kan)?|bikin(?:in)?|stiker|sticker)?\s*brat\s*putih\s*[:\-]?\s+(.+)$/i, white: true },
    { re: /^(?:tolong\s+|coba\s+)?(?:buat(?:kan)?|bikin(?:in)?|stiker|sticker)?\s*bratputih\s*[:\-]?\s+(.+)$/i, white: true },
    { re: /^(?:tolong\s+|coba\s+)?(?:buat(?:kan)?|bikin(?:in)?|stiker|sticker)?\s*brat\s*white\s*[:\-]?\s+(.+)$/i, white: true },
    { re: /^(?:tolong\s+|coba\s+)?(?:buat(?:kan)?|bikin(?:in)?|stiker|sticker)?\s*brat\s*[:\-]?\s+(.+)$/i, white: false },
    { re: /^\.?bratputih\s+(.+)$/i, white: true },
    { re: /^\.?brat\s+(.+)$/i, white: false }
  ];

  for (const p of patterns) {
    const match = raw.match(p.re);
    if (match && match[1]) {
      const content = match[1].trim();
      if (content.length > 0 && content.length <= 160) {
        return { text: content, white: p.white };
      }
    }
  }
  return null;
}

/**
 * Jawaban aman untuk pertanyaan identitas
 */
function getIdentityReply() {
  return `Saya adalah asisten bot nya ${config.ownerDisplay}, dibuat untuk membantu mempermudah orang lain.`;
}

module.exports = {
  isQuestion,
  isAskingAboutModel,
  isAskingIdentity,
  detectStickerRequest,
  detectBratRequest,
  detectImageGenRequest,
  isShortCasual,
  getModelRefusalReply,
  getIdentityReply
};
