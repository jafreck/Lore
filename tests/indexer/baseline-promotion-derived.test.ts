import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Database } from '../../src/db/schema.js';
import { claimWriterGeneration, getBranchRevision, reserveBaselineGeneration } from '../../src/db/meta.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import {
  applyBaselinePromotion,
  cleanupFailedBaselineGeneration,
  cleanupSupersededBaselineRows,
} from '../../src/indexer/baseline-promotion.js';
import {
  createDerivedIndexService,
  SqlDerivedIndexService,
  sqliteSymbolKey,
} from '../../src/indexer/derived-indexes.js';

let db: Database.Database;

const provider: EmbeddingProvider = {
  modelName: 'cleanup-test',
  dims: 4,
  async init() {},
  async dispose() {},
  async embed(texts) { return texts.map(() => [1, 0, 0, 0]); },
};

function file(path: string, branch = 'main', generation = 1): number {
  return Number(db.prepare(
    "INSERT INTO files (path, branch, language, layer, generation) VALUES (?, ?, 'typescript', 'baseline', ?)",
  ).run(path, branch, generation).lastInsertRowid);
}

function symbol(fileId: number, name: string, generation = 1): number {
  return Number(db.prepare(
    `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, layer, generation)
     VALUES (?, ?, 'function', 0, 0, '(): void', 'baseline', ?)`,
  ).run(fileId, name, generation).lastInsertRowid);
}

async function rebuild(branch = 'main', generation = 1): Promise<void> {
  await createDerivedIndexService(db, { embedder: provider }).rebuild({
    branch, generation, sources: { get: () => undefined }, control: { checkpoint() {} },
  });
}

function ids(table: 'symbols_fts' | 'symbol_embeddings' | 'symbol_embeddings_hashes' | 'symbol_metrics'): number[] {
  const column = table === 'symbol_metrics' ? 'symbol_id' : 'rowid';
  return (db.prepare(`SELECT ${column} AS id FROM ${table} ORDER BY ${column}`).all() as Array<{ id: number }>)
    .map((row) => row.id);
}

