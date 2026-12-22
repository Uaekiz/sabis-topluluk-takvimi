const crypto = require('crypto');
const cheerio = require('cheerio');
const { queryAll, queryOne, runSql, persist, getSetting, getEventsTableName } = require('./db');

const BASE_URL = 'https://topluluk.sabis.sakarya.edu.tr';

function buildHeaders() {
  const cookie = getSetting('sabis_cookie');
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8'
  };
  if (cookie && cookie.trim()) {
    headers['Cookie'] = cookie.trim();
  }
  return headers;
}

async function fetchHtml(url) {
  const res = await fetch(url, {
    headers: buildHeaders(),
    redirect: 'follow'
  });

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} - ${url}`);
  }

  const finalUrl = res.url || '';
  const html = await res.text();

  if (
    finalUrl.toLowerCase().includes('login') ||
    finalUrl.toLowerCase().includes('giris') ||
    html.includes('id="LoginForm"')
  ) {
    throw new Error(
      'SABİS oturum doğrulaması istedi. Sağ üstteki "SABİS Cookie" alanına tarayıcı çerezinizi girip tekrar deneyin.'
    );
  }

  return html;
}

async function fetchClubsByCategory(categoryId = 4) {
  const clubsMap = new Map();
  let page = 1;
  const pageSize = 50;

  while (page <= 25) {
    const url = `${BASE_URL}/Topluluk/GetTopluluklarbyCategories?ToplulukKategori=${categoryId}&page=${page}&pageSize=${pageSize}`;
    const html = await fetchHtml(url);
    const $ = cheerio.load(html);

    let foundInPage = 0;
    $('a[href*="toplulukAdi="]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const match = href.match(/toplulukAdi=([^&]+)/i);
      if (!match) return;

      const slug = decodeURIComponent(match[1]).trim();
      const rawName = $(el).find('.card-title').text() || $(el).text();
      const name = rawName.replace(/\s+/g, ' ').trim();

      if (slug && !clubsMap.has(slug)) {
        clubsMap.set(slug, { slug, name: name || slug });
        foundInPage++;
      }
    });

    if (foundInPage === 0) break;
    page++;
  }

  return Array.from(clubsMap.values());
}

// Dönüş sözleşmesi:
// - Dizi  : değişken bulundu ve başarıyla ayrıştırıldı (gerçekten boş olabilir)
// - null  : sayfa beklenen yapıda değil / JSON ayrıştırılamadı → hata kaynaklı,
//           bu kulübün etkinlikleri asla silinmemelidir.
function extractEventsJson(html) {
  const match = html.match(/var\s+allFaaliyetler\s*=\s*(\[[\s\S]*?\]);\s*(?:var\s+currentIndex|<\/script>)/);
  if (!match) return null;

  try {
    const parsed = JSON.parse(match[1]);
    return Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    return null;
  }
}

function addHoursIso(isoStr, hours) {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  d.setHours(d.getHours() + hours);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function detectExceptional(startAt, endAt, title, wasReversedDate) {
  const start = new Date(startAt);
  const end = new Date(endAt);
  const diffDays = (end - start) / (1000 * 60 * 60 * 24);

  if (!Number.isNaN(diffDays) && diffDays > 7) {
    return { isAbsurd: 1, reason: `${Math.round(diffDays)} gün sürüyor (>7 gün)` };
  }
  if (wasReversedDate) {
    return { isAbsurd: 1, reason: 'Ters tarih girilmiş' };
  }
  if (/izin\s*talebi|yönetim\s*kurulu\s*toplantısı/i.test(title)) {
    return { isAbsurd: 1, reason: 'İzin talebi / YK toplantısı' };
  }
  return { isAbsurd: 0, reason: '' };
}

function normalizeEvent(raw, club) {
  if (!raw || !raw.ID || !raw.Baslangic) return null;

  const title = (raw.Adi || 'İsimsiz Etkinlik').replace(/\s+/g, ' ').trim();
  const description = (raw.Tanim || '').trim();
  const location = (raw.strYeri || 'Belirtilmemiş').trim();

  let startAt = String(raw.Baslangic).trim();
  let endAt = raw.Bitis ? String(raw.Bitis).trim() : '';

  const startDate = new Date(startAt);
  if (Number.isNaN(startDate.getTime())) return null;

  let endDate = endAt ? new Date(endAt) : null;
  let wasReversedDate = false;

  if (!endDate || Number.isNaN(endDate.getTime()) || endDate < startDate) {
    if (endDate && !Number.isNaN(endDate.getTime()) && endDate < startDate) {
      wasReversedDate = true;
    }
    endAt = addHoursIso(startAt, 2);
    endDate = new Date(endAt);
  }

  const startTimePart = startAt.split('T')[1] || '00:00:00';
  const endTimePart = endAt.split('T')[1] || '00:00:00';
  let allDay = 0;

  if (startTimePart === '00:00:00' && endTimePart === '00:00:00') {
    allDay = 1;
  } else if (startTimePart === '00:00:00' && endTimePart !== '00:00:00') {
    startAt = addHoursIso(endAt, -2);
  } else if (startAt === endAt) {
    endAt = addHoursIso(startAt, 2);
  }

  const exceptional = detectExceptional(startAt, endAt, title, wasReversedDate);
  const hashPayload = JSON.stringify({ title, description, location, startAt, endAt, allDay });
  const contentHash = crypto.createHash('sha256').update(hashPayload).digest('hex');

  return {
    sabis_id: Number(raw.ID),
    club_slug: club.slug,
    club_name: club.name,
    title,
    description,
    location,
    start_at: startAt,
    end_at: endAt,
    all_day: allDay,
    is_absurd: exceptional.isAbsurd,
    absurd_reason: exceptional.reason,
    content_hash: contentHash
  };
}

async function mapWithConcurrency(items, limit, workerFn) {
  const results = [];
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const current = index++;
      results[current] = await workerFn(items[current]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function runSync(categoryId = 4, triggerSource = 'manual') {
  const table = getEventsTableName(categoryId);
  const safeTriggerSource = triggerSource === 'ai' ? 'ai' : 'manual';
  const startedAt = new Date().toISOString();
  const syncId = runSql(
    'INSERT INTO sync_runs (category_id, started_at, status, trigger_source) VALUES (?, ?, ?, ?)',
    [categoryId, startedAt, 'running', safeTriggerSource]
  );

  let addedCount = 0;
  let updatedCount = 0;
  let deletedCount = 0;
  let clubsScanned = 0;

  try {
    const clubs = await fetchClubsByCategory(categoryId);
    clubsScanned = clubs.length;

    if (clubs.length === 0) {
      throw new Error('Kategori altında hiç topluluk bulunamadı. Bağlantıyı veya çerez bilgisini kontrol edin.');
    }

    // Kulüp bazlı hata toleransı: bir kulübün sayfası hata verirse tüm tarama düşmez
    // ve o kulübün etkinlikleri asla silinmez.
    const clubPayloads = await mapWithConcurrency(clubs, 5, async (club) => {
      const url = `${BASE_URL}/Topluluk/ToplulukSayfasi?toplulukAdi=${encodeURIComponent(club.slug)}`;
      try {
        const html = await fetchHtml(url);
        return { club, rawEvents: extractEventsJson(html), error: null };
      } catch (err) {
        return { club, rawEvents: null, error: err.message };
      }
    });

    // Hata veren (fetch hatası) VEYA beklenen etkinlik verisini içermeyen
    // (rawEvents === null) kulüpler "başarısız" sayılır ve asla silme işlemine girmez.
    const failedClubs = clubPayloads.filter((p) => p.error !== null || p.rawEvents === null);
    const okClubs = clubPayloads.length - failedClubs.length;
    const firstFailureReason = failedClubs.length > 0
      ? (failedClubs[0].error || 'Sayfa beklenen etkinlik verisini içermiyor')
      : '';

    // Güvenlik ağı: hiçbir kulüp taranamadıysa veya başarısız kulüp oranı %50'yi aştıysa
    // (ör. oturum düştü / rate-limit) hiçbir kayda dokunmadan taramayı hata ilan et.
    if (okClubs === 0) {
      throw new Error(
        `Hiçbir topluluk sayfası başarıyla taranamadı. İlk hata: ${firstFailureReason}`
      );
    }
    if (failedClubs.length > okClubs) {
      throw new Error(
        `Toplulukların yarısından fazlası başarısız oldu (${failedClubs.length}/${clubPayloads.length}). ` +
        `Veri kaybını önlemek için tarama iptal edildi. İlk hata: ${firstFailureReason}`
      );
    }

    const nowIso = new Date().toISOString();

    for (const { club, rawEvents, error } of clubPayloads) {
      // Sayfası hata veren veya beklenen yapıda olmayan kulübü tamamen atla
      if (error !== null || rawEvents === null) continue;

      const seenIds = new Set();

      for (const raw of rawEvents) {
        if (!raw || raw.ID === undefined || raw.ID === null) continue;
        const sabisId = Number(raw.ID);
        if (!Number.isInteger(sabisId) || seenIds.has(sabisId)) continue;
        seenIds.add(sabisId);

        const norm = normalizeEvent(raw, club);
        if (!norm) continue;

        const existing = queryOne(
          `SELECT id, content_hash, title, start_at, end_at, location, is_absurd, absurd_reason, is_hidden, user_toggled, is_deleted FROM ${table} WHERE club_slug = ? AND sabis_id = ?`,
          [norm.club_slug, norm.sabis_id]
        );

        if (!existing) {
          const insertedId = runSql(
            `INSERT INTO ${table}
              (source, sabis_id, club_slug, club_name, title, description, location, start_at, end_at, all_day, is_absurd, absurd_reason, is_hidden, user_toggled, content_hash, last_sync_id, created_at, updated_at)
             VALUES ('sabis', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
            [
              norm.sabis_id,
              norm.club_slug,
              norm.club_name,
              norm.title,
              norm.description,
              norm.location,
              norm.start_at,
              norm.end_at,
              norm.all_day,
              norm.is_absurd,
              norm.absurd_reason,
              norm.is_absurd,
              norm.content_hash,
              syncId,
              nowIso,
              nowIso
            ],
            false
          );

          runSql(
            `INSERT INTO sync_logs (sync_id, category_id, event_id, action, club_name, event_title, event_start, change_summary)
             VALUES (?, ?, ?, 'added', ?, ?, ?, ?)`,
            [
              syncId,
              categoryId,
              insertedId,
              norm.club_name,
              norm.title,
              norm.start_at,
              norm.is_absurd ? `Yeni eklendi (İstisnai: ${norm.absurd_reason})` : 'Yeni etkinlik eklendi'
            ],
            false
          );
          addedCount++;
        } else if (existing.is_deleted === 1) {
          // Daha önce soft-delete edilmiş kayıt SABİS listesinde tekrar göründü → geri getir
          const keepUserState = existing.user_toggled === 1;
          const nextIsAbsurd = keepUserState ? existing.is_absurd : norm.is_absurd;
          const nextReason = keepUserState ? existing.absurd_reason : norm.absurd_reason;
          const nextIsHidden = keepUserState ? existing.is_hidden : norm.is_absurd;

          runSql(
            `UPDATE ${table}
             SET is_deleted = 0, club_name = ?, title = ?, description = ?, location = ?, start_at = ?, end_at = ?, all_day = ?,
                 is_absurd = ?, absurd_reason = ?, is_hidden = ?, content_hash = ?, last_sync_id = ?, updated_at = ?
             WHERE id = ?`,
            [
              norm.club_name,
              norm.title,
              norm.description,
              norm.location,
              norm.start_at,
              norm.end_at,
              norm.all_day,
              nextIsAbsurd,
              nextReason,
              nextIsHidden,
              norm.content_hash,
              syncId,
              nowIso,
              existing.id
            ],
            false
          );

          runSql(
            `INSERT INTO sync_logs (sync_id, category_id, event_id, action, club_name, event_title, event_start, change_summary)
             VALUES (?, ?, ?, 'restored', ?, ?, ?, ?)`,
            [
              syncId,
              categoryId,
              existing.id,
              norm.club_name,
              norm.title,
              norm.start_at,
              existing.content_hash !== norm.content_hash
                ? 'Silinmiş kayıt SABİS listesinde tekrar görüldü, geri getirildi (içerik güncellendi)'
                : 'Silinmiş kayıt SABİS listesinde tekrar görüldü, geri getirildi'
            ],
            false
          );
          addedCount++;
        } else if (existing.content_hash !== norm.content_hash) {
          const changes = [];
          if (existing.title !== norm.title) changes.push('Başlık değişti');
          if (existing.start_at !== norm.start_at || existing.end_at !== norm.end_at) {
            changes.push(`Tarih/Saat: ${existing.start_at} → ${norm.start_at}`);
          }
          if (existing.location !== norm.location) {
            changes.push(`Yer: ${existing.location} → ${norm.location}`);
          }
          if (changes.length === 0) changes.push('Açıklama güncellendi');

          const keepUserState = existing.user_toggled === 1;
          const nextIsAbsurd = keepUserState ? existing.is_absurd : norm.is_absurd;
          const nextReason = keepUserState ? existing.absurd_reason : norm.absurd_reason;
          const nextIsHidden = keepUserState ? existing.is_hidden : norm.is_absurd;

          runSql(
            `UPDATE ${table}
             SET club_name = ?, title = ?, description = ?, location = ?, start_at = ?, end_at = ?, all_day = ?,
                 is_absurd = ?, absurd_reason = ?, is_hidden = ?, content_hash = ?, last_sync_id = ?, updated_at = ?
             WHERE id = ?`,
            [
              norm.club_name,
              norm.title,
              norm.description,
              norm.location,
              norm.start_at,
              norm.end_at,
              norm.all_day,
              nextIsAbsurd,
              nextReason,
              nextIsHidden,
              norm.content_hash,
              syncId,
              nowIso,
              existing.id
            ],
            false
          );

          runSql(
            `INSERT INTO sync_logs (sync_id, category_id, event_id, action, club_name, event_title, event_start, change_summary)
             VALUES (?, ?, ?, 'updated', ?, ?, ?, ?)`,
            [syncId, categoryId, existing.id, norm.club_name, norm.title, norm.start_at, changes.join(' | ')],
            false
          );
          updatedCount++;
        }
      }

      // ---- Soft-delete: yeni listede artık bulunmayan SABİS kayıtları ----
      // Buraya yalnızca başarıyla çekilip ayrıştırılan (error === null, rawEvents !== null)
      // kulüpler gelir. Yalnızca source = 'sabis' kayıtlarına dokunulur; manuel kayıtlar korunur.
      const staleRows = queryAll(
        `SELECT id, sabis_id, club_name, title, start_at FROM ${table}
         WHERE club_slug = ? AND source = 'sabis' AND is_deleted = 0`,
        [club.slug]
      );

      for (const row of staleRows) {
        if (seenIds.has(Number(row.sabis_id))) continue;

        runSql(
          `UPDATE ${table}
           SET is_deleted = 1, last_sync_id = ?, updated_at = ?
           WHERE id = ? AND source = 'sabis'`,
          [syncId, nowIso, row.id],
          false
        );

        runSql(
          `INSERT INTO sync_logs (sync_id, category_id, event_id, action, club_name, event_title, event_start, change_summary)
           VALUES (?, ?, ?, 'deleted', ?, ?, ?, ?)`,
          [
            syncId,
            categoryId,
            row.id,
            row.club_name,
            row.title,
            row.start_at,
            'SABİS listesinden kaldırıldı (yumuşak silme)'
          ],
          false
        );
        deletedCount++;
      }
    }

    runSql(
      `UPDATE sync_runs
       SET finished_at = ?, status = 'completed', clubs_scanned = ?, added_count = ?, updated_count = ?, deleted_count = ?
       WHERE id = ?`,
      [new Date().toISOString(), clubsScanned, addedCount, updatedCount, deletedCount, syncId],
      false
    );

    persist();

    return {
      syncId,
      status: 'completed',
      clubsScanned,
      addedCount,
      updatedCount,
      deletedCount,
      failedClubs: failedClubs.map((p) => p.club.slug)
    };
  } catch (error) {
    runSql(
      `UPDATE sync_runs
       SET finished_at = ?, status = 'failed', clubs_scanned = ?, added_count = ?, updated_count = ?, deleted_count = ?, error_message = ?
       WHERE id = ?`,
      [new Date().toISOString(), clubsScanned, addedCount, updatedCount, deletedCount, error.message, syncId],
      true
    );
    throw error;
  }
}

module.exports = { runSync };