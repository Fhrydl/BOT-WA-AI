const axios = require('axios');
const FormData = require('form-data');
const config = require('../config');
const store = require('./store');
const panel = require('./panel');

class GroqAI {
  constructor() {
    this.allModels = [];
    this.chatModels = [];
    this.visionModels = [];
    this.audioModels = [];
    this.lastFetched = 0;
  }

  get apiKey() {
    return store.state.groqApiKey || config.groqApiKey || '';
  }

  get baseUrl() {
    return (store.state.groqBaseUrl || config.groqBaseUrl).replace(/\/$/, '');
  }

  get headers() {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json'
    };
  }

  /**
   * Ambil SEMUA model yang tersedia dari API key Groq
   */
  async fetchModels() {
    if (!this.apiKey) {
      panel.log('ERR', 'AI', 'API key belum diisi — ketik di panel: set apikey <GROQ_API_KEY>');
      return [];
    }

    try {
      const res = await axios.get(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        timeout: 15000
      });

      const list = Array.isArray(res.data?.data) ? res.data.data : [];
      this.allModels = list
        .map((m) => m.id)
        .filter(Boolean)
        .sort();

      // Klasifikasi otomatis
      const nonChatKeywords = ['whisper', 'tts', 'playai', 'orpheus', 'guard', 'distil-whisper', 'embed'];
      const visionKeywords = ['vision', 'scout', 'maverick', 'llama-4', 'llava', 'pixtral'];

      this.chatModels = this.allModels.filter(
        (id) => !nonChatKeywords.some((kw) => id.toLowerCase().includes(kw))
      );

      this.visionModels = this.chatModels.filter((id) =>
        visionKeywords.some((kw) => id.toLowerCase().includes(kw))
      );

      this.audioModels = this.allModels.filter((id) =>
        id.toLowerCase().includes('whisper')
      );

      // Prioritaskan model chat terbaik di urutan awal untuk auto-fallback
      const preferredOrder = [
        'llama-3.3-70b-versatile',
        'openai/gpt-oss-120b',
        'openai/gpt-oss-20b',
        'llama-3.1-70b-versatile',
        'meta-llama/llama-4-maverick',
        'meta-llama/llama-4-scout',
        'qwen',
        'deepseek',
        'llama-3.1-8b-instant',
        'mixtral',
        'gemma2'
      ];

      this.chatModels.sort((a, b) => {
        const score = (id) => {
          const lower = id.toLowerCase();
          const idx = preferredOrder.findIndex((p) => lower.includes(p));
          return idx === -1 ? 999 : idx;
        };
        return score(a) - score(b);
      });

      this.lastFetched = Date.now();
      panel.log(
        'OK',
        'AI',
        `Berhasil memuat ${this.allModels.length} model (${this.chatModels.length} chat, ${this.visionModels.length} vision, ${this.audioModels.length} audio)`
      );
      return this.allModels;
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      panel.log('ERR', 'AI', `Gagal mengambil daftar model: ${msg}`);
      return this.allModels;
    }
  }

  getModelSummary() {
    return {
      total: this.allModels.length,
      chat: this.chatModels.length,
      vision: this.visionModels.length,
      audio: this.audioModels.length,
      activePreview:
        store.state.activeModel === 'auto'
          ? this.chatModels[0] || 'auto'
          : store.state.activeModel
    };
  }

  /**
   * Susun urutan model yang akan dicoba (auto-fallback semua model)
   */
  getCandidateModels(isVision = false) {
    if (isVision && this.visionModels.length > 0) {
      return [...this.visionModels];
    }

    const active = store.state.activeModel;
    if (active && active !== 'auto') {
      // Coba model pilihan owner dulu, lalu fallback ke semua model chat lain jika gagal
      const others = this.chatModels.filter((m) => m !== active);
      return [active, ...others];
    }

    return [...this.chatModels];
  }

  /**
   * Bersihkan output AI agar tidak bocor menyebut model/provider
   */
  sanitizeReply(text = '') {
    let clean = String(text)
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .trim();
    if (!clean) return `Ada yang bisa saya bantu?`;

    // Proteksi ekstra jika AI keceplosan menyebut nama model/provider
    const forbidden = /\b(llama|groq|openai|gpt-?\d|chatgpt|claude|anthropic|gemini|deepseek|qwen|mixtral|gemma)\b/gi;
    if (forbidden.test(clean)) {
      return `Saya asisten bot buatan ${config.ownerDisplay} yang dibuat untuk mempermudah orang lain. Ada yang bisa dibantu?`;
    }
    return clean;
  }

  /**
   * Kirim pesan ke Groq Chat Completions dengan auto-fallback semua model
   */
  async chat(jid, userText, options = {}) {
    if (this.chatModels.length === 0) {
      await this.fetchModels();
    }
    if (this.chatModels.length === 0) {
      return `Maaf, sistem sedang sibuk. Coba beberapa saat lagi ya.`;
    }

    const { isQuestion = false, isShort = false, imageBase64 = null, imageMime = 'image/jpeg' } = options;

    let systemPrompt = config.defaultSystemPrompt;
    if (store.state.customPrompt) {
      systemPrompt += `\n\nInstruksi tambahan dari ${config.ownerDisplay}:\n${store.state.customPrompt}`;
    }

    if (isQuestion) {
      systemPrompt += `\n\nCatatan respon ini: Pesan user adalah sebuah pertanyaan. Jawab dengan lengkap, jelas, dan tuntas sampai selesai namun tetap sopan dan tidak bertele-tele.`;
    } else if (isShort) {
      systemPrompt += `\n\nCatatan respon ini: Pesan user singkat. Jika hanya sapaan/basa-basi (misal: hai, halo, p, ok, makasih), balas singkat juga. Namun jika user meminta sesuatu (misal: "kata kata dong", "lengkap dong", ide, daftar, penjelasan), tetap jawab lengkap dan tuntas sampai selesai.`;
    }

    const history = store.getHistory(jid);
    const messages = [
      { role: 'system', content: systemPrompt },
      ...history
    ];

    if (imageBase64) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: userText || 'Jelaskan gambar ini dengan singkat dan sopan.' },
          { type: 'image_url', image_url: { url: `data:${imageMime};base64,${imageBase64}` } }
        ]
      });
    } else {
      messages.push({ role: 'user', content: userText });
    }

    const candidates = this.getCandidateModels(Boolean(imageBase64));
    let lastError = null;

    for (const model of candidates) {
      try {
        const payload = {
          model,
          messages,
          temperature: 0.7,
          max_tokens: isQuestion ? 2048 : isShort ? 1024 : 1536
        };

        const res = await axios.post(`${this.baseUrl}/chat/completions`, payload, {
          headers: this.headers,
          timeout: 30000
        });

        const rawReply = res.data?.choices?.[0]?.message?.content;
        if (!rawReply) continue;

        const reply = this.sanitizeReply(rawReply);

        // Simpan ke riwayat percakapan
        store.addHistory(jid, 'user', userText || '[mengirim gambar]');
        store.addHistory(jid, 'assistant', reply);

        panel.log('AI', 'REPLY', `Model [${model}] berhasil menjawab (${reply.length} karakter)`);
        return reply;
      } catch (err) {
        const status = err.response?.status;
        const msg = err.response?.data?.error?.message || err.message;
        lastError = msg;
        panel.log('WARN', 'AI', `Model [${model}] gagal (${status || 'ERR'}): ${String(msg).slice(0, 80)}`);
        // Lanjut ke model berikutnya di daftar API key
        continue;
      }
    }

    panel.log('ERR', 'AI', `Semua model gagal. Error terakhir: ${lastError}`);
    return `Maaf, lagi ada gangguan sebentar. Coba kirim ulang nanti ya.`;
  }

  /**
   * Transkripsi voice note / audio menggunakan model Whisper dari API key
   */
  async transcribeAudio(audioBuffer, ext = 'ogg') {
    if (this.audioModels.length === 0) {
      await this.fetchModels();
    }
    const model = this.audioModels[0] || 'whisper-large-v3-turbo';

    try {
      const form = new FormData();
      form.append('file', audioBuffer, { filename: `voice.${ext}` });
      form.append('model', model);
      form.append('language', 'id');

      const res = await axios.post(`${this.baseUrl}/audio/transcriptions`, form, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...form.getHeaders()
        },
        timeout: 30000
      });

      const text = (res.data?.text || '').trim();
      if (text) panel.log('AI', 'AUDIO', `Transkripsi audio sukses (${text.length} karakter)`);
      return text;
    } catch (err) {
      const msg = err.response?.data?.error?.message || err.message;
      panel.log('WARN', 'AI', `Gagal transkripsi audio: ${msg}`);
      return '';
    }
  }
}

module.exports = new GroqAI();
