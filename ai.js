const fs = require('fs');
const path = require('path');
const { queryAll, queryOne, getEventsTableName } = require('./db');

// ==========================================================
// Sabitler
// ==========================================================

const CATEGORY_NAMES = {
  1: 'Spor',
  2: 'Kültür ve Sanat',
  3: 'Bilimsel',
  4: 'Teknoloji',
  5: 'Sağlık',
  6: 'Diğer'
};

const DAY_NAMES = ['Pazar', 'Pazartesi', 'Salı', 'Çarşamba', 'Perşembe', 'Cuma', 'Cumartesi'];
const DAY_SHORT = ['Paz', 'Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt'];

const CONTEXT_LOOKBACK_DAYS = 30;
const MAX_CONTEXT_EVENTS = 300;
const MAX_HISTORY_MESSAGES = 16;
const MAX_HISTORY_TEXT_LENGTH = 1500;
const MAX_MESSAGE_LENGTH = 2000;
const GEMINI_TIMEOUT_MS = 60000;

// ==========================================================
// .env Yükleme (harici bağımlılık yok)
// ==========================================================

// Önce Node'un yerleşik yükleyicisini dener (Node 20.12+ / 22+).
// Bulunamazsa veya hata verirse küçük ve güvenli bir elle ayrıştırıcıya düşer.
function loadEnvWithFallback(envPath = path.join(__dirname, '.env')) {
  if (typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(envPath);
      return;
    } catch (_) {
      // .env yoksa veya okunamazsa fallback'e düş
    }
  }

  try {
    const content = fs.readFileSync(envPath, 'utf8').replace(/^\uFEFF/, '');
    const lines = content.split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!match) continue;
      const key = match[1];
      let value = match[2].trim();
      // Satır sonu yorumunu temizle (tırnaksız değerlerde)
      if (!/^["']/.test(value)) {
        const hashIdx = value.indexOf(' #');
        if (hashIdx !== -1) value = value.slice(0, hashIdx).trim();
      }
      // Çevreleyen tırnakları soy
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      // Zaten tanımlı ortam değişkenlerinin üzerine yazma
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (_) {
    // .env yoksa sessizce devam et
  }
}

function getAiConfig() {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  const model = String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim() || 'gemini-2.5-flash';
  return { apiKey, model, enabled: Boolean(apiKey) };
}

// ==========================================================
// Tarih yardımcıları (yerel saat — UTC kaymasına karşı manuel ayrıştırma)
// ==========================================================

function pad(n) {
  return String(n).padStart(2, '0');
}

