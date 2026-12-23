// MOVAKID - pelayan laporan penjaga (perantara antara halaman kerusi dan LLM)
// Kunci API hanya berada di sini, tidak pernah dalam halaman atau ESP32.
// Penyedia: Gemini (lalai) atau Anthropic, ditetapkan melalui PROVIDER.
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { createHash } from 'node:crypto';

const {
  PROVIDER = 'gemini',                 // 'gemini' atau 'anthropic'
  GEMINI_API_KEY,
  ANTHROPIC_API_KEY,
  MODEL = '',                          // contoh Gemini: lihat senarai di /models
  THINKING_LEVEL = 'low',              // khas model Gemini 3.x; kosongkan jika model menolaknya
  GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta',
  ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages',
  APP_TOKEN = '',
  ALLOWED_ORIGINS = '*',
  RETRIES = '0',                       // bilangan cuba semula untuk ralat 500/503 (0 = tiada; setiap cubaan dikira dalam kuota)
  CACHE_MINUTES = '30',                // laporan yang sama dipaparkan semula daripada simpanan selama ini (0 = matikan)
  COOLDOWN_SECONDS = '120',            // selepas ralat 429 daripada penyedia, jangan hubungi penyedia selama ini
  PORT = 3000
} = process.env;

if (!['gemini', 'anthropic'].includes(PROVIDER)) {
  console.error('PROVIDER mesti "gemini" atau "anthropic"');
  process.exit(1);
}
const MAX_RETRIES = Math.max(0, parseInt(RETRIES, 10) || 0);
const CACHE_MS = Math.max(0, parseFloat(CACHE_MINUTES) || 0) * 60_000;
const COOLDOWN_MS = Math.max(0, parseInt(COOLDOWN_SECONDS, 10) || 0) * 1000;
const cache = new Map();                         // kunci data -> { t, report }
const inflight = new Map();                      // kunci data -> Promise (permintaan serupa berkongsi satu panggilan)
let upstreamCalls = 0;                           // jumlah panggilan sebenar ke penyedia sejak pelayan bermula
let cooldownUntil = 0;
let lastError = null;                            // ralat terakhir daripada penyedia (untuk diagnosis)
let useThinking = true;                          // dimatikan automatik jika model menolak THINKING_LEVEL
const KEY = PROVIDER === 'gemini' ? GEMINI_API_KEY : ANTHROPIC_API_KEY;
if (!KEY) {
  console.error(PROVIDER === 'gemini' ? 'GEMINI_API_KEY belum ditetapkan' : 'ANTHROPIC_API_KEY belum ditetapkan');
  process.exit(1);
}

