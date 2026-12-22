const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

const DB_PATH = path.join(__dirname, 'sabis_events.sqlite');
let db = null;

function persist() {
  if (!db) return;
  const data = db.export();
  fs.writeFileSync(DB_PATH, Buffer.from(data));
}

const VALID_CATEGORY_IDS = [1, 2, 3, 4, 5, 6];

function getEventsTableName(categoryId) {
  const id = Number(categoryId);
  if (!Number.isInteger(id) || !VALID_CATEGORY_IDS.includes(id)) {
    throw new Error(
      `Geçersiz kategori ID: ${categoryId}. İzin verilen değerler: ${VALID_CATEGORY_IDS.join(', ')}.`
    );
  }
  return `events_cat_${id}`;
}

function tableExists(name) {
  const row = queryOne(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    [name]
  );
  return Boolean(row);
}

function safeAddColumn(sql) {
  try {
    db.run(sql);
  } catch (_) {
    // Sütun zaten varsa yoksay
  }
}

function hasColumn(table, column) {
  const rows = queryAll(`PRAGMA table_info(${table})`);
  return rows.some((r) => r.name === column);
}

function createEventsTable(categoryId) {
  const table = getEventsTableName(categoryId);
  db.run(`
    CREATE TABLE IF NOT EXISTS ${table} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL DEFAULT 'sabis',
      sabis_id INTEGER,
      club_slug TEXT NOT NULL,
      club_name TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      location TEXT,
      start_at TEXT NOT NULL,
      end_at TEXT NOT NULL,
      all_day INTEGER NOT NULL DEFAULT 0,
      is_absurd INTEGER NOT NULL DEFAULT 0,
      absurd_reason TEXT,
      is_hidden INTEGER NOT NULL DEFAULT 0,
      user_toggled INTEGER NOT NULL DEFAULT 0,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT,
      last_sync_id INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(club_slug, sabis_id)
    );
  `);
}

async function initDb() {
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }

  // ---- Tek seferlik migration: eski karışık `events` tablosu varsa temizle ----
  if (tableExists('events')) {
    db.run('DROP TABLE events');
    db.run('DROP TABLE IF EXISTS sync_runs');
    db.run('DROP TABLE IF EXISTS sync_logs');
  }

  // ---- Kategori bazlı etkinlik tabloları (events_cat_1 ... events_cat_6) ----
  VALID_CATEGORY_IDS.forEach((id) => createEventsTable(id));

  db.run(`
    CREATE TABLE IF NOT EXISTS sync_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER NOT NULL DEFAULT 4,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL DEFAULT 'running',
      clubs_scanned INTEGER NOT NULL DEFAULT 0,
      added_count INTEGER NOT NULL DEFAULT 0,
      updated_count INTEGER NOT NULL DEFAULT 0,
      deleted_count INTEGER NOT NULL DEFAULT 0,
      trigger_source TEXT NOT NULL DEFAULT 'manual',
      error_message TEXT
    );

    CREATE TABLE IF NOT EXISTS sync_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sync_id INTEGER NOT NULL,
      category_id INTEGER NOT NULL DEFAULT 4,
      event_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      club_name TEXT NOT NULL,
      event_title TEXT NOT NULL,
      event_start TEXT NOT NULL,
      change_summary TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // Ara sürüm veritabanları için geriye dönük sütun geçişi
  safeAddColumn('ALTER TABLE sync_runs ADD COLUMN category_id INTEGER NOT NULL DEFAULT 4');
  safeAddColumn('ALTER TABLE sync_logs ADD COLUMN category_id INTEGER NOT NULL DEFAULT 4');

  // ---- Soft-delete & AI tetikleyici sütun geçişi ----
  // Mevcut veritabanında eksik sütun varsa değişiklikten önce tek seferlik .bak yedeği al
  const needsSoftDeleteMigration =
    VALID_CATEGORY_IDS.some((id) => !hasColumn(`events_cat_${id}`, 'is_deleted')) ||
    !hasColumn('sync_runs', 'trigger_source') ||
    !hasColumn('sync_runs', 'deleted_count');

  if (needsSoftDeleteMigration && fs.existsSync(DB_PATH)) {
    try {
      fs.copyFileSync(DB_PATH, `${DB_PATH}.bak`);
    } catch (err) {
      console.warn('Veritabanı yedeği alınamadı:', err.message);
    }
  }

  VALID_CATEGORY_IDS.forEach((id) => {
    safeAddColumn(`ALTER TABLE events_cat_${id} ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0`);
  });
  safeAddColumn("ALTER TABLE sync_runs ADD COLUMN trigger_source TEXT NOT NULL DEFAULT 'manual'");
  safeAddColumn('ALTER TABLE sync_runs ADD COLUMN deleted_count INTEGER NOT NULL DEFAULT 0');

  persist();
  return db;
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function runSql(sql, params = [], autoPersist = true) {
  db.run(sql, params);
  const lastIdRow = queryOne('SELECT last_insert_rowid() AS id');
  if (autoPersist) persist();
  return lastIdRow ? lastIdRow.id : null;
}

function getSetting(key) {
  const row = queryOne('SELECT value FROM settings WHERE key = ?', [key]);
  return row ? row.value : '';
}

function setSetting(key, value) {
  runSql(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [key, value]
  );
}

module.exports = {
  initDb,
  persist,
  queryAll,
  queryOne,
  runSql,
  getSetting,
  setSetting,
  VALID_CATEGORY_IDS,
  getEventsTableName
};