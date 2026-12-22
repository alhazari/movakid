// MOVAKID - pelayan laporan penjaga (perantara antara halaman kerusi dan LLM)
// Kunci API hanya berada di sini, tidak pernah dalam halaman atau ESP32.
// Penyedia: Gemini (lalai) atau Anthropic, ditetapkan melalui PROVIDER.
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';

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
  PORT = 3000
} = process.env;

if (!['gemini', 'anthropic'].includes(PROVIDER)) {
  console.error('PROVIDER mesti "gemini" atau "anthropic"');
  process.exit(1);
}
let useThinking = true;                          // dimatikan automatik jika model menolak THINKING_LEVEL
const KEY = PROVIDER === 'gemini' ? GEMINI_API_KEY : ANTHROPIC_API_KEY;
if (!KEY) {
  console.error(PROVIDER === 'gemini' ? 'GEMINI_API_KEY belum ditetapkan' : 'ANTHROPIC_API_KEY belum ditetapkan');
  process.exit(1);
}

const SYSTEM = `Anda menulis laporan ringkas untuk penjaga kanak-kanak yang menggunakan kerusi bantuan mobiliti pintar (MOVAKID).
Data yang diberi ialah ringkasan sesi tanpa nama.
Peraturan:
1. Bahasa Melayu mudah, nada mesra dan tenang. Guna teks biasa tanpa markdown (tiada **, # atau jadual); senarai guna tanda "•".
2. Huraikan data sahaja. Jangan buat diagnosis, ramalan atau cadangan rawatan.
3. Jangan reka data. Jika data tidak cukup atau medan bernilai null, nyatakan dengan jelas.
4. Jika suhu purata >= 29 C atau kelembapan purata >= 75 %, nyatakan sebagai pemerhatian persekitaran dan beri cadangan umum (minum air, ruang berangin).
5. Sebut bahawa sensor DHT11 kurang tepat (lebih kurang +-2 C dan +-5 %).
6. Format: "Ringkasan" (2-3 ayat), "Pemerhatian" (3 poin), "Cadangan umum" (1-2 poin).
7. Akhiri dengan: "Laporan ini dijana AI daripada data kerusi Movakid dan bukan nasihat dari pakar perubatan. Sila rujuk Pakar / fisioterapi."`;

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
      if (!retryable || attempt >= 2 || signal.aborted) throw e;
      console.warn('Ralat sementara', e.status, '- cuba semula');
      await new Promise(r => setTimeout(r, 1500));
    }
  }
}

const tokenOk = req => !APP_TOKEN || (req.get('x-app-token') ?? req.query.token) === APP_TOKEN;

app.get('/', (_req, res) => res.send(`MOVAKID report server OK (${PROVIDER}${MODEL ? ', model: ' + MODEL : ', MODEL belum ditetapkan'})`));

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

app.post('/report', perMinute, perDay, async (req, res) => {
  if (!tokenOk(req)) return res.status(401).json({ error: 'token tidak sah' });
  if (!MODEL) return res.status(500).json({ error: 'MODEL belum ditetapkan (lihat /models)' });

  const data = clean(req.body);
  if (!data.sesi.length) return res.status(400).json({ error: 'tiada data sesi yang sah' });

  console.log('[report]', new Date().toISOString(), 'sesi:', data.sesi.length);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30_000);
  try {
    const report = await generate('Data sesi (JSON):\n' + JSON.stringify(data), ctl.signal);
    if (!report) return res.status(502).json({ error: 'model tidak memulangkan teks' });
    console.log('[report] berjaya,', report.length, 'aksara');
    res.json({ report });
  } catch (e) {
    if (e instanceof UpstreamError) {
      console.error('Ralat penyedia AI', e.status, e.detail);
      return res.status(e.status === 429 ? 429 : 502).json({ error: e.status === 429 ? 'kuota Gemini dicapai (peringkat percuma), cuba lagi kemudian' : 'penyedia AI gagal' });
    }
    console.error('Ralat:', e.message);
    res.status(504).json({ error: 'masa tamat atau ralat sambungan' });
  } finally {
    clearTimeout(timer);
  }
});

app.listen(PORT, () => console.log(`Pelayan laporan sedia di port ${PORT} (penyedia: ${PROVIDER}, model: ${MODEL || 'belum ditetapkan'})`));
