/**
 * @module db/schema
 *
 * SQLite schema (9 core tables + 1 FTS5 virtual table), read-only/writable
 * connection helpers, and atomic batch-swap support.
 */

import * as fs from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { LoreSchemaError } from '../types.js';

export type { Database };

export const LORE_SCHEMA_VERSION = 2;
export const LORE_SCHEMA_FORMAT = 'lore-scip-v2';

const DDL = `
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE units (
  id            TEXT PRIMARY KEY,
  root_path     TEXT NOT NULL,
  ecosystem     TEXT NOT NULL,
  manifest_path TEXT,
  manifest_hash TEXT,
  indexer       TEXT,
  status        TEXT NOT NULL,
  error         TEXT
);

CREATE TABLE files (
  path          TEXT PRIMARY KEY,
  language      TEXT NOT NULL,
  unit_id       TEXT REFERENCES units(id) ON DELETE SET NULL,
  hash          TEXT NOT NULL,
  mtime_ms      INTEGER NOT NULL DEFAULT 0,
  size_bytes    INTEGER NOT NULL,
  line_count    INTEGER NOT NULL,
  source        TEXT NOT NULL,
  scip_indexed  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_files_unit ON files(unit_id);
CREATE INDEX idx_files_language ON files(language);

CREATE TABLE symbols (
  id             TEXT PRIMARY KEY,
  scip_id        TEXT NOT NULL UNIQUE,
  file_path      TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  tokens         TEXT NOT NULL DEFAULT '',
  kind           TEXT NOT NULL,
  parent_id      TEXT,
  start_line     INTEGER NOT NULL,
  start_col      INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  end_col        INTEGER NOT NULL,
  selection_line INTEGER NOT NULL,
  selection_col  INTEGER NOT NULL,
  signature      TEXT,
  documentation  TEXT,
  is_exported    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_symbols_file ON symbols(file_path);
CREATE INDEX idx_symbols_name ON symbols(name);
CREATE INDEX idx_symbols_qualified_name ON symbols(qualified_name);
CREATE INDEX idx_symbols_parent ON symbols(parent_id);
CREATE INDEX idx_symbols_kind ON symbols(kind);

CREATE TABLE edges (
  id                 INTEGER PRIMARY KEY,
  kind               TEXT NOT NULL,
  source_id          TEXT,
  source_file        TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  target_id          TEXT NOT NULL,
  target_name        TEXT NOT NULL,
  target_scip_id     TEXT,
  line               INTEGER,
  col                INTEGER,
  roles              INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_edges_source ON edges(source_id, kind);
CREATE INDEX idx_edges_target ON edges(target_id, kind);
CREATE INDEX idx_edges_source_file ON edges(source_file);

CREATE TABLE file_imports (
  id               INTEGER PRIMARY KEY,
  source_file      TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
  target_file      TEXT,
  raw_specifier    TEXT NOT NULL,
  external_package TEXT,
  line             INTEGER
);
CREATE INDEX idx_file_imports_source ON file_imports(source_file);
CREATE INDEX idx_file_imports_target ON file_imports(target_file);

CREATE VIRTUAL TABLE symbols_fts USING fts5(
  name,
  qualified_name,
  tokens,
  signature,
  documentation,
  content='symbols',
  content_rowid='rowid'
);

CREATE TABLE communities (
  id                TEXT PRIMARY KEY,
  parent_id         TEXT REFERENCES communities(id) ON DELETE CASCADE,
  level             INTEGER NOT NULL,
  label             TEXT NOT NULL,
  kind              TEXT NOT NULL,
  hub_symbols_json  TEXT NOT NULL DEFAULT '[]',
  sample_files_json TEXT NOT NULL DEFAULT '[]',
  symbol_count      INTEGER NOT NULL DEFAULT 0,
  file_count        INTEGER NOT NULL DEFAULT 0,
  total_lines       INTEGER NOT NULL DEFAULT 0,
  has_children      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_communities_parent ON communities(parent_id);

CREATE TABLE community_members (
  community_id TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  symbol_id    TEXT REFERENCES symbols(id) ON DELETE CASCADE,
  file_path    TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE
);
CREATE INDEX idx_community_members_community ON community_members(community_id);
CREATE INDEX idx_community_members_file ON community_members(file_path);
CREATE INDEX idx_community_members_symbol ON community_members(symbol_id);
CREATE UNIQUE INDEX idx_community_members_unique
  ON community_members(community_id, file_path, COALESCE(symbol_id, ''));

CREATE TABLE community_edges (
  parent_id TEXT REFERENCES communities(id) ON DELETE CASCADE,
  from_id   TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  to_id     TEXT NOT NULL REFERENCES communities(id) ON DELETE CASCADE,
  weight    INTEGER NOT NULL,
  PRIMARY KEY (from_id, to_id)
);
CREATE INDEX idx_community_edges_parent ON community_edges(parent_id);
`;