const SYSTEM = `Anda menyediakan Laporan Ringkasan Penggunaan Peranti Mobiliti Pintar (MOVAKID) dalam Bahasa Melayu rasmi dan profesional untuk rujukan penjaga, doktor, atau ahli fisioterapi.
Data yang diberi ialah ringkasan sesi tanpa nama dalam format JSON.

Peraturan:
1. Guna bahasa Melayu formal, objektif, jelas, dan tersusun. Gunakan teks biasa tanpa markdown (tiada **, # atau jadual). Gunakan huruf besar untuk tajuk seksyen dan tanda "•" untuk senarai poin.
2. Huraikan data secara tepat dan objektif sahaja. Jangan membuat sebarang diagnosis perubatan, ramalan klinikal, atau cadangan rawatan.
3. Jangan reka data. Jika data tidak lengkap atau bernilai null, nyatakan sebagai "Tiada rekod" atau "Data tidak tersedia".
4. Tukarkan tempoh masa yang singkat (contoh: 0.1 minit) kepada bacaan lebih jelas jika membantu (contoh: "0.1 minit / ~6 saat").
5. Jika suhu purata >= 29 C atau kelembapan purata >= 75 %, rekodkan dalam bahagian pemerhatian persekitaran dan sertakan saranan umum keselesaan ruang/penghidratan.
6. Nyatakan batasan teknikal bahawa bacaan suhu dan kelembapan diambil melalui sensor DHT11 dengan anggaran toleransi ketepatan sekitar +-2 C dan +-5 %.
7. Susun laporan mengikut format tepat berikut:

LAPORAN PENGGUNAAN PERANTI MOVAKID (RUJUKAN KLINIKAL / FISIOTERAPI)

1. RINGKASAN EKSEKUTIF
(2-3 ayat formal merangkumi tempoh pemantauan 7 hari, tarikh rekod, jumlah sesi, jumlah durasi keseluruhan, dan status keselamatan asas.)

2. METRIK PENGGUNAAN & KESELAMATAN
• Bilangan Sesi: [jumlah] sesi
• Jumlah Durasi Keseluruhan: [jumlah minit] minit (purata [anggaran] per sesi)
• Julat Durasi Sesi: [min] hingga [maks] minit
• Insiden Halangan (Obstacle): [jumlah] kali
• Pengaktifan Henti Kecemasan (E-Stop): [jumlah] kali

3. PEMERHATIAN PERSEKITARAN
• Suhu Purata / Maksimum: [nyatakan julat suhu berdasarkan data]
• Kelembapan Purata: [nyatakan julat kelembapan berdasarkan data]
• Nota Kalibrasi Sensor: Bacaan diambil menggunakan sensor DHT11 (ketepatan anggaran +-2 C dan +-5 %).

4. CATATAN & SYOR UMUM PENJAGA
• (1-2 poin pemerhatian teknikal atau keselesaan yang objektif untuk dibawa berbincang semasa sesi susulan.)

Penafian: Laporan ini dijana AI daripada data kerusi Movakid dan bukan nasihat dari pakar perubatan. Sila rujuk Pakar / fisioterapi.`;

const app = express();
app.set('trust proxy', 1);                       // Render berada di belakang proksi
app.use(cors({ origin: ALLOWED_ORIGINS === '*' ? true : ALLOWED_ORIGINS.split(',').map(s => s.trim()) }));
app.use(express.json({ limit: '20kb' }));

const perMinute = rateLimit({ windowMs: 60_000, max: 6, standardHeaders: true, legacyHeaders: false,
  message: { error: 'had pelayan dicapai: maksimum 6 permintaan seminit, tunggu 1 minit' } });
const perDay = rateLimit({ windowMs: 24 * 60 * 60_000, max: 40, standardHeaders: true, legacyHeaders: false,
  message: { error: 'had pelayan dicapai: maksimum 40 permintaan sehari' } });

const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

function clean(body) {
  const arr = Array.isArray(body?.sesi) ? body.sesi.slice(0, 30) : [];
  const sesi = arr.map(s => {
    const saat = num(s?.saat, 0, 86400);
    return {
      tarikh: typeof s?.tarikh === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.tarikh) ? s.tarikh : null,
      minit: saat === null ? null : Math.round(saat / 6) / 10,
      suhu_purata: num(s?.suhu_purata, -10, 80),
      suhu_maks: num(s?.suhu_maks, -10, 80),
      lembap_purata: num(s?.lembap_purata, 0, 100),
      halangan: num(s?.halangan, 0, 1000),
      estop: num(s?.estop, 0, 1000)
    };
  }).filter(s => s.minit !== null);
  return {
    tempoh_hari: 7,
    bilangan_sesi: sesi.length,
    jumlah_minit: Math.round(sesi.reduce((a, s) => a + s.minit, 0) * 10) / 10,
    sesi
  };
}

class UpstreamError extends Error {
  constructor(status, detail) { super('upstream ' + status); this.status = status; this.detail = detail; }
}

