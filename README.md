# FaiBot — WhatsApp AI Assistant by Fhrydl

Asisten AI WhatsApp berbasis Node.js & Baileys yang berjalan rapi di **Panel (Pterodactyl / VPS)** maupun terminal lokal.

## Fitur Utama
- **Identitas & Gaya Bahasa**: Drytext tapi sopan, dibuat oleh Fahri (`Fhrydl`). Membalas singkat jika chat lawan bicara singkat, dan menjelaskan lebih panjang jika lawan bicara bertanya.
- **Proteksi Model AI**: Larangan keras menjawab pertanyaan tentang model AI / API / provider di balik bot.
- **Pesan Berpikir & Edit Otomatis**: Mengirim `"Fhrydl AI sedang berpikir..."` lalu mengedit pesan tersebut menjadi jawaban akhir.
- **Reply Selektif**: Hanya melakukan reply (quote) pesan jika lawan bicara bertanya.
- **Jeda Otomatis 10 Menit**: Saat Fahri membalas pesan orang secara manual, bot otomatis berhenti 10 menit khusus untuk chat tersebut.
- **Hanya Private Chat**: Mengabaikan semua pesan grup, status broadcast, dan channel.
- **Abaikan Pesan Lama**: Semua pesan yang masuk sebelum bot dijalankan otomatis dilewati.
- **Semua Model dari API Key**: Mengambil seluruh daftar model secara otomatis dari API key Groq, lengkap dengan *auto-fallback*, dukungan Vision (gambar), dan Whisper (voice note).
- **Tanpa Prefix**: Bisa buat **stiker gambar**, **stiker teks**, dan **generate gambar** langsung tanpa prefix.
- **Anti View-Once & Anti Delete**: Media sekali lihat dan pesan yang dihapus pengirim otomatis dikirim ulang ke nomor sendiri (`self`) atau chat asal (`chat`).
- **Batas Ukuran File**: Mendukung konfigurasi ukuran file **25 – 50 MB**.
- **Full Self-Control dari WA**: Semua pengaturan bisa dikontrol langsung dari nomor WA sendiri.
- **Panel CLI Rapi & Profesional**: Tampilan box status, log berwarna, dan perintah interaktif di console panel.

## Cara Menjalankan di Panel / Lokal

1. Pastikan Node.js versi **18 atau lebih baru** terinstal.
2. Buat file `.env` di folder root proyek lalu isi konfigurasi berikut:
   ```env
   BOT_NAME=FaiBot
   OWNER_NAME=Fhrydl
   OWNER_DISPLAY=Fahri
   BOT_NUMBER=62882016233203
   OWNER_NUMBER=62882016233203
   LOGIN_METHOD=pairing
   GROQ_API_KEY=ISI_API_KEY_GROQ_KAMU
   GROQ_BASE_URL=https://api.groq.com/openai/v1
   MIN_FILE_SIZE_MB=25
   MAX_FILE_SIZE_MB=50
   OWNER_PAUSE_MINUTES=10
   ANTI_VIEW_ONCE=true
   ANTI_DELETE=true
   RESEND_TARGET=self
   OWNER_PREFIX=.
   # Opsional untuk fitur generate gambar dari teks:
   IMAGE_GEN_URL=
   IMAGE_GEN_API_KEY=
   ```
3. Instal dependensi:
   ```bash
   npm install
   ```
4. Jalankan bot:
   ```bash
   npm start
   ```
5. Jika menggunakan `LOGIN_METHOD=pairing`, kode pairing 8 digit akan tampil rapi di panel. Masukkan di WhatsApp → **Perangkat Tautan** → **Tautkan dengan Nomor Telepon**.

## Daftar Perintah Kontrol di WhatsApp (Owner)
Kirim perintah berikut dari nomor WA sendiri:
- `.menu` — Daftar semua perintah kontrol
- `.status` — Cek status lengkap & statistik bot
- `.on` / `.off` — Nyalakan / matikan auto-reply
- `.pause [menit]` / `.resume` / `.resume all` — Atur jeda manual
- `.jeda <menit>` — Ubah durasi jeda otomatis saat owner membalas (default 10 menit)
- `.model` / `.model list` / `.model set <no|id>` / `.model auto` — Kelola semua model AI dari API key
- `.antiviewonce on|off` — Toggle kirim ulang media sekali lihat
- `.antidelete on|off` — Toggle kirim ulang pesan terhapus
- `.target self|chat` — Pilih lokasi kirim ulang view-once & pesan terhapus
- `.maxfile <mb>` — Atur batas maksimal file (25 - 100 MB)
- `.prompt <teks>` / `.resetprompt` — Tambah/reset instruksi tambahan bot
- `.clear` / `.clear all` — Hapus riwayat memori percakapan
- `.block [nomor]` / `.unblock [nomor]` — Kelola blacklist nomor
- `.restart` — Restart bot

## Daftar Perintah di Console Panel
Ketik langsung di terminal/console panel:
- `help` — Daftar perintah panel
- `status` — Ringkasan status & statistik
- `models` — Daftar semua model dari API key
- `refresh` — Muat ulang model dari API key
- `on` / `off` — Toggle auto-reply
- `clear` — Hapus semua memori AI
- `resume` — Hapus semua jeda 10 menit
- `restart` — Restart bot
