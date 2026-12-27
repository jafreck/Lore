import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LORE_SCHEMA_FORMAT,
  LORE_SCHEMA_VERSION,
  assertSchemaCompatible,
  createFreshDb,
  finalizeAtomicDb,
  getMeta,
  makeStagingDbPath,
  openReadOnlyDb,
  rebuildAndEnableFts,
  removeDbFiles,
  setMeta,
} from '../../src/db/schema.js';
import {
  buildFtsMatchQuery,
  buildSplitFtsMatchQuery,
  extractSearchTerms,
  splitIdentifierTokens,
} from '../../src/db/tokenize.js';
import { LoreSchemaError } from '../../src/types.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-db-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('db/schema', () => {
  it('creates a fresh schema, supports atomic finalize, and opens read-only', () => {
    const dir = makeTmpDir();
    const targetPath = join(dir, 'nested', 'lore.db');
    const stagingPath = makeStagingDbPath(targetPath);

    const db = createFreshDb(stagingPath);
    setMeta(db, 'root_dir', '/repo');
    expect(getMeta(db, 'root_dir')).toBe('/repo');
    expect(getMeta(db, 'missing_key')).toBeNull();
    expect(getMeta(db, 'schema_version')).toBe(String(LORE_SCHEMA_VERSION));
    expect(getMeta(db, 'schema_format')).toBe(LORE_SCHEMA_FORMAT);

    finalizeAtomicDb(db, stagingPath, targetPath);
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.existsSync(stagingPath)).toBe(false);

    const ro = openReadOnlyDb(targetPath);
    try {
      expect(getMeta(ro, 'root_dir')).toBe('/repo');
      expect(() => setMeta(ro, 'root_dir', '/other')).toThrow();
    } finally {
      ro.close();
    }
  });

  it('rejects missing database files and incompatible schemas', () => {
    const dir = makeTmpDir();
    expect(() => openReadOnlyDb(join(dir, 'does-not-exist.db'))).toThrow(LoreSchemaError);

    // Missing tables
    const emptyDbPath = join(dir, 'empty.db');
    const emptyDb = new Database(emptyDbPath);
    emptyDb.exec('CREATE TABLE unrelated (id INTEGER)');
    emptyDb.close();
    expect(() => openReadOnlyDb(emptyDbPath)).toThrow(LoreSchemaError);

    // Wrong schema format / version
    const wrongVerPath = join(dir, 'wrong-ver.db');
    const db = createFreshDb(wrongVerPath);
    setMeta(db, 'schema_format', 'legacy-v0');
    db.close();
    expect(() => openReadOnlyDb(wrongVerPath)).toThrow(LoreSchemaError);

    // In-memory compatibility check
    const mem = createFreshDb(':memory:');
    expect(() => assertSchemaCompatible(mem)).not.toThrow();
    mem.pragma('user_version = 99');
    expect(() => assertSchemaCompatible(mem)).toThrow(LoreSchemaError);
    mem.close();

    removeDbFiles(wrongVerPath);
    expect(fs.existsSync(wrongVerPath)).toBe(false);
  });

  it('maintains symbols_fts automatically via triggers on insert, update, and cascaded file delete', () => {
    const db = createFreshDb(':memory:');
    try {
      db.prepare('INSERT INTO files (path, language, hash, mtime_ms, size_bytes, line_count, source, scip_indexed) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
        .run('src/a.ts', 'typescript', 'h1', 1000, 10, 1, 'export function alpha() {}');
      db.prepare('INSERT INTO files (path, language, hash, mtime_ms, size_bytes, line_count, source, scip_indexed) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
        .run('src/b.ts', 'typescript', 'h2', 1000, 10, 1, 'export function beta() {}');

      const insertSym = db.prepare(`
        INSERT INTO symbols (id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
          start_line, start_col, end_line, end_col, selection_line, selection_col, signature, documentation, is_exported)
        VALUES (?, ?, ?, ?, ?, ?, 'function', NULL, 1, 1, 1, 10, 1, 1, ?, ?, 1)
      `);
      insertSym.run('id-a', 'scip-a', 'src/a.ts', 'alphaToken', 'alphaToken', 'alpha token', 'function alphaToken()', 'doc text');
      insertSym.run('id-b', 'scip-b', 'src/b.ts', 'helper', 'helper', 'helper', 'function helper()', 'mentions alphaToken in docs');

      // Name column (weight 10.0) must rank strictly higher (more negative bm25) than documentation-only match (weight 1.0)
      const ranked = db.prepare(`
        SELECT s.id, bm25(symbols_fts, 10.0, 8.0, 5.0, 2.0, 1.0) AS rank
        FROM symbols_fts
        JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"alphaToken"*'
        ORDER BY rank ASC
      `).all() as Array<{ id: string; rank: number }>;
      expect(ranked.map((r) => r.id)).toEqual(['id-a', 'id-b']);

      // Updating a symbol updates FTS5
      db.prepare('UPDATE symbols SET name = ?, tokens = ? WHERE id = ?').run('gammaToken', 'gamma token', 'id-a');
      const afterUpdate = db.prepare(`
        SELECT s.id FROM symbols_fts JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"gamma"*'
      `).all() as Array<{ id: string }>;
      expect(afterUpdate.map((r) => r.id)).toEqual(['id-a']);

      // Deleting a file cascades to symbols AND automatically purges symbols_fts
      db.prepare('DELETE FROM files WHERE path = ?').run('src/a.ts');
      const afterCascade = db.prepare(`
        SELECT s.id FROM symbols_fts JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"gamma"*'
      `).all();
      expect(afterCascade).toEqual([]);

      // SQLite FTS5 internal integrity check verifies content='symbols' is 100% consistent
      expect(() => db.prepare("INSERT INTO symbols_fts(symbols_fts) VALUES('integrity-check')").run()).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('supports deferred FTS5 triggers with bulk rebuild and leaves active triggers installed', () => {
    const db = createFreshDb(':memory:', { deferFtsTriggers: true });
    try {
      const triggerNames = (): string[] => (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").all() as Array<{ name: string }>
      ).map((r) => r.name);

      expect(triggerNames()).toEqual([]);

      db.prepare('INSERT INTO files (path, language, hash, mtime_ms, size_bytes, line_count, source, scip_indexed) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
        .run('src/a.ts', 'typescript', 'h1', 1000, 10, 1, 'export function alpha() {}');
      db.prepare('INSERT INTO files (path, language, hash, mtime_ms, size_bytes, line_count, source, scip_indexed) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
        .run('src/b.ts', 'typescript', 'h2', 1000, 10, 1, 'export function beta() {}');

      const insertSym = db.prepare(`
        INSERT INTO symbols (id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
          start_line, start_col, end_line, end_col, selection_line, selection_col, signature, documentation, is_exported)
        VALUES (?, ?, ?, ?, ?, ?, 'function', NULL, 1, 1, 1, 10, 1, 1, ?, ?, 1)
      `);
      insertSym.run('id-a', 'scip-a', 'src/a.ts', 'alphaToken', 'alphaToken', 'alpha token', 'function alphaToken()', 'doc text');
      insertSym.run('id-b', 'scip-b', 'src/b.ts', 'helper', 'helper', 'helper', 'function helper()', 'mentions alphaToken in docs');

      // Before rebuildAndEnableFts(), FTS5 index is empty
      const beforeRebuild = db.prepare(`
        SELECT s.id FROM symbols_fts
        JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"alphaToken"*'
      `).all();
      expect(beforeRebuild).toEqual([]);

      // Bulk-rebuild and install triggers; calling twice must be safe/idempotent
      rebuildAndEnableFts(db);
      rebuildAndEnableFts(db);
      expect(triggerNames()).toEqual(['symbols_ad', 'symbols_ai', 'symbols_au']);

      const ranked = db.prepare(`
        SELECT s.id, bm25(symbols_fts, 10.0, 8.0, 5.0, 2.0, 1.0) AS rank
        FROM symbols_fts
        JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"alphaToken"*'
        ORDER BY rank ASC
      `).all() as Array<{ id: string; rank: number }>;
      expect(ranked.map((r) => r.id)).toEqual(['id-a', 'id-b']);

      // Subsequent insert, update, and cascaded delete stay synchronized via installed triggers
      insertSym.run('id-c', 'scip-c', 'src/b.ts', 'deltaToken', 'deltaToken', 'delta token', 'function deltaToken()', null);
      const afterInsert = db.prepare(`
        SELECT s.id FROM symbols_fts JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"deltaToken"*'
      `).all() as Array<{ id: string }>;
      expect(afterInsert.map((r) => r.id)).toEqual(['id-c']);

      db.prepare('UPDATE symbols SET name = ?, tokens = ? WHERE id = ?').run('omegaToken', 'omega token', 'id-a');
      const afterUpdate = db.prepare(`
        SELECT s.id FROM symbols_fts JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"omega"*'
      `).all() as Array<{ id: string }>;
      expect(afterUpdate.map((r) => r.id)).toEqual(['id-a']);

      db.prepare('DELETE FROM files WHERE path = ?').run('src/a.ts');
      const afterCascade = db.prepare(`
        SELECT s.id FROM symbols_fts JOIN symbols s ON s.rowid = symbols_fts.rowid
        WHERE symbols_fts MATCH '"omega"*'
      `).all();
      expect(afterCascade).toEqual([]);

      expect(() => db.prepare("INSERT INTO symbols_fts(symbols_fts) VALUES('integrity-check')").run()).not.toThrow();
    } finally {
      db.close();
    }
  });
});

describe('db/tokenize', () => {
  it('splits camelCase, PascalCase, acronyms, snake_case, and punctuation', () => {
    expect(splitIdentifierTokens('')).toBe('');
    expect(splitIdentifierTokens('...')).toBe('');
    expect(splitIdentifierTokens('parseHTMLDocument_v2')).toBe('parse html document v2');
    expect(splitIdentifierTokens('AuthService.verify_token')).toBe('auth service verify token');
  });

  it('extracts deduplicated search terms and builds safe FTS5 queries', () => {
    expect(extractSearchTerms('verifyToken')).toEqual(['verifytoken', 'verify', 'token']);
    expect(extractSearchTerms('auth_service verify')).toEqual(['auth_service', 'auth', 'service', 'verify']);
    expect(buildFtsMatchQuery('verify token', 'AND')).toBe('"verify"* AND "token"*');
    expect(buildFtsMatchQuery('verify token', 'OR')).toBe('"verify"* OR "token"*');
    expect(buildFtsMatchQuery('   !!!  ', 'AND')).toBeNull();
    expect(buildSplitFtsMatchQuery('verifyToken', 'AND')).toBe('"verify"* AND "token"*');
    expect(buildSplitFtsMatchQuery('!!!', 'OR')).toBeNull();
  });
});