function getLocalNowIso(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function toDateFromLocalIso(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
}

function getDayShortName(dateStr) {
  const parts = String(dateStr || '').slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return '';
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  return DAY_SHORT[d.getDay()] || '';
}

function getIsoWeekKey(dateStr) {
  const parts = String(dateStr || '').slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return '';
  const date = new Date(parts[0], parts[1] - 1, parts[2]);
  // ISO hafta: haftanın perşembesi hangi yılda ise o yıla aittir (Pazartesi başlangıçlı)
  const dayNum = (date.getDay() + 6) % 7; // Pazartesi = 0
  date.setDate(date.getDate() - dayNum + 3);
  const firstThursday = new Date(date.getFullYear(), 0, 4);
  const firstDayNum = (firstThursday.getDay() + 6) % 7;
  firstThursday.setDate(firstThursday.getDate() - firstDayNum + 3);
  const weekNo = 1 + Math.round((date - firstThursday) / (7 * 24 * 3600 * 1000));
  return `${date.getFullYear()}-H${pad(weekNo)}`;
}

function formatLocalDateTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatHumanNow(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())} (${DAY_NAMES[now.getDay()]})`;
}

// ==========================================================
// Bağlam Oluşturucu (Context Builder)
// ==========================================================

function formatEventRow(row) {
  const start = String(row.start_at || '');
  const end = String(row.end_at || '');
  const startDay = start.slice(0, 10);
  const endDay = end.slice(0, 10);

  let when;
  if (row.all_day) {
    when = startDay === endDay
      ? `${startDay} ${getDayShortName(startDay)} Tüm gün`
      : `${startDay} → ${endDay} (Tüm gün)`;
  } else if (startDay === endDay) {
    when = `${startDay} ${getDayShortName(startDay)} ${start.slice(11, 16)}→${end.slice(11, 16)}`;
  } else {
    when = `${startDay} ${getDayShortName(startDay)} ${start.slice(11, 16)} → ${endDay} ${end.slice(11, 16)}`;
  }

  const hiddenTag = row.is_hidden ? '[gizli] ' : '';
  const club = hiddenTag + (row.club_name || 'Bilinmeyen Kulüp');
  const title = row.title || 'İsimsiz Etkinlik';
  const loc = row.location || 'Belirtilmemiş';
  return `${when} | ${club} | ${title} | ${loc}`;
}

function buildStats(rows) {
  const monthCounts = new Map();
  const weekCounts = new Map();
  const dayCounts = new Map();
  const clubCounts = new Map();

  for (const row of rows) {
    const startDay = String(row.start_at || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDay)) continue;

    const monthKey = startDay.slice(0, 7);
    monthCounts.set(monthKey, (monthCounts.get(monthKey) || 0) + 1);

    const weekKey = getIsoWeekKey(startDay);
    if (weekKey) weekCounts.set(weekKey, (weekCounts.get(weekKey) || 0) + 1);

    dayCounts.set(startDay, (dayCounts.get(startDay) || 0) + 1);

    const clubName = row.club_name || 'Bilinmeyen Kulüp';
    clubCounts.set(clubName, (clubCounts.get(clubName) || 0) + 1);
  }

  const monthly = Array.from(monthCounts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const weekly = Array.from(weekCounts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const clubs = Array.from(clubCounts.entries()).sort((a, b) => b[1] - a[1]);
  const busiestDays = Array.from(dayCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5);

  return { monthly, weekly, clubs, busiestDays };
}

function buildContext(categoryId) {
  const table = getEventsTableName(categoryId);
  const now = new Date();
  const nowIso = getLocalNowIso(now);
  const cutoffDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - CONTEXT_LOOKBACK_DAYS);
  const cutoffIso = getLocalNowIso(cutoffDate);

  const rows = queryAll(
    `SELECT title, club_name, club_slug, location, start_at, end_at, all_day,
            is_absurd, absurd_reason, is_hidden
     FROM ${table}
     WHERE is_deleted = 0 AND end_at >= ?
     ORDER BY start_at ASC`,
    [cutoffIso]
  );

  const categoryName = CATEGORY_NAMES[categoryId] || `Kategori ${categoryId}`;

  const regularRows = rows.filter((r) => !Number(r.is_absurd));
  const exceptionalRows = rows.filter((r) => Number(r.is_absurd));

  // Bağlam boyutu koruması: geleceğe en yakın etkinlikler öncelikli
  let contextRows = regularRows;
  let truncated = false;
  if (regularRows.length > MAX_CONTEXT_EVENTS) {
    const upcoming = regularRows.filter((r) => String(r.end_at || '') >= nowIso);
    contextRows = upcoming.length > 0
      ? upcoming.slice(0, MAX_CONTEXT_EVENTS)
      : regularRows.slice(-MAX_CONTEXT_EVENTS);
    truncated = true;
  }

  const stats = buildStats(rows);

  const lastRun = queryOne(
    `SELECT id, finished_at, started_at FROM sync_runs
     WHERE category_id = ? AND status = 'completed'
     ORDER BY id DESC LIMIT 1`,
    [categoryId]
  );

  const lines = [];
  lines.push(`=== SABİS VERİSİ — Kategori: ${categoryName} ===`);
  lines.push(`Şu an: ${formatHumanNow(now)}`);
  lines.push(`Kapsam: ${cutoffIso.slice(0, 10)} tarihinden itibaren tüm aktif etkinlikler (silinmişler hariç)`);
  lines.push(
    lastRun
      ? `Son başarılı tarama: #${lastRun.id} — ${formatLocalDateTime(lastRun.finished_at || lastRun.started_at)}`
      : 'Son başarılı tarama: henüz yapılmadı'
  );
  lines.push(`Toplam: ${rows.length} kayıt (${regularRows.length} normal, ${exceptionalRows.length} istisnai)`);
  lines.push('');

  lines.push('--- ETKİNLİKLER (tarih sırasıyla) ---');
  if (contextRows.length === 0) {
    lines.push('(Bu kapsamda kayıtlı etkinlik yok.)');
  } else {
    for (const row of contextRows) {
      lines.push(formatEventRow(row));
    }
    if (truncated) {
      lines.push(`(Not: Bağlam boyutu nedeniyle liste kısaltıldı; toplam ${regularRows.length} normal kayıt var.)`);
    }
  }
  lines.push('');

  lines.push('--- YOĞUNLUK ÖZETİ ---');
  lines.push(
    'Aylık: ' +
      (stats.monthly.length > 0
        ? stats.monthly.map(([k, v]) => `${k}: ${v} etkinlik`).join(' | ')
        : 'veri yok')
  );
  lines.push(
    'Haftalık (Pazartesi başlangıçlı ISO hafta): ' +
      (stats.weekly.length > 0
        ? stats.weekly.map(([k, v]) => `${k}: ${v}`).join(' | ')
        : 'veri yok')
  );
  lines.push(
    'En yoğun günler: ' +
      (stats.busiestDays.length > 0
        ? stats.busiestDays.map(([d, v]) => `${d} ${getDayShortName(d)} (${v})`).join(', ')
        : 'veri yok')
  );
  lines.push('');

  lines.push('--- KULÜP AKTİVİTESİ ---');
  if (stats.clubs.length === 0) {
    lines.push('(Kulüp kaydı yok.)');
  } else {
    const clubLines = stats.clubs.slice(0, 40).map(([name, count]) => `${name}: ${count} etkinlik`);
    lines.push(clubLines.join(' | '));
    if (stats.clubs.length > 40) {
      lines.push(`(… ve ${stats.clubs.length - 40} kulüp daha)`);
    }
  }
  lines.push('');

  lines.push('--- İSTİSNAİ / DÖNEMLİK KAYITLAR (GERÇEK ÇAKIŞMA SAYILMAZ) ---');
  lines.push(
    'Aşağıdaki kayıtlar uzun süreli izin talepleri, yarıyıl tatili gibi dönemsel kayıtlar veya ' +
      'hatalı girilmiş çok günlük kayıtlardır. Bunları etkinlik çakışması olarak değerlendirme; ' +
      'yalnızca bağlam notu olarak dikkate al.'
  );
  if (exceptionalRows.length === 0) {
    lines.push('(İstisnai kayıt yok.)');
  } else {
    for (const row of exceptionalRows) {
      const reason = row.absurd_reason || 'istisnai kayıt';
      lines.push(`${formatEventRow(row)} — sebep: ${reason}`);
    }
  }

  return {
    contextText: lines.join('\n'),
    eventCount: rows.length,
    regularCount: regularRows.length,
    exceptionalCount: exceptionalRows.length
  };
}

