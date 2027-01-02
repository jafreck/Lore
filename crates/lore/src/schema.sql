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
