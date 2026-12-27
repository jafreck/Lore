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