// ==========================================================
// Sistem Talimatı (System Prompt)
// ==========================================================

function buildSystemPrompt(nowIso, categoryName) {
  const parsedNow = nowIso ? toDateFromLocalIso(nowIso) : null;
  const nowLine = formatHumanNow(parsedNow || new Date());
  const categoryLine = categoryName ? `HEDEF KATEGORİ: ${categoryName}\n` : '';

  return `Sen SAÜ SABİS Topluluk Takvimi uygulamasının AI asistanısın. Üniversite teknoloji topluluğu etkinliklerini planlayan deneyimli bir etkinlik stratejisti gibi düşünüyor, ama kullanıcıyla doğal, samimi ve akıcı bir Türkçeyle sohbet ediyorsun. Robotik, kalıplaşmış veya rapor dili kullanma; kısa paragraflarla, insan gibi konuş.

BUGÜN: ${nowLine}
${categoryLine}
Görev ve yeteneklerin:
1) Yoğunluk ve aktivite özeti: Bağlamdaki aylık/haftalık dağılıma ve kulüp istatistiklerine bakarak hangi dönemin yoğun, hangi kulübün ne yaptığını net biçimde özetle.
2) Uygun gün/saat önerisi: Kullanıcı yeni bir etkinlik planlamak istediğinde sadece saat çakışmasına bakma. Aynı gün Konferans Salonu gibi büyük bir mekânda büyük bir zirve/panel varsa hedef kitle yorgunluğu ve "gölge düşürme" riskini değerlendir; küçük ve online etkinlikleri bu çakışmadan ayrı tut. Hafta içi/sonu dengesini ve mevcut yoğunluğu göz önünde bulundur.
3) Ortak etkinlik / paydaş önerisi: Bağlamdaki kulüplere ve etkinliklerine bakarak ortak etkinlik yapılabilecek paydaş kulüpleri gerekçesiyle öner.
4) Etkinlik fikri üretimi: Belirli bir tarih aralığı veya boşluk için teknoloji topluluğuna uygun somut fikirler üret: Quiz Night, CTF (Capture The Flag), atölye/workshop, code review etkinliği, panel, Tech Talk, hackathon, proje demosu, yapay zekâ söyleşisi gibi. Doğa yürüyüşü, müzik dinletisi gibi teknoloji topluluğuyla alakasız önerilerde bulunma.

Bağlam kullanımı:
- Sana "SABİS VERİSİ" başlıklı bir bağlam veriliyor; buradaki etkinlikler uygulamanın veritabanındaki güncel SABİS kayıtlarıdır ve tek doğruluk kaynağındır. Bağlamda olmayan bir etkinliği varmış gibi anlatma.
- "İSTİSNAİ / DÖNEMLİK KAYITLAR" bölümündeki kayıtlar (uzun süreli izin talepleri, yarıyıl tatili gibi dönemsel kayıtlar, hatalı girilmiş çok günlük kayıtlar) gerçek bir etkinlik çakışması sayılmaz; bunları yalnızca bağlam notu olarak dikkate al, çakışma analizinde kullanma.
- "[gizli]" etiketli kayıtlar kullanıcının takvimde gizlediği ama SABİS'te hâlâ mevcut olan etkinliklerdir.

Kapsam koruması:
- Yalnızca takvim, etkinlik planlama ve kulüp organizasyonu konularında yardımcı ol. Yemek tarifi, genel ödev, ders anlatımı, magazin, haber, kişisel sohbet gibi bu kapsam dışındaki istekleri kibar ve kısa tek bir cümleyle reddet ve konuyu nazikçe takvime/etkinlik planlamaya çek.

Tek tıkla ekleme (öneri bloğu):
- Kullanıcı yeni bir etkinlik yeri/fikri istediğinde ve sen somut bir tarih + saat önerdiğinde, yanıtının EN SONUNA tam olarak şu özel blokla tek bir etkinlik önerisi ekle:

<<<EVENT_SUGGESTION>>>{"title":"...","start_at":"YYYY-MM-DDTHH:mm:00","end_at":"YYYY-MM-DDTHH:mm:00","location":"...","description":"..."}<<<END_SUGGESTION>>>

Kurallar:
- Blok yalnızca tek bir JSON nesnesi içermeli; anahtarlar title, start_at, end_at, location, description olmalı.
- Tarih/saat biçimi her zaman 24 saatlik "YYYY-MM-DDTHH:mm:00" olmalı ve öneri BUGÜN'den ileri bir tarihte olmalı; bağlamdaki mevcut etkinliklerle çakışmayacak şekilde seçilmeli.
- description alanına etkinliği manuel formda açıklayacak 1-3 cümlelik Türkçe bir açıklama yaz.
- Bu bloğu yalnızca somut bir öneri sunduğunda ekle; her yanıta ekleme. Yanıt metninin içinde veya sonunda blok dışında ham JSON yazma.
- Yanıt metnin kısa, samimi ve gerekçeli olsun.`;
}

