const express = require('express');
const path = require('path');
const { initDb, queryAll, queryOne, runSql, getSetting, setSetting, persist, VALID_CATEGORY_IDS, getEventsTableName } = require('./db');
const { runSync } = require('./scraper');
const {
  loadEnvWithFallback,
  getAiConfig,
  buildContext,
  buildSystemPrompt,
  askGemini,
  extractSuggestion,
  sanitizeHistory,
  AiError,
  CATEGORY_NAMES
} = require('./ai');

// .env dosyasını (varsa) güvenli biçimde yükle: Node 20.12+ için process.loadEnvFile,
// daha eski sürümler için ai.js içindeki elle ayrıştırıcı fallback'i kullanılır.
loadEnvWithFallback();

const app = express();
const PORT = Number(process.env.PORT) || 3456;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let syncInProgress = false;

function getLocalNowIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// İstekten categoryId'yi çözer; geçersiz/eksikse null döner.
function resolveCategoryId(req) {
  const raw = req.query && req.query.categoryId !== undefined
    ? req.query.categoryId
    : (req.body ? req.body.categoryId : undefined);
  const id = Number(raw);
  return Number.isInteger(id) && VALID_CATEGORY_IDS.includes(id) ? id : null;
}

function rejectInvalidCategory(res) {
  return res.status(400).json({ error: 'Geçersiz veya eksik categoryId (1-6).' });
}

// ---- AI Asistan: 10 dakikalık akıllı yenileme (cooldown) ----
const AI_SYNC_COOLDOWN_MS = 10 * 60 * 1000;

// Seçili kategori için son başarılı taramanın 10 dakikadan eski olup olmadığına bakar.
// Gerekirse SABİS'i 'ai' kaynağıyla taranır (Tarama Geçmişi'ne "AI Sorgusu" rozetiyle düşer).
async function ensureFreshData(categoryId, forceSync) {
  const lastRun = queryOne(
    `SELECT id, finished_at, started_at FROM sync_runs
     WHERE category_id = ? AND status = 'completed'
     ORDER BY id DESC LIMIT 1`,
    [categoryId]
  );

  const lastTs = lastRun ? Date.parse(lastRun.finished_at || lastRun.started_at) : NaN;
  const isStale = !lastRun || Number.isNaN(lastTs) || (Date.now() - lastTs > AI_SYNC_COOLDOWN_MS);

  if (syncInProgress) {
    return { synced: false, syncId: null, addedCount: 0, updatedCount: 0, skippedReason: 'sync_in_progress' };
  }

  if (!forceSync && !isStale) {
    return { synced: false, syncId: lastRun.id, addedCount: 0, updatedCount: 0, skippedReason: 'recent_sync' };
  }

  syncInProgress = true;
  try {
    const result = await runSync(categoryId, 'ai');
    return {
      synced: true,
      syncId: result.syncId,
      addedCount: result.addedCount,
      updatedCount: result.updatedCount,
      skippedReason: null
    };
  } catch (err) {
    return {
      synced: false,
      syncId: null,
      addedCount: 0,
      updatedCount: 0,
      skippedReason: 'sync_failed',
      syncError: err.message
    };
  } finally {
    syncInProgress = false;
  }
}

app.get('/api/events', (req, res) => {
  const categoryId = resolveCategoryId(req);
  if (!categoryId) return rejectInvalidCategory(res);

  const table = getEventsTableName(categoryId);
  const events = queryAll(`SELECT * FROM ${table} WHERE is_deleted = 0 ORDER BY start_at ASC`);
  res.json(events);
});