function promote(generation: number, writerGeneration?: number): void {
  db.transaction(() => applyBaselinePromotion(db, 'main', {
    newGeneration: generation,
    rebuildStartedAt: Math.floor(Date.now() / 1000),
  }, writerGeneration)).immediate();
}

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1), ('feature', 1)").run();
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('baseline promotion derived cleanup', () => {
  it('delegates superseded cleanup in fenced 200-file transactions without touching candidate or other-branch indexes', async () => {
    const oldIds: number[] = [];
    for (let index = 0; index < 201; index++) {
      const fileId = file(`/repo/old-${index}.ts`);
      oldIds.push(symbol(fileId, `old${index}`));
    }
    const feature = symbol(file('/repo/feature.ts', 'feature'), 'feature');
    const candidate = symbol(file('/repo/candidate.ts', 'main', 2), 'candidate', 2);
    await rebuild();
    await rebuild('feature');
    await rebuild('main', 2);
    const fence = claimWriterGeneration(db);
    promote(2, fence);

    const originalCleanup = SqlDerivedIndexService.prototype.cleanup;
    const cleanup = vi.spyOn(SqlDerivedIndexService.prototype, 'cleanup').mockImplementation(function (this: SqlDerivedIndexService, input) {
      expect(db.inTransaction).toBe(true);
      originalCleanup.call(this, input);
    });
    const transactions = vi.spyOn(db, 'transaction');

    cleanupSupersededBaselineRows(db, 'main', 2, fence);

    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(cleanup.mock.calls.map(([input]) => input)).toEqual([
      { branch: 'main', generation: 2, staleSymbols: oldIds.slice(0, 200).map(sqliteSymbolKey) },
      { branch: 'main', generation: 2, staleSymbols: oldIds.slice(200).map(sqliteSymbolKey) },
    ]);
    expect(transactions).toHaveBeenCalledTimes(3);
    expect(ids('symbols_fts')).toEqual([feature, candidate]);
    expect(ids('symbol_embeddings')).toEqual([feature, candidate]);
    expect(ids('symbol_embeddings_hashes')).toEqual([feature, candidate]);
    expect(ids('symbol_metrics')).toEqual([feature, candidate]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM files WHERE branch = 'main' AND generation = 1").get())
      .toEqual({ count: 0 });

    cleanupSupersededBaselineRows(db, 'main', 2, fence);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('delegates failed candidate cleanup without deleting active or future generation indexes', async () => {
    const active = symbol(file('/repo/active.ts'), 'active');
    const feature = symbol(file('/repo/feature.ts', 'feature'), 'feature');
    const fence = claimWriterGeneration(db);
    const failed = reserveBaselineGeneration(db, 'main', fence);
    const candidate = symbol(file('/repo/failed.ts', 'main', failed), 'failed', failed);
    const future = symbol(file('/repo/future.ts', 'main', failed + 1), 'future', failed + 1);
    await rebuild();
    await rebuild('feature');
    await rebuild('main', failed);
    await rebuild('main', failed + 1);
    const cleanup = vi.spyOn(SqlDerivedIndexService.prototype, 'cleanup');
    const transactions = vi.spyOn(db, 'transaction');

    cleanupFailedBaselineGeneration(db, 'main', failed, fence);

    expect(cleanup).toHaveBeenCalledExactlyOnceWith({
      branch: 'main', generation: failed, staleSymbols: [sqliteSymbolKey(candidate)],
    });
    expect(transactions).toHaveBeenCalledTimes(2);
    expect(ids('symbols_fts')).toEqual([active, feature, future]);
    expect(ids('symbol_embeddings')).toEqual([active, feature, future]);
    expect(ids('symbol_embeddings_hashes')).toEqual([active, feature, future]);
    expect(getBranchRevision(db, 'main').pendingGeneration).toBeNull();

    cleanupFailedBaselineGeneration(db, 'main', failed, fence);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('does not broaden a symbol-less file batch into generation-wide cleanup', async () => {
    for (let index = 0; index < 200; index++) file(`/repo/empty-${index}.ts`);
    const stale = symbol(file('/repo/stale.ts'), 'stale');
    const candidate = symbol(file('/repo/candidate.ts', 'main', 2), 'candidate', 2);
    await rebuild();
    await rebuild('main', 2);
    promote(2);
    const cleanup = vi.spyOn(SqlDerivedIndexService.prototype, 'cleanup');

    cleanupSupersededBaselineRows(db, 'main', 2);

    expect(cleanup).toHaveBeenCalledExactlyOnceWith({
      branch: 'main', generation: 2, staleSymbols: [sqliteSymbolKey(stale)],
    });
    expect(ids('symbols_fts')).toEqual([candidate]);
    expect(ids('symbol_embeddings')).toEqual([candidate]);
  });

  it('tolerates a missing sqlite-vec module while still removing FTS, hashes, and files', async () => {
    const stale = symbol(file('/repo/stale.ts'), 'stale');
    const candidate = symbol(file('/repo/candidate.ts', 'main', 2), 'candidate', 2);
    await rebuild();
    await rebuild('main', 2);
    promote(2);
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.startsWith('DELETE FROM symbol_embeddings WHERE')) throw new Error('no such module: vec0');
      return prepare(sql);
    });

    expect(() => cleanupSupersededBaselineRows(db, 'main', 2)).not.toThrow();

    expect(ids('symbols_fts')).toEqual([candidate]);
    expect(ids('symbol_embeddings')).toEqual([stale, candidate]);
    expect(ids('symbol_embeddings_hashes')).toEqual([candidate]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM files WHERE branch = 'main' AND generation = 1").get())
      .toEqual({ count: 0 });
  });

  it('keeps derived cleanup SQL solely in the derived index implementation', () => {
    const promotion = readFileSync(new URL('../../src/indexer/baseline-promotion.ts', import.meta.url), 'utf8');
    expect(promotion).toContain('createDerivedIndexService');
    expect(promotion).not.toMatch(/deleteDerivedSymbolRows|DELETE FROM (?:symbols_fts|symbol_embeddings|symbol_embeddings_hashes)/iu);
  });
});