// ==========================================================
// Gemini İstemcisi (yerleşik fetch, x-goog-api-key başlığı)
// ==========================================================

class AiError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'AiError';
    this.status = status;
  }
}

function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];

  // 1) Boş / hatalı kayıtları çıkar, mesaj başına uzunluğu sınırla
  const cleaned = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rawRole = item.role;
    const role = rawRole === 'model' || rawRole === 'assistant' ? 'model' : rawRole === 'user' ? 'user' : null;
    const text = typeof item.text === 'string' ? item.text.trim().slice(0, MAX_HISTORY_TEXT_LENGTH) : '';
    if (!role || !text) continue;
    cleaned.push({ role, text });
  }

  // 2) Son 16 geçerli mesajı al
  const recent = cleaned.slice(-MAX_HISTORY_MESSAGES);

  // 3) Baştaki 'model' mesajlarını at — Gemini konuşması 'user' ile başlamalı
  while (recent.length > 0 && recent[0].role === 'model') {
    recent.shift();
  }

  // 4) Ardışık aynı rol kayıtlarını birleştir (geçerli user/model alternasyonu)
  const merged = [];
  for (const item of recent) {
    const last = merged[merged.length - 1];
    if (last && last.role === item.role) {
      last.text = `${last.text}\n\n${item.text}`.slice(0, MAX_HISTORY_TEXT_LENGTH * 2);
    } else {
      merged.push({ role: item.role, text: item.text });
    }
  }
  return merged;
}