// Panggil penyedia AI dan pulangkan teks sahaja
async function generateOnce(userText, signal) {
  upstreamCalls++;
  console.log('[penyedia] panggilan #' + upstreamCalls);
  let r;
  if (PROVIDER === 'gemini') {
    const body = {
      system_instruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig: { maxOutputTokens: 2048 }
    };
    if (THINKING_LEVEL && useThinking) body.generationConfig.thinkingConfig = { thinkingLevel: THINKING_LEVEL };
    r = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(MODEL)}:generateContent`, {
      method: 'POST', signal,
      headers: { 'x-goog-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  } else {
    r = await fetch(ANTHROPIC_URL, {
      method: 'POST', signal,
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: MODEL, max_tokens: 800, system: SYSTEM, messages: [{ role: 'user', content: userText }] })
    });
  }
  if (!r.ok) throw new UpstreamError(r.status, (await r.text()).slice(0, 300));
  const j = await r.json();
  if (PROVIDER === 'gemini') {
    const parts = j.candidates?.[0]?.content?.parts ?? [];
    return parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('\n').trim();
  }
  return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
}

// Cuba sekali lagi untuk ralat sementara penyedia (contoh 503 "model sibuk")
async function generate(userText, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await generateOnce(userText, signal);
    } catch (e) {
      if (PROVIDER === 'gemini' && e instanceof UpstreamError && e.status === 400 && THINKING_LEVEL && useThinking && /think/i.test(e.detail)) {
        useThinking = false;
        console.warn('Model menolak THINKING_LEVEL - cuba semula tanpa tetapan itu');
        attempt--;
        continue;
      }
      const retryable = e instanceof UpstreamError && (e.status === 503 || e.status === 500);
      if (!retryable || attempt > MAX_RETRIES || signal.aborted) throw e;
      console.warn('Ralat sementara', e.status, '- cuba semula');
      await new Promise(r => setTimeout(r, 1500));
    }
  }
}

const tokenOk = req => !APP_TOKEN || (req.get('x-app-token') ?? req.query.token) === APP_TOKEN;

app.get('/', (_req, res) => res.send(`MOVAKID report server OK (${PROVIDER}${MODEL ? ', model: ' + MODEL : ', MODEL belum ditetapkan'}; panggilan ke penyedia sejak bermula: ${upstreamCalls}; ralat terakhir: ${lastError ? lastError.status + ' pada ' + lastError.t.slice(11, 19) + ' UTC' : 'tiada'})`));

// Senaraikan model yang boleh digunakan dengan kunci anda (Gemini sahaja)
app.get('/models', perMinute, async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ error: 'token tidak sah' });
  if (PROVIDER !== 'gemini') return res.json({ info: 'Senarai model hanya untuk PROVIDER=gemini' });
  try {
    const r = await fetch(`${GEMINI_BASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': KEY } });
    if (!r.ok) return res.status(502).json({ error: 'gagal mendapatkan senarai model', status: r.status });
    const j = await r.json();
    const ids = (j.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => String(m.name).replace(/^models\//, ''))
      .sort();
    res.json({ cadangan_flash: ids.filter(i => /flash/i.test(i)), semua: ids });
  } catch (e) {
    res.status(504).json({ error: e.message });
  }
});

// Ujian terus ke penyedia AI: papar status dan mesej ralat sebenar (menggunakan 1 permintaan kuota)
app.get('/selftest', perMinute, async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ error: 'token tidak sah' });
  if (!MODEL) return res.status(500).json({ error: 'MODEL belum ditetapkan (lihat /models)' });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20_000);
  const info = { penyedia: PROVIDER, model: MODEL, thinking: useThinking && THINKING_LEVEL ? THINKING_LEVEL : '(tiada)' };
  try {
    const text = await generateOnce('Balas dengan satu perkataan sahaja: OK', ctl.signal);
    res.json({ ok: !!text, ...info, jawapan: text || '(kosong: model tidak memulangkan teks)' });
  } catch (e) {
    if (e instanceof UpstreamError) return res.json({ ok: false, ...info, kod_penyedia: e.status, butiran: e.detail });
    res.json({ ok: false, ...info, ralat: e.message });
  } finally {
    clearTimeout(timer);
  }
});

