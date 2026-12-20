import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { openDb } from '../../src/db/schema.js';
import type { Database as DbType } from '../../src/db/schema.js';
import { getFreshness, openReadOnly } from '../../src/db/read-only.js';
import { validateIndex } from '../../src/validation/index-health.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

describe('read-only', () => {
  let db: DbType.Database;

  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare(
      "INSERT INTO baseline_generations (branch, generation) VALUES ('', 0)",
    ).run();
  });

  afterEach(() => {
    db?.close();
  });

  describe('getFreshness', () => {
    it('returns baseline source with 0 dirty files when no dirty_files exist', () => {
      const info = getFreshness(db);
      expect(info.source).toBe('baseline');
      expect(info.dirty_file_count).toBe(0);
    });

    it('returns mixed source when dirty_files has entries', () => {
      db.prepare(
        "INSERT INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES ('a.ts', '', 1000, 1)",
      ).run();
      const info = getFreshness(db);
      expect(info.source).toBe('mixed');
      expect(info.dirty_file_count).toBe(1);
    });

    it('counts multiple dirty files', () => {
      db.prepare(
        "INSERT INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES ('a.ts', '', 1000, 1)",
      ).run();
      db.prepare(
        "INSERT INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES ('b.ts', '', 1000, 1)",
      ).run();
      db.prepare(
        "INSERT INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES ('c.ts', '', 1000, 1)",
      ).run();
      const info = getFreshness(db);
      expect(info.dirty_file_count).toBe(3);
      expect(info.source).toBe('mixed');
    });

    it('reports only overlay snapshots without symbols, not deletion selectors or baseline gaps', () => {
      db.prepare("INSERT INTO files (id, path, branch, language, layer, generation) VALUES (1, 'base.ts', '', 'typescript', 'baseline', 0), (2, 'overlay.ts', '', 'typescript', 'overlay', 0), (3, 'structured.ts', '', 'typescript', 'overlay', 0)").run();
      db.prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation) VALUES (3, 'present', 'function', 0, 1, 'overlay', 0)").run();
      db.prepare("INSERT INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES ('overlay.ts', '', 1, 0), ('structured.ts', '', 1, 0), ('deleted.ts', '', 1, 0)").run();
      expect(getFreshness(db)).toMatchObject({
        dirty_file_count: 3,
        overlay_symbol_less_files: 1,
        overlay_symbol_less_paths: ['overlay.ts'],
      });
      expect(validateIndex(db).freshness).toMatchObject({
        overlaySymbolLessFiles: 1,
        overlaySymbolLessPaths: ['overlay.ts'],
      });
    });

    it('scopes counts and gaps by branch without changing the global legacy shape', () => {
      const now = Math.floor(Date.now() / 1000);
      db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1), ('feature', 2)").run();
      db.prepare(
        `INSERT INTO files (id, path, branch, language, indexed_at, layer, generation) VALUES
         (1, 'main.ts', 'main', 'typescript', ?, 'baseline', 1),
         (2, 'feature.ts', 'feature', 'typescript', ?, 'baseline', 2),
         (3, 'feature-overlay.ts', 'feature', 'typescript', ?, 'overlay', 0)`,
      ).run(now - 60, now - 120, now);
      db.prepare(
        `INSERT INTO dirty_files (path, branch, dirty_since, overlay_gen) VALUES
         ('feature-overlay.ts', 'feature', 1, 0), ('feature-deleted.ts', 'feature', 1, 0)`,
      ).run();

      expect(getFreshness(db, 'main')).toEqual({
        source: 'baseline',
        baseline_age_s: expect.any(Number),
        dirty_file_count: 0,
        overlay_symbol_less_files: 0,
        overlay_symbol_less_paths: [],
      });
      expect(getFreshness(db, 'main').baseline_age_s).toBeGreaterThanOrEqual(59);
      expect(getFreshness(db, 'main').baseline_age_s).toBeLessThan(65);
      expect(getFreshness(db, 'feature')).toMatchObject({
        source: 'mixed', dirty_file_count: 2,
        overlay_symbol_less_files: 1, overlay_symbol_less_paths: ['feature-overlay.ts'],
      });
      expect(getFreshness(db)).toMatchObject({
        source: 'mixed', dirty_file_count: 2,
        overlay_symbol_less_files: 1, overlay_symbol_less_paths: ['feature-overlay.ts'],
      });
      expect(getFreshness(db, 'unknown')).toEqual({
        source: 'baseline', baseline_age_s: 0, dirty_file_count: 0,
        overlay_symbol_less_files: 0, overlay_symbol_less_paths: [],
      });
      expect(getFreshness(db)).toEqual(getFreshness(db, undefined));
    });

    it('computes baseline_age_s from baseline file indexed_at', () => {
      const now = Math.floor(Date.now() / 1000);
      db.prepare(
        "INSERT INTO files (path, branch, language, size_bytes, indexed_at, layer) VALUES ('x.ts', '', 'typescript', 10, ?, 'baseline')",
      ).run(now - 60);
      const info = getFreshness(db);
      // Should be approximately 60 seconds (allow tolerance for execution time)
      expect(info.baseline_age_s).toBeGreaterThanOrEqual(59);
      expect(info.baseline_age_s).toBeLessThan(65);
    });

    it('returns 0 baseline_age_s when no baseline files exist', () => {
      const info = getFreshness(db);
      expect(info.baseline_age_s).toBe(0);
    });

    it('uses MAX(indexed_at) across multiple baseline files', () => {
      const now = Math.floor(Date.now() / 1000);
      db.prepare(
        "INSERT INTO files (path, branch, language, size_bytes, indexed_at, layer) VALUES ('old.ts', '', 'typescript', 10, ?, 'baseline')",
      ).run(now - 3600);
      db.prepare(
        "INSERT INTO files (path, branch, language, size_bytes, indexed_at, layer) VALUES ('new.ts', '', 'typescript', 10, ?, 'baseline')",
      ).run(now - 30);
      const info = getFreshness(db);
      // Should use the more recent file (30 seconds ago)
      expect(info.baseline_age_s).toBeGreaterThanOrEqual(29);
      expect(info.baseline_age_s).toBeLessThan(35);
    });

    it('ignores overlay files when computing baseline_age_s', () => {
      const now = Math.floor(Date.now() / 1000);
      db.prepare(
        "INSERT INTO files (path, branch, language, size_bytes, indexed_at, layer) VALUES ('base.ts', '', 'typescript', 10, ?, 'baseline')",
      ).run(now - 120);
      db.prepare(
        "INSERT INTO files (path, branch, language, size_bytes, indexed_at, layer) VALUES ('over.ts', '', 'typescript', 10, ?, 'overlay')",
      ).run(now - 5);
      const info = getFreshness(db);
      // Should be ~120 seconds, not ~5 seconds
      expect(info.baseline_age_s).toBeGreaterThanOrEqual(119);
    });

    it('returns baseline_age_s >= 0 (never negative)', () => {
      const now = Math.floor(Date.now() / 1000);
      // Insert a file with indexed_at slightly in the future
      db.prepare(
        "INSERT INTO files (path, branch, language, size_bytes, indexed_at, layer) VALUES ('future.ts', '', 'typescript', 10, ?, 'baseline')",
      ).run(now + 100);
      const info = getFreshness(db);
      expect(info.baseline_age_s).toBe(0);
    });
  });

  describe('openReadOnly', () => {
    it('opens a database file in read-only mode', () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'lore-test-'));
      const dbPath = join(tmpDir, 'test.db');
      // Create the database first
      const writeDb = openDb(dbPath);
      writeDb.prepare(
        "INSERT INTO files (path, branch, language, size_bytes) VALUES ('test.ts', '', 'typescript', 100)",
      ).run();
      writeDb.close();

      // Open read-only
      const roDb = openReadOnly(dbPath);
      const row = roDb.prepare('SELECT * FROM files WHERE path = ?').get('test.ts') as { path: string };
      expect(row.path).toBe('test.ts');

      // Verify it's read-only
      expect(() => {
        roDb.prepare("INSERT INTO files (path, branch, language) VALUES ('x.ts', '', 'typescript')").run();
      }).toThrow();

      roDb.close();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it('rejects a current schema when either version marker is missing', () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'lore-readonly-marker-'));
      const dbPath = join(tmpDir, 'test.db');
      openDb(dbPath).close();
      const writeDb = new Database(dbPath);
      writeDb.prepare("DELETE FROM lore_meta WHERE key = 'schema_version'").run();
      writeDb.close();

      expect(() => openReadOnly(dbPath)).toThrow(/outdated or incomplete/u);
      expect(() => {
        const inspectionDb = openReadOnly(dbPath, { allowIncompatibleSchema: true });
        inspectionDb.close();
      }).not.toThrow();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    it.each([
      {
        label: 'dirty_files table',
        mutate: (raw: DbType.Database) => {
          raw.exec('DROP VIEW IF EXISTS effective_files');
          raw.exec('DROP TABLE dirty_files');
          raw.exec(`CREATE VIEW effective_files AS SELECT * FROM files`);
        },
        expectedMissing: 'table:dirty_files',
      },
      {
        label: 'branch_revisions table',
        mutate: (raw: DbType.Database) => {
          raw.exec('DROP TABLE branch_revisions');
        },
        expectedMissing: 'table:branch_revisions',
      },
      {
        label: 'index_runs.head_sha column',
        mutate: (raw: DbType.Database) => {
          raw.exec('ALTER TABLE index_runs DROP COLUMN head_sha');
        },
        expectedMissing: 'column:index_runs.head_sha',
      },
      {
        label: 'effective_annotations view',
        mutate: (raw: DbType.Database) => {
          raw.exec('DROP VIEW effective_annotations');
        },
        expectedMissing: 'table:effective_annotations',
      },
      {
        label: 'symbols.resolved_type_signature column',
        mutate: (raw: DbType.Database) => {
          raw.pragma('foreign_keys = OFF');
          raw.exec('ALTER TABLE symbols DROP COLUMN resolved_type_signature');
        },
        expectedMissing: 'column:symbols.resolved_type_signature',
      },
      {
        label: 'symbols.resolved_return_type column',
        mutate: (raw: DbType.Database) => {
          raw.pragma('foreign_keys = OFF');
          raw.exec('ALTER TABLE symbols DROP COLUMN resolved_return_type');
        },
        expectedMissing: 'column:symbols.resolved_return_type',
      },
      {
        label: 'symbols.definition_uri column',
        mutate: (raw: DbType.Database) => {
          raw.pragma('foreign_keys = OFF');
          raw.exec('ALTER TABLE symbols DROP COLUMN definition_uri');
        },
        expectedMissing: 'column:symbols.definition_uri',
      },
      {
        label: 'symbols.definition_path column',
        mutate: (raw: DbType.Database) => {
          raw.pragma('foreign_keys = OFF');
          raw.exec('DROP INDEX IF EXISTS idx_symbols_definition_path');
          raw.exec('ALTER TABLE symbols DROP COLUMN definition_path');
        },
        expectedMissing: 'column:symbols.definition_path',
      },
    ])('rejects databases missing $label in openReadOnly and validateIndex', ({ mutate, expectedMissing }) => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'lore-schema-cap-'));
      try {
        const dbPath = join(tmpDir, 'incomplete.db');
        openDb(dbPath).close();
        const raw = new Database(dbPath);
        try {
          mutate(raw);
        } finally {
          raw.close();
        }

        expect(() => openReadOnly(dbPath)).toThrow(/outdated or incomplete/u);
        const report = validateIndex(dbPath);
        expect(report.ok).toBe(false);
        expect(report.databaseSchema.status).toBe('outdated');
        expect(report.databaseSchema.missing).toContain(expectedMissing);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