const FTS_TRIGGERS_DDL = `
CREATE TRIGGER IF NOT EXISTS symbols_ai AFTER INSERT ON symbols BEGIN
  INSERT INTO symbols_fts(rowid, name, qualified_name, tokens, signature, documentation)
  VALUES (new.rowid, new.name, new.qualified_name, new.tokens, new.signature, new.documentation);
END;

CREATE TRIGGER IF NOT EXISTS symbols_ad AFTER DELETE ON symbols BEGIN
  INSERT INTO symbols_fts(symbols_fts, rowid, name, qualified_name, tokens, signature, documentation)
  VALUES ('delete', old.rowid, old.name, old.qualified_name, old.tokens, old.signature, old.documentation);
END;

CREATE TRIGGER IF NOT EXISTS symbols_au AFTER UPDATE ON symbols BEGIN
  INSERT INTO symbols_fts(symbols_fts, rowid, name, qualified_name, tokens, signature, documentation)
  VALUES ('delete', old.rowid, old.name, old.qualified_name, old.tokens, old.signature, old.documentation);
  INSERT INTO symbols_fts(rowid, name, qualified_name, tokens, signature, documentation)
  VALUES (new.rowid, new.name, new.qualified_name, new.tokens, new.signature, new.documentation);
END;
`;

const REQUIRED_TABLES = [
  'meta',
  'units',
  'files',
  'symbols',
  'edges',
  'file_imports',
  'symbols_fts',
  'communities',
  'community_members',
  'community_edges',
] as const;

export interface CreateFreshDbOptions {
  /** Defer installing FTS5 sync triggers so batch ingest can bulk-rebuild once via `rebuildAndEnableFts()`. */
  deferFtsTriggers?: boolean;
}

/**
 * Create a brand-new SQLite database at `dbPath` with the Lore schema.
 * Callers typically pass a temporary staging path and atomically swap it into
 * place via `finalizeAtomicDb()`.
 */
export function createFreshDb(dbPath: string, options: CreateFreshDbOptions = {}): Database.Database {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(dirname(dbPath), { recursive: true });
    removeDbFiles(dbPath);
  }
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('recursive_triggers = ON');
    db.pragma('cache_size = -64000');
    db.exec(DDL);
    if (!options.deferFtsTriggers) {
      db.exec(FTS_TRIGGERS_DDL);
    }
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(LORE_SCHEMA_VERSION));
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_format', LORE_SCHEMA_FORMAT);
    db.pragma(`user_version = ${LORE_SCHEMA_VERSION}`);
    return db;
  } catch (error) {
    db.close();
    if (dbPath !== ':memory:') removeDbFiles(dbPath);
    throw error;
  }
}

/**
 * Bulk-rebuild `symbols_fts` from `symbols` and ensure the incremental sync
 * triggers (`symbols_ai`, `symbols_ad`, `symbols_au`) are installed.
 */
export function rebuildAndEnableFts(db: Database.Database): void {
  db.exec("INSERT INTO symbols_fts(symbols_fts) VALUES('rebuild')");
  db.exec(FTS_TRIGGERS_DDL);
}

/**
 * Checkpoint WAL, analyze query planner stats, close `db`, and atomically
 * replace `targetPath` with `tempPath`.
 */
export function finalizeAtomicDb(db: Database.Database, tempPath: string, targetPath: string): void {
  db.exec('ANALYZE');
  db.pragma('wal_checkpoint(TRUNCATE)');
  // Switch back to DELETE journal before rename so the swapped file is self-contained
  // with no dangling -wal / -shm sidecars.
  db.pragma('journal_mode = DELETE');
  db.close();

  fs.mkdirSync(dirname(targetPath), { recursive: true });
  fs.renameSync(tempPath, targetPath);
  // Best-effort cleanup of any stale WAL/SHM sidecars left by an older DB at targetPath.
  for (const suffix of ['-wal', '-shm']) {
    try { fs.unlinkSync(`${targetPath}${suffix}`); } catch { /* ignore */ }
  }
}

/** Allocate a unique staging path alongside `targetPath` for atomic swap. */
export function makeStagingDbPath(targetPath: string): string {
  const dir = dirname(targetPath);
  const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  return join(dir, `.lore-staging-${stamp}.db`);
}

/** Best-effort removal of a SQLite file and its WAL/SHM sidecars. */
export function removeDbFiles(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { fs.unlinkSync(`${dbPath}${suffix}`); } catch { /* ignore */ }
  }
}

/**
 * Open an existing Lore database in strict read-only mode and validate schema
 * compatibility synchronously.
 */
export function openReadOnlyDb(dbPath: string): Database.Database {
  if (!fs.existsSync(dbPath)) {
    throw new LoreSchemaError(`Lore database does not exist: ${dbPath}`);
  }
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('cache_size = -64000');
    assertSchemaCompatible(db, dbPath);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function assertSchemaCompatible(db: Database.Database, label = 'database'): void {
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all() as Array<{ name: string }>)
      .map((row) => row.name),
  );
  for (const required of REQUIRED_TABLES) {
    if (!tables.has(required)) {
      throw new LoreSchemaError(
        `Incompatible Lore database (${label}): missing required table "${required}". Rebuild with \`lore index\`.`,
      );
    }
  }
  const userVersion = db.pragma('user_version', { simple: true }) as number;
  const metaVersion = getMeta(db, 'schema_version');
  const metaFormat = getMeta(db, 'schema_format');
  if (
    userVersion !== LORE_SCHEMA_VERSION
    || metaVersion !== String(LORE_SCHEMA_VERSION)
    || metaFormat !== LORE_SCHEMA_FORMAT
  ) {
    throw new LoreSchemaError(
      `Incompatible Lore schema (${label}): expected ${LORE_SCHEMA_FORMAT} v${LORE_SCHEMA_VERSION}, found format=${metaFormat ?? 'none'} user_version=${userVersion} meta_version=${metaVersion ?? 'none'}. Rebuild with \`lore index\`.`,
    );
  }
}

export function setMeta(db: Database.Database, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
}

export function getMeta(db: Database.Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}