// Ujian sambungan ke penyedia AI: satu panggilan kecil, memaparkan mesej ralat sebenar jika gagal.
// Menggunakan 1 permintaan daripada kuota.
app.get('/test', perMinute, async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ error: 'token tidak sah' });
  if (!MODEL) return res.status(500).json({ error: 'MODEL belum ditetapkan (lihat /models)' });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20_000);
  try {
    const teks = await generate('Balas dengan satu perkataan sahaja: OK', ctl.signal);
    res.json({ ok: true, penyedia: PROVIDER, model: MODEL, balasan: teks.slice(0, 100) || '(kosong)' });
  } catch (e) {
    if (e instanceof UpstreamError) {
      lastError = { t: new Date().toISOString(), status: e.status };
      return res.json({ ok: false, penyedia: PROVIDER, model: MODEL, status: e.status, mesej_penyedia: e.detail });
    }
    res.json({ ok: false, penyedia: PROVIDER, model: MODEL, ralat: e.message });
  } finally {
    clearTimeout(timer);
  }
});

app.post('/report', perMinute, perDay, async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ error: 'token tidak sah' });
  if (!MODEL) return res.status(500).json({ error: 'MODEL belum ditetapkan (lihat /models)' });

  const data = clean(req.body);
  if (!data.sesi.length) return res.status(400).json({ error: 'tiada data sesi yang sah' });
  console.log('[report]', new Date().toISOString(), 'sesi:', data.sesi.length);

  // 1) Data sama baru-baru ini? Pulangkan laporan tersimpan tanpa memanggil penyedia.
  const key = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) {
    console.log('[report] daripada simpanan (tiada panggilan ke penyedia)');
    return res.json({ report: hit.report, cached: true });
  }

  // 2) Baru-baru ini dapat 429? Jangan hubungi penyedia lagi (setiap percubaan dikira).
  if (Date.now() < cooldownUntil) {
    const sisa = Math.ceil((cooldownUntil - Date.now()) / 1000);
    console.log('[report] dalam tempoh rehat 429, baki', sisa, 's');
    return res.status(429).json({ error: `kuota Gemini dicapai, cuba lagi selepas ${sisa} saat` });
  }

  // 3) Permintaan serupa yang sedang diproses berkongsi satu panggilan.
  //    Kerja ini berjalan walaupun telefon sudah berhenti menunggu; hasilnya disimpan untuk tekanan seterusnya.
  let work = inflight.get(key);
  if (!work) {
    work = (async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 30_000);
      try {
        const report = await generate('Data sesi (JSON):\n' + JSON.stringify(data), ctl.signal);
        if (report && CACHE_MS) {
          cache.set(key, { t: Date.now(), report });
          if (cache.size > 50) cache.delete(cache.keys().next().value);
        }
        return report;
      } catch (e) {
        if (e instanceof UpstreamError && e.status === 429 && COOLDOWN_MS) cooldownUntil = Date.now() + COOLDOWN_MS;
        throw e;
      } finally {
        clearTimeout(timer);
        inflight.delete(key);
      }
    })();
    inflight.set(key, work);
  }

  try {
    const report = await work;
    if (!report) { lastError = { t: new Date().toISOString(), status: 'balasan kosong' }; return res.status(502).json({ error: 'model tidak memulangkan teks' }); }
    console.log('[report] berjaya,', report.length, 'aksara');
    res.json({ report });
  } catch (e) {
    if (e instanceof UpstreamError) {
      console.error('Ralat penyedia AI', e.status, e.detail);
      lastError = { t: new Date().toISOString(), status: e.status };
      return res.status(e.status === 429 ? 429 : 502).json({ error: e.status === 429 ? 'kuota Gemini dicapai (peringkat percuma), cuba lagi kemudian' : 'penyedia AI gagal' });
    }
    console.error('Ralat:', e.message);
    res.status(504).json({ error: 'masa tamat atau ralat sambungan' });
  }
});

app.listen(PORT, () => console.log(`Pelayan laporan sedia di port ${PORT} (penyedia: ${PROVIDER}, model: ${MODEL || 'belum ditetapkan'})`));