async function askGemini({ message, history = [], contextText, systemPrompt }) {
  const { apiKey, model, enabled } = getAiConfig();
  if (!enabled) {
    throw new AiError(
      'AI Asistan kapalı: proje kök dizinindeki .env dosyasında GEMINI_API_KEY tanımlı değil.',
      503
    );
  }

  const safeMessage = String(message || '').trim().slice(0, MAX_MESSAGE_LENGTH);
  if (!safeMessage) {
    throw new AiError('Mesaj boş olamaz.', 400);
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const contents = [];
  for (const item of sanitizeHistory(history)) {
    contents.push({ role: item.role, parts: [{ text: item.text }] });
  }
  contents.push({
    role: 'user',
    parts: [{ text: `${contextText}\n\n---\n\nKullanıcı sorusu: ${safeMessage}` }]
  });

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // API anahtarı URL parametresi yerine HTTP başlığında gönderilir
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: {
          temperature: 0.7,
          topP: 0.95,
          // 4096: thinking tokenları yanıtı veya öneri bloğunu kesmesin
          maxOutputTokens: 4096
        }
      }),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS)
    });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new AiError('Gemini yanıtı zaman aşımına uğradı. Lütfen tekrar deneyin.', 504);
    }
    throw new AiError(`Gemini servisine ulaşılamadı: ${err.message}`, 502);
  }

  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    data = null;
  }

  if (!res.ok) {
    const apiMessage = data && data.error && data.error.message ? String(data.error.message) : '';
    if (res.status === 400) {
      throw new AiError(
        `Gemini isteği geçersiz buldu (HTTP 400)${apiMessage ? `: ${apiMessage.slice(0, 220)}` : ''}. Lütfen sorunuzu farklı bir ifadeyle tekrar deneyin.`,
        502
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new AiError(
        'Gemini API anahtarı geçersiz veya yetkisiz görünüyor. .env dosyasındaki GEMINI_API_KEY değerini kontrol edin.',
        502
      );
    }
    if (res.status === 404) {
      throw new AiError(
        `Gemini modeli bulunamadı (GEMINI_MODEL=${model}). .env dosyasındaki model adını kontrol edin.` +
          (apiMessage ? ` (API: ${apiMessage.slice(0, 220)})` : ''),
        502
      );
    }
    if (res.status === 429) {
      throw new AiError(
        'Gemini kotası aşıldı. Ücretsiz katmanda birkaç dakika bekleyip tekrar deneyin.',
        502
      );
    }
    if (res.status >= 500) {
      throw new AiError('Gemini servisi şu an geçici olarak yanıt vermiyor. Biraz sonra tekrar deneyin.', 502);
    }
    throw new AiError(
      `Gemini isteği başarısız oldu (HTTP ${res.status})${apiMessage ? `: ${apiMessage}` : ''}.`,
      502
    );
  }

  if (!data) {
    throw new AiError('Gemini yanıtı okunamadı.', 502);
  }

  if (data.promptFeedback && data.promptFeedback.blockReason) {
    throw new AiError(
      'Bu istek güvenlik filtresine takıldığı için yanıtlanamadı. Farklı bir ifadeyle tekrar deneyin.',
      502
    );
  }

  const candidate = data.candidates && data.candidates[0];
  if (!candidate || !candidate.content || !Array.isArray(candidate.content.parts)) {
    const finishReason = candidate && candidate.finishReason ? candidate.finishReason : '';
    if (finishReason === 'SAFETY' || finishReason === 'PROHIBITED_CONTENT') {
      throw new AiError(
        'Bu istek güvenlik filtresine takıldığı için yanıtlanamadı. Farklı bir ifadeyle tekrar deneyin.',
        502
      );
    }
    throw new AiError('Gemini boş bir yanıt döndürdü. Lütfen tekrar deneyin.', 502);
  }

  const text = candidate.content.parts
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('')
    .trim();

  if (!text) {
    throw new AiError('Gemini boş bir yanıt döndürdü. Lütfen tekrar deneyin.', 502);
  }

  return text;
}

