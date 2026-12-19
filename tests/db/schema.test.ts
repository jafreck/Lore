import { describe, it, expect, afterEach } from 'vitest';
import RawDatabase from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { openDb } from '../../src/db/schema.js';
import {
  CURRENT_LORE_SCHEMA_VERSION,
  inspectLoreSchema,
  LoreSchemaCompatibilityError,
} from '../../src/db/schema-info.js';
import type { Database } from '../../src/db/schema.js';
import {
  beginIndexRun,
  recordIndexerRun,
} from '../../src/db/index-runs.js';
import {
  claimWriterGeneration,
  getBranchRevision,
  reserveBaselineGeneration,
  WriterLeaseFenceError,
} from '../../src/db/meta.js';
import {
  normalizeUnitFilter,
  unitFileExistsClause,
} from '../../src/db/queries/helpers.js';
import {
  getSymbolsByName,
  listSymbols,
} from '../../src/db/queries/symbols.js';
import { semanticSearchSymbols } from '../../src/db/queries/semantic.js';
import { createVec0Tables } from '../../src/db/vec.js';
import {
  cleanupFailedBaselineGeneration,
  cleanupSupersededBaselineRows,
} from '../../src/indexer/baseline-promotion.js';
import {
  dropStagingEffectiveViews,
  installStagingEffectiveViews,
} from '../../src/indexer/staging-views.js';