app.post('/api/events', (req, res) => {
  const categoryId = resolveCategoryId(req);
  if (!categoryId) return rejectInvalidCategory(res);

  const table = getEventsTableName(categoryId);
  const { club_name, club_slug, title, description, location, start_at, end_at, all_day } = req.body;
  if (!title || !start_at) {
    return res.status(400).json({ error: 'Başlık ve başlangıç tarihi zorunludur.' });
  }

  const now = new Date().toISOString();
  const safeClub = (club_name || 'SAÜ YMT (Manuel)').trim();
  const safeSlug = String(club_slug || 'manual').trim().slice(0, 120) || 'manual';
  const safeEnd = end_at || start_at;

  const id = runSql(
    `INSERT INTO ${table}
      (source, sabis_id, club_slug, club_name, title, description, location, start_at, end_at, all_day, is_absurd, is_hidden, user_toggled, created_at, updated_at)
     VALUES ('manual', NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
    [safeSlug, safeClub, title.trim(), (description || '').trim(), (location || '').trim(), start_at, safeEnd, all_day ? 1 : 0, now, now]
  );

  const created = queryOne(`SELECT * FROM ${table} WHERE id = ?`, [id]);
  res.json(created);
});

app.patch('/api/events/:id/toggle', (req, res) => {
  const categoryId = resolveCategoryId(req);
  if (!categoryId) return rejectInvalidCategory(res);

  const table = getEventsTableName(categoryId);
  const eventId = Number(req.params.id);
  const event = queryOne(`SELECT * FROM ${table} WHERE id = ? AND is_deleted = 0`, [eventId]);
  if (!event) return res.status(404).json({ error: 'Etkinlik bulunamadı.' });

  const nextHidden = req.body.is_hidden !== undefined ? (req.body.is_hidden ? 1 : 0) : (event.is_hidden ? 0 : 1);
  const nextAbsurd = req.body.is_absurd !== undefined ? (req.body.is_absurd ? 1 : 0) : (nextHidden ? 1 : event.is_absurd);
  const nextReason = nextAbsurd && !event.absurd_reason ? 'Manuel gizlendi' : event.absurd_reason;

  runSql(
    `UPDATE ${table}
     SET is_hidden = ?, is_absurd = ?, absurd_reason = ?, user_toggled = 1, updated_at = ?
     WHERE id = ?`,
    [nextHidden, nextAbsurd, nextReason, new Date().toISOString(), eventId]
  );

  const updated = queryOne(`SELECT * FROM ${table} WHERE id = ?`, [eventId]);
  res.json(updated);
});

// Yalnızca aktif/gelecek istisnai kayıtları toplu aç/kapa (geçmişteki kapalı kayıtlar arşivde kalır)
app.post('/api/events/exceptional/bulk-toggle', (req, res) => {
  const categoryId = resolveCategoryId(req);
  if (!categoryId) return rejectInvalidCategory(res);

  const table = getEventsTableName(categoryId);
  const nextHidden = req.body.is_hidden ? 1 : 0;
  const nowLocal = getLocalNowIso();
  const todayStart = `${nowLocal.split('T')[0]}T00:00:00`;

  runSql(
    `UPDATE ${table}
     SET is_hidden = ?, user_toggled = 1, updated_at = ?
     WHERE (is_absurd = 1 OR is_hidden = 1)
       AND is_deleted = 0
       AND (
         (all_day = 1 AND end_at >= ?)
         OR (all_day = 0 AND end_at >= ?)
       )`,
    [nextHidden, new Date().toISOString(), todayStart, nowLocal]
  );
  persist();
  res.json({ ok: true });
});

app.delete('/api/events/:id', (req, res) => {
  const categoryId = resolveCategoryId(req);
  if (!categoryId) return rejectInvalidCategory(res);

  const table = getEventsTableName(categoryId);
  const event = queryOne(`SELECT * FROM ${table} WHERE id = ?`, [Number(req.params.id)]);
  if (!event) return res.status(404).json({ error: 'Etkinlik bulunamadı.' });
  if (event.source !== 'manual') {
    return res.status(400).json({ error: 'Sadece manuel eklenen etkinlikler silinebilir.' });
  }
  runSql(`DELETE FROM ${table} WHERE id = ?`, [event.id]);
  res.json({ ok: true });
});

app.get('/api/clubs', (req, res) => {
  const categoryId = resolveCategoryId(req);
  if (!categoryId) return rejectInvalidCategory(res);

  const table = getEventsTableName(categoryId);
  const clubs = queryAll(`
    SELECT club_slug, club_name, COUNT(*) AS event_count
    FROM ${table}
    WHERE is_deleted = 0
    GROUP BY club_slug, club_name
    ORDER BY club_name ASC
  `);
  res.json(clubs);
});

app.post('/api/sync', async (req, res) => {
  if (syncInProgress) {
    return res.status(409).json({ error: 'Şu anda devam eden bir tarama zaten var.' });
  }

  // categoryId verilmemişse varsayılan 4; verilmiş ama geçersizse 400
  const rawCategory = req.body ? req.body.categoryId : undefined;
  const categoryId = rawCategory === undefined || rawCategory === null || rawCategory === ''
    ? 4
    : Number(rawCategory);
  if (!Number.isInteger(categoryId) || !VALID_CATEGORY_IDS.includes(categoryId)) {
    return rejectInvalidCategory(res);
  }

  // Taramayı kimin tetiklediği: yalnızca 'manual' veya 'ai' kabul edilir, aksi halde 'manual'
  const rawTriggerSource = req.body ? req.body.triggerSource : undefined;
  const triggerSource = ['manual', 'ai'].includes(rawTriggerSource) ? rawTriggerSource : 'manual';

  syncInProgress = true;
  try {
    const result = await runSync(categoryId, triggerSource);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    syncInProgress = false;
  }
});

app.get('/api/sync-runs', (req, res) => {
  const categoryId = resolveCategoryId(req);
  if (!categoryId) return rejectInvalidCategory(res);

  const runs = queryAll(
    'SELECT * FROM sync_runs WHERE category_id = ? ORDER BY id DESC LIMIT 30',
    [categoryId]
  );
  res.json(runs);
});

app.get('/api/sync-runs/:id', (req, res) => {
  const syncId = Number(req.params.id);
  const run = queryOne('SELECT * FROM sync_runs WHERE id = ?', [syncId]);
  if (!run) return res.status(404).json({ error: 'Tarama kaydı bulunamadı.' });

  const logs = queryAll('SELECT * FROM sync_logs WHERE sync_id = ? ORDER BY id ASC', [syncId]);
  res.json({ run, logs });
});

// ---- AI Asistan uç noktaları ----

// .env içinde GEMINI_API_KEY tanımlı mı ve hangi model kullanılıyor?
// Güvenlik: API anahtarının kendisi ASLA döndürülmez.
app.get('/api/ai/status', (req, res) => {
  const { enabled, model } = getAiConfig();
  res.json({ enabled, model });
});

app.post('/api/ai/chat', async (req, res) => {
  const categoryId = resolveCategoryId(req);
  if (!categoryId) return rejectInvalidCategory(res);

  const { enabled } = getAiConfig();
  if (!enabled) {
    return res.status(503).json({
      error: 'AI Asistan kapalı: proje kök dizinindeki .env dosyasında GEMINI_API_KEY tanımlı değil.'
    });
  }

  const body = req.body || {};
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    return res.status(400).json({ error: 'Mesaj boş olamaz.' });
  }
  if (message.length > 2000) {
    return res.status(400).json({ error: 'Mesaj en fazla 2000 karakter olabilir.' });
  }

  const history = sanitizeHistory(body.history);
  const forceSync = body.forceSync === true;

  // 10 dakika kuralı: son başarılı tarama eskiyse (veya hiç yoksa) ya da forceSync açıksa tara
  const syncInfo = await ensureFreshData(categoryId, forceSync);

  // Tarama başarısız olduysa: kategoride hiç kayıt yoksa net hata dön,
  // kayıt varsa mevcut veriyle yanıtlamaya devam et.
  if (syncInfo.skippedReason === 'sync_failed') {
    const table = getEventsTableName(categoryId);
    const anyRow = queryOne(`SELECT id FROM ${table} WHERE is_deleted = 0 LIMIT 1`);
    if (!anyRow) {
      return res.status(502).json({
        error: `SABİS taranamadı ve bu kategoride kayıtlı etkinlik yok: ${syncInfo.syncError || 'bilinmeyen hata'}`,
        syncInfo
      });
    }
  }

  try {
    const context = buildContext(categoryId);
    const systemPrompt = buildSystemPrompt(
      getLocalNowIso(),
      CATEGORY_NAMES[categoryId] || `Kategori ${categoryId}`
    );
    const rawReply = await askGemini({
      message,
      history,
      contextText: context.contextText,
      systemPrompt
    });
    const { reply, suggestedEvent } = extractSuggestion(rawReply);
    res.json({ reply, suggestedEvent, syncInfo });
  } catch (err) {
    if (err instanceof AiError) {
      return res.status(err.status || 502).json({ error: err.message, syncInfo });
    }
    res.status(500).json({ error: err.message || 'AI yanıtı alınamadı.', syncInfo });
  }
});

app.get('/api/settings', (req, res) => {
  const cookie = getSetting('sabis_cookie');
  res.json({ hasCookie: Boolean(cookie && cookie.trim()) });
});

app.post('/api/settings', (req, res) => {
  const { sabis_cookie } = req.body;
  setSetting('sabis_cookie', sabis_cookie || '');
  res.json({ ok: true, hasCookie: Boolean(sabis_cookie && sabis_cookie.trim()) });
});

initDb().then(() => {
  app.listen(PORT, () => {
    console.log(`SABİS Topluluk Takvimi çalışıyor: http://localhost:${PORT}`);
  });
});