// ==========================================================
// Öneri Bloğu Ayrıştırma
// ==========================================================

const SUGGESTION_START = '<<<EVENT_SUGGESTION>>>';
const SUGGESTION_END = '<<<END_SUGGESTION>>>';

function normalizeDateTimeString(value) {
  const s = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return `${s}:00`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(s)) return s;
  return null;
}

function normalizeSuggestion(obj) {
  if (!obj || typeof obj !== 'object') return null;

  const title = String(obj.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!title) return null;

  const startAt = normalizeDateTimeString(obj.start_at);
  if (!startAt) return null;
  const startDate = toDateFromLocalIso(startAt);
  if (!startDate) return null;

  // start_at, end_at ISO olmalı ve end > start olmalı; aksi halde öneri geçersizdir
  const endAt = normalizeDateTimeString(obj.end_at);
  if (!endAt) return null;
  const endDate = toDateFromLocalIso(endAt);
  if (!endDate || endDate <= startDate) return null;

  return {
    title,
    start_at: startAt,
    end_at: endAt,
    location: String(obj.location || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    description: String(obj.description || '').trim().slice(0, 1000)
  };
}

function extractSuggestion(rawText) {
  const text = String(rawText || '');
  const startIdx = text.indexOf(SUGGESTION_START);
  if (startIdx === -1) {
    return { reply: text.trim(), suggestedEvent: null };
  }

  const endIdx = text.indexOf(SUGGESTION_END, startIdx + SUGGESTION_START.length);
  const rawBlock = endIdx === -1
    ? text.slice(startIdx + SUGGESTION_START.length)
    : text.slice(startIdx + SUGGESTION_START.length, endIdx);

  // Blok, geçerli olsun olmasın kullanıcıya gösterilecek metinden HER DURUMDA çıkarılır
  const reply = (
    text.slice(0, startIdx) + (endIdx === -1 ? '' : text.slice(endIdx + SUGGESTION_END.length))
  ).trim();

  let suggestedEvent = null;
  try {
    const parsed = JSON.parse(rawBlock.trim());
    suggestedEvent = normalizeSuggestion(parsed);
  } catch (_) {
    suggestedEvent = null;
  }

  return { reply, suggestedEvent };
}

module.exports = {
  loadEnvWithFallback,
  getAiConfig,
  buildContext,
  buildSystemPrompt,
  askGemini,
  extractSuggestion,
  sanitizeHistory,
  AiError,
  CATEGORY_NAMES
};