describe('openDb', () => {
  let db: Database.Database;
  const tempDirs: string[] = [];

  afterEach(() => {
    if (db?.open) db.close();
    for (const directory of tempDirs.splice(0)) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('creates all core tables in-memory', () => {
    db = openDb(':memory:');
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);

    expect(names).toContain('project_units');
    expect(names).toContain('files');
    expect(names).toContain('symbols');
    expect(names).toContain('annotations');
    expect(names).toContain('file_imports');
    expect(names).toContain('symbol_refs');
    expect(names).toContain('symbol_relationships');
    expect(names).toContain('type_refs');
    expect(names).toContain('external_deps');
    expect(names).toContain('symbol_metrics');
    expect(names).toContain('lore_meta');
    expect(names).toContain('baseline_generations');
    expect(names).toContain('branch_revisions');
    expect(names).toContain('index_runs');
    expect(names).toContain('indexer_runs');
    expect(names).toContain('commits');
    expect(names).toContain('commit_files');
    expect(names).toContain('commit_refs');
    expect(names).toContain('dirty_files');
    expect(names).toContain('reverse_deps');
    expect(names).not.toContain('external_symbols');
    expect(names).not.toContain('modules');
    expect(names).not.toContain('file_modules');
    expect(names).not.toContain('symbol_summaries');
    expect(names).not.toContain('symbol_semantic_embeddings');
  });

  it('records and reports the current schema version (v1)', () => {
    db = openDb(':memory:');
    expect(CURRENT_LORE_SCHEMA_VERSION).toBe(1);
    expect(inspectLoreSchema(db)).toMatchObject({
      status: 'current',
      version: CURRENT_LORE_SCHEMA_VERSION,
      requiredVersion: CURRENT_LORE_SCHEMA_VERSION,
      missing: [],
    });
  });

  it('records nullable attempt HEADs and branch revision state', () => {
    db = openDb(':memory:');
    const columns = db.prepare('PRAGMA table_info(branch_revisions)').all() as Array<{ name: string; pk: number; notnull: number }>;
    expect(columns).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'branch', pk: 1, notnull: 1 }),
      expect.objectContaining({ name: 'baseline_head_sha', notnull: 0 }),
      expect.objectContaining({ name: 'overlay_head_sha', notnull: 0 }),
      expect.objectContaining({ name: 'pending_generation', notnull: 0 }),
    ]));
    const run = beginIndexRun(db, {
      mode: 'update', rootDir: '/repo', branch: '', layer: 'overlay', generation: 0,
    });
    expect(db.prepare('SELECT head_sha FROM index_runs WHERE id = ?').get(run))
      .toEqual({ head_sha: null });
    expect(db.prepare('PRAGMA table_info(index_runs)').all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'head_sha', notnull: 0 }),
    ]));
  });

  it('rejects a non-empty non-Lore database before changing journal mode (B1)', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-non-lore-db-'));
    tempDirs.push(directory);
    const dbPath = path.join(directory, 'other.db');
    const raw = new RawDatabase(dbPath);
    raw.exec('CREATE TABLE other (x TEXT)');
    expect((raw.pragma('journal_mode') as Array<{ journal_mode: string }>)[0]?.journal_mode)
      .toBe('delete');
    raw.close();

    expect(() => openDb(dbPath)).toThrow(LoreSchemaCompatibilityError);

    const unchanged = new RawDatabase(dbPath, { readonly: true });
    try {
      expect((unchanged.pragma('journal_mode') as Array<{ journal_mode: string }>)[0]?.journal_mode)
        .toBe('delete');
      expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE name = 'other'").get())
        .toBeDefined();
      expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE name = 'files'").get())
        .toBeUndefined();
    } finally {
      unchanged.close();
    }
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
  });

  it.each([
    {
      name: 'lore_meta marker',
      remove(raw: RawDatabase.Database) {
        raw.prepare("DELETE FROM lore_meta WHERE key = 'schema_version'").run();
      },
      missing: 'schema-version-marker:lore_meta',
    },
    {
      name: 'SQLite user_version marker',
      remove(raw: RawDatabase.Database) {
        raw.pragma('user_version = 0');
      },
      missing: 'schema-version-marker:user_version',
    },
  ])('rejects a current database missing its $name before changing journal mode', ({ remove, missing }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-missing-marker-'));
    tempDirs.push(directory);
    const dbPath = path.join(directory, 'current.db');
    openDb(dbPath).close();

    const raw = new RawDatabase(dbPath);
    raw.pragma('journal_mode = DELETE');
    remove(raw);
    const inspection = inspectLoreSchema(raw);
    expect(inspection.status).toBe('outdated');
    expect(inspection.missing).toContain(missing);
    raw.close();

    expect(() => openDb(dbPath)).toThrow(/outdated or incomplete/u);

    const unchanged = new RawDatabase(dbPath, { readonly: true });
    try {
      expect((unchanged.pragma('journal_mode') as Array<{ journal_mode: string }>)[0]?.journal_mode)
        .toBe('delete');
    } finally {
      unchanged.close();
    }
  });

  it('reports and rejects disagreeing current schema markers', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-mismatched-markers-'));
    tempDirs.push(directory);
    const dbPath = path.join(directory, 'current.db');
    openDb(dbPath).close();

    const raw = new RawDatabase(dbPath);
    raw.prepare("UPDATE lore_meta SET value = ? WHERE key = 'schema_version'")
      .run(String(CURRENT_LORE_SCHEMA_VERSION - 1));
    const inspection = inspectLoreSchema(raw);
    expect(inspection.status).toBe('outdated');
    expect(inspection.missing).toContain(
      `schema-version-marker-mismatch:lore_meta=${CURRENT_LORE_SCHEMA_VERSION - 1},user_version=${CURRENT_LORE_SCHEMA_VERSION}`,
    );
    raw.close();

    expect(() => openDb(dbPath)).toThrow(/outdated or incomplete/u);
  });

  it('rejects a newer database before changing its journal mode', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-newer-schema-'));
    tempDirs.push(directory);
    const dbPath = path.join(directory, 'newer.db');
    const raw = new RawDatabase(dbPath);
    raw.exec('CREATE TABLE sentinel (value TEXT)');
    raw.pragma(`user_version = ${CURRENT_LORE_SCHEMA_VERSION + 1}`);
    expect((raw.pragma('journal_mode') as Array<{ journal_mode: string }>)[0]?.journal_mode)
      .toBe('delete');
    raw.close();

    expect(() => openDb(dbPath)).toThrow(/newer than supported/u);

    const unchanged = new RawDatabase(dbPath, { readonly: true });
    try {
      expect((unchanged.pragma('journal_mode') as Array<{ journal_mode: string }>)[0]?.journal_mode)
        .toBe('delete');
      expect(unchanged.prepare("SELECT name FROM sqlite_master WHERE name = 'sentinel'").get())
        .toBeDefined();
    } finally {
      unchanged.close();
    }
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
  });

  it('creates effective_* views', () => {
    db = openDb(':memory:');
    const views = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = views.map((v) => v.name);

    expect(names).toContain('effective_project_units');
    expect(names).toContain('effective_files');
    expect(names).toContain('effective_symbols');
    expect(names).toContain('effective_symbol_refs');
    expect(names).toContain('effective_type_refs');
    expect(names).toContain('effective_symbol_relationships');
    expect(names).toContain('effective_annotations');
    expect(names).toContain('effective_file_imports');
    expect(names).toContain('effective_symbol_metrics');
  });

  it('allows multiple baseline generations to coexist and selects only the promoted generation', () => {
    db = openDb(':memory:');
    const u1 = Number(db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, manifest_path, tier, generation)
       VALUES ('packages/a', 'main', 'packages/a', 'js-ts', 'packages/a/package.json', 'required', 1)`,
    ).run().lastInsertRowid);
    const u2 = Number(db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, manifest_path, tier, generation)
       VALUES ('packages/a', 'main', 'packages/a', 'js-ts', 'packages/a/package.json', 'required', 2)`,
    ).run().lastInsertRowid);

    db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation, unit_id)
       VALUES ('src/a.ts', 'main', 'typescript', 'generation one', 'baseline', 1, ?)`,
    ).run(u1);
    db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation, unit_id)
       VALUES ('src/a.ts', 'main', 'typescript', 'generation two', 'baseline', 2, ?)`,
    ).run(u2);
    db.prepare(
      "INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)",
    ).run();

    expect(db.prepare(
      "SELECT source, generation, unit_id FROM effective_files WHERE branch = 'main'",
    ).get()).toEqual({ source: 'generation one', generation: 1, unit_id: u1 });
    expect(db.prepare(
      "SELECT id, unit_key, generation FROM effective_project_units WHERE branch = 'main'",
    ).all()).toEqual([{ id: u1, unit_key: 'packages/a', generation: 1 }]);

    // Staging views shadow effective_project_units & effective_files for candidate generation 2
    installStagingEffectiveViews(db, 'main', 2);
    expect(db.prepare('SELECT id, generation FROM effective_project_units').all())
      .toEqual([{ id: u2, generation: 2 }]);
    expect(db.prepare('SELECT source, generation FROM effective_files').all())
      .toEqual([{ source: 'generation two', generation: 2 }]);
    dropStagingEffectiveViews(db);

    db.prepare(
      "UPDATE baseline_generations SET generation = 2 WHERE branch = 'main'",
    ).run();
    expect(db.prepare(
      "SELECT source, generation, unit_id FROM effective_files WHERE branch = 'main'",
    ).get()).toEqual({ source: 'generation two', generation: 2, unit_id: u2 });
    expect(db.prepare(
      "SELECT id, unit_key, generation FROM effective_project_units WHERE branch = 'main'",
    ).all()).toEqual([{ id: u2, unit_key: 'packages/a', generation: 2 }]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('does not expose an initial candidate generation to an independent reader', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-hidden-initial-'));
    tempDirs.push(directory);
    const dbPath = path.join(directory, 'index.db');
    db = openDb(dbPath);
    db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation)
       VALUES ('src/candidate.ts', 'main', 'typescript', 'candidate', 'baseline', 1)`,
    ).run();

    const reader = new RawDatabase(dbPath, { readonly: true });
    try {
      expect(reader.prepare('SELECT path FROM effective_files').all()).toEqual([]);
    } finally {
      reader.close();
    }
  });

  it('creates symbols_fts virtual table', () => {
    db = openDb(':memory:');
    const row = db
      .prepare(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'symbols_fts'",
      )
      .get() as { ok: number } | undefined;
    expect(row?.ok).toBe(1);
  });

  it('stores precise symbol range and selection coordinates', () => {
    db = openDb(':memory:');
    const columns = db.prepare('PRAGMA table_info(symbols)').all() as Array<{ name: string }>;
    const names = columns.map((column) => column.name);
    expect(names).toEqual(expect.arrayContaining([
      'start_character',
      'end_character',
      'selection_line',
      'selection_character',
    ]));
  });

  it('stores import resolution provenance and resets it with a deleted target', () => {
    db = openDb(':memory:');
    const insertFile = db.prepare(
      "INSERT INTO files (path, language) VALUES (?, 'c')",
    );
    const sourceId = Number(insertFile.run('source.c').lastInsertRowid);
    const targetId = Number(insertFile.run('target.h').lastInsertRowid);
    db.prepare(
      `INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method)
       VALUES (?, 'target.h', ?, 'compilation_database')`,
    ).run(sourceId, targetId);

    db.prepare('DELETE FROM files WHERE id = ?').run(targetId);
    const imported = db.prepare(
      'SELECT resolved_id, resolution_method FROM file_imports WHERE file_id = ?',
    ).get(sourceId) as { resolved_id: number | null; resolution_method: string };
    expect(imported).toEqual({ resolved_id: null, resolution_method: 'overlay_stale' });
  });

  it('enables WAL journal mode', () => {
    db = openDb(':memory:');
    const result = db.pragma('journal_mode') as Array<{ journal_mode: string }>;
    // In-memory databases may report 'memory' instead of 'wal'
    expect(['wal', 'memory']).toContain(result[0]?.journal_mode);
  });

  it('enables foreign keys', () => {
    db = openDb(':memory:');
    const result = db.pragma('foreign_keys') as Array<{ foreign_keys: number }>;
    expect(result[0]?.foreign_keys).toBe(1);
  });

  it('is idempotent — calling twice does not error', () => {
    db = openDb(':memory:');
    // Re-run the schema on the same DB should not throw
    expect(() => {
      db.exec(
        "CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, branch TEXT NOT NULL DEFAULT '', language TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0, last_hash TEXT, source TEXT NOT NULL DEFAULT '', indexed_at INTEGER NOT NULL DEFAULT (unixepoch()), layer TEXT NOT NULL DEFAULT 'baseline', generation INTEGER NOT NULL DEFAULT 0, UNIQUE(path, branch, layer))",
      );
    }).not.toThrow();
  });

  it('sets appropriate pragmas for performance', () => {
    db = openDb(':memory:');
    const sync = db.pragma('synchronous') as Array<{ synchronous: number }>;
    // NORMAL = 1
    expect(sync[0]?.synchronous).toBe(1);
  });

  it('creates expected indexes on core tables', () => {
    db = openDb(':memory:');
    const indexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    const names = indexes.map((i) => i.name);

    expect(names).toContain('idx_project_units_branch_gen');
    expect(names).toContain('idx_project_units_ecosystem');
    expect(names).toContain('idx_files_unit_id');
    expect(names).toContain('idx_files_branch_language');
    expect(names).toContain('idx_indexer_runs_unit_key');
    expect(names).toContain('idx_symbols_file_id');
    expect(names).toContain('idx_symbols_name');
    expect(names).toContain('idx_files_layer');
    expect(names).toContain('idx_file_imports_resolution_method');
    expect(names).toContain('idx_commit_files_file_path');
    expect(names).toContain('idx_commit_refs_ref_name');
    expect(names).toContain('idx_dirty_files_path');
  });

  it('can insert and read from tables created by openDb', () => {
    db = openDb(':memory:');
    db.prepare(
      "INSERT INTO files (path, branch, language, size_bytes) VALUES ('test.ts', '', 'typescript', 100)",
    ).run();
    const row = db.prepare('SELECT * FROM files WHERE path = ?').get('test.ts') as {
      path: string;
      language: string;
    };
    expect(row.path).toBe('test.ts');
    expect(row.language).toBe('typescript');
  });

  it('persists unit_key and unit_root on indexer_runs', () => {
    db = openDb(':memory:');
    const runId = beginIndexRun(db, {
      mode: 'build',
      rootDir: '/repo',
      branch: 'main',
      layer: 'baseline',
      generation: 1,
    });
    recordIndexerRun(db, {
      runId,
      provider: 'scip',
      indexer: 'scip-typescript',
      languages: ['typescript'],
      status: 'succeeded',
      attempted: true,
      unitKey: 'packages/web',
      unitRoot: 'packages/web',
    });
    const row = db.prepare(
      'SELECT unit_key, unit_root FROM indexer_runs WHERE run_id = ?',
    ).get(runId) as { unit_key: string | null; unit_root: string | null };
    expect(row).toEqual({ unit_key: 'packages/web', unit_root: 'packages/web' });
  });

  it('reclaims superseded and failed project_units rows and fences stale writers (NB3)', () => {
    db = openDb(':memory:');
    const writer1 = claimWriterGeneration(db);
    db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, generation) VALUES
         ('web', 'main', 'packages/web', 'js-ts', 1),
         ('web', 'main', 'packages/web', 'js-ts', 2)`,
    ).run();
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 2)").run();

    cleanupSupersededBaselineRows(db, 'main', 2, writer1);
    expect(db.prepare("SELECT generation FROM project_units WHERE branch = 'main'").all())
      .toEqual([{ generation: 2 }]);

    const failedGen = reserveBaselineGeneration(db, 'main', writer1);
    db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, generation)
       VALUES ('api', 'main', 'services/api', 'go', ?)`,
    ).run(failedGen);

    const writer2 = claimWriterGeneration(db);
    expect(() => cleanupFailedBaselineGeneration(db, 'main', failedGen, writer1))
      .toThrow(WriterLeaseFenceError);
    expect(getBranchRevision(db, 'main').pendingGeneration).toBe(failedGen);
    expect(db.prepare('SELECT unit_key FROM project_units WHERE generation = ?').all(failedGen))
      .toEqual([{ unit_key: 'api' }]);

    cleanupFailedBaselineGeneration(db, 'main', failedGen, writer2);
    expect(getBranchRevision(db, 'main').pendingGeneration).toBeNull();
    expect(db.prepare('SELECT unit_key FROM project_units WHERE generation = ?').all(failedGen))
      .toEqual([]);
  });

  it('filters symbol and semantic queries by unit key or root path', () => {
    db = openDb(':memory:');
    expect(normalizeUnitFilter('  ./packages/web/  ')).toBe('packages/web');
    expect(normalizeUnitFilter('services\\api\\')).toBe('services/api');
    expect(normalizeUnitFilter('./')).toBe('.');
    expect(unitFileExistsClause('f')).toContain('effective_project_units');

    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    const uWeb = Number(db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, generation)
       VALUES ('web-unit', 'main', 'packages/web', 'js-ts', 1)`,
    ).run().lastInsertRowid);
    const uApi = Number(db.prepare(
      `INSERT INTO project_units (unit_key, branch, root_path, ecosystem, generation)
       VALUES ('api-unit', 'main', 'services/api', 'go', 1)`,
    ).run().lastInsertRowid);

    const fWeb = Number(db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation, unit_id)
       VALUES ('packages/web/app.ts', 'main', 'typescript', '', 'baseline', 1, ?)`,
    ).run(uWeb).lastInsertRowid);
    const fApi = Number(db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation, unit_id)
       VALUES ('services/api/main.go', 'main', 'go', '', 'baseline', 1, ?)`,
    ).run(uApi).lastInsertRowid);

    const sWeb = Number(db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
       VALUES (?, 'handle', 'function', 0, 5, 'baseline', 1)`,
    ).run(fWeb).lastInsertRowid);
    const sApi = Number(db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
       VALUES (?, 'handle', 'function', 0, 5, 'baseline', 1)`,
    ).run(fApi).lastInsertRowid);

    expect(getSymbolsByName(db, 'handle', { unit: 'web-unit' }).map((s) => s.id)).toEqual([sWeb]);
    expect(getSymbolsByName(db, 'handle', { unit: './services/api/' }).map((s) => s.id)).toEqual([sApi]);
    expect(listSymbols(db, { unit: 'packages/web' }).map((s) => s.id)).toEqual([sWeb]);

    createVec0Tables(db, 4);
    db.prepare('INSERT INTO symbol_embeddings (rowid, embedding) VALUES (?, ?)').run(BigInt(sWeb), '[1, 0, 0, 0]');
    db.prepare('INSERT INTO symbol_embeddings (rowid, embedding) VALUES (?, ?)').run(BigInt(sApi), '[0.9, 0.1, 0, 0]');

    const sem = semanticSearchSymbols(db, {
      queryVector: [1, 0, 0, 0],
      unit: 'api-unit',
      limit: 1,
    });
    expect(sem.map((r) => r.id)).toEqual([sApi]);
  });
});
