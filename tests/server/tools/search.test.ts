import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Database } from '../../../src/db/schema.js';
import { openPromotedTestDb as openDb } from '../../helpers/promotedDb.js';
import { installFakeVec0, removeFakeVec0 } from '../../helpers/fakeVec0.js';
import {
  handler,
  toolDef,
  clearQueryEmbeddingCache,
  type SearchArgs,
  type SearchObservation,
} from '../../../src/server/tools/search.js';
import type { EmbeddingProvider } from '../../../src/embeddings/embedder.js';

function seedDb(db: Database.Database): void {
  const insFile = db.prepare(
    'INSERT INTO files (id, path, branch, language, source) VALUES (?, ?, ?, ?, ?)',
  );
  const insSym = db.prepare(
    `INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, signature, is_exported)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  );
  const insFts = db.prepare(
    'INSERT INTO symbols_fts (rowid, name, signature, kind) VALUES (?, ?, ?, ?)',
  );

  for (const [id, p, lang, src] of [
    [1, 'src/utils.ts', 'typescript', 'function helpers() {}'],
    [2, 'lib/math.ts', 'typescript', 'function add() {}'],
    [3, 'src/app.py', 'python', 'def run(): pass'],
  ] as const) {
    insFile.run(id, p, 'main', lang, src);
  }
  for (const [id, fid, name, kind, sl, el, sig] of [
    [1, 1, 'helpers', 'function', 1, 1, '(): void'],
    [2, 1, 'parseConfig', 'function', 2, 5, '(cfg: string): Config'],
    [3, 2, 'add', 'function', 1, 3, '(a: number, b: number): number'],
    [4, 1, 'ConfigClass', 'class', 6, 20, 'class ConfigClass'],
    [5, 3, 'run', 'function', 1, 1, 'def run()'],
  ] as const) {
    insSym.run(id, fid, name, kind, sl, el, sig);
    insFts.run(id, name, sig, kind);
  }
}

function makeMockEmbedder(
  embedFn: (texts: string[]) => Promise<number[][]> = async () => [[0.1, 0.2, 0.3]],
  dimensions = 3,
): EmbeddingProvider {
  return { embed: embedFn, dimensions, modelName: 'test-mock' } as unknown as EmbeddingProvider;
}

function hasVecSupport(db: Database.Database): boolean {
  try {
    db.prepare('CREATE VIRTUAL TABLE IF NOT EXISTS _vec_probe USING vec0(v float[3])').run();
    db.prepare('DROP TABLE IF EXISTS _vec_probe').run();
    return true;
  } catch {
    return false;
  }
}

function setupRealEmbeddingsTable(db: Database.Database): void {
  db.prepare('CREATE VIRTUAL TABLE symbol_embeddings USING vec0(embedding float[3])').run();
  const ins = db.prepare('INSERT INTO symbol_embeddings (rowid, embedding) VALUES (?, ?)');
  for (let i = 1; i <= 5; i++) {
    ins.run(i, JSON.stringify([0.1 * i, 0.2 * i, 0.3 * i]));
  }
}

const FAKE_VEC_ROWS = [
  {
    result_type: 'symbol', symbol_id: 1, name: 'helpers', kind: 'function',
    file_path: 'src/utils.ts', start_line: 1, end_line: 1, score: 0.05,
    branch: 'main', language: 'typescript', signature: '(): void', is_exported: 1,
  },
  {
    result_type: 'symbol', symbol_id: 2, name: 'parseConfig', kind: 'function',
    file_path: 'src/utils.ts', start_line: 2, end_line: 5, score: 0.15,
    branch: 'main', language: 'typescript', signature: '(cfg: string): Config', is_exported: 1,
  },
  {
    result_type: 'symbol', symbol_id: 4, name: 'ConfigClass', kind: 'class',
    file_path: 'lib/math.ts', start_line: 6, end_line: 20, score: 0.25,
    branch: 'main', language: 'typescript', signature: 'class ConfigClass', is_exported: 1,
  },
];

describe('lore_search', () => {
  let db: Database.Database;

  beforeEach(() => {
    clearQueryEmbeddingCache();
    db = openDb(':memory:');
    seedDb(db);
  });

  afterEach(() => {
    clearQueryEmbeddingCache();
    db.close();
  });

  it('defines tool metadata and requires query', () => {
    expect(toolDef.name).toBe('lore_search');
    expect(toolDef.description).toBeTruthy();
    expect(toolDef.inputSchema.query.safeParse(undefined).success).toBe(false);
  });

  it('returns ranked structural results with metadata, branch, score, and 1-based coordinates', async () => {
    db.prepare(
      `UPDATE symbols
          SET start_line = 0, start_character = 3, end_line = 2, end_character = 9,
              selection_line = 1, selection_character = 5
        WHERE id = 1`,
    ).run();

    const result = await handler(db, { query: 'helpers' });
    expect(result.mode_used).toBe('structural');
    expect(result.results[0]).toMatchObject({
      result_type: 'symbol',
      symbol_id: 1,
      name: 'helpers',
      file_path: 'src/utils.ts',
      branch: 'main',
      start_line: 1,
      start_character: 4,
      end_line: 3,
      end_character: 10,
      selection_line: 2,
      selection_character: 6,
    });
    expect(typeof result.results[0]!.score).toBe('number');

    const ranked = await handler(db, { query: 'function' });
    expect(ranked.results.length).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < ranked.results.length; i++) {
      expect(ranked.results[i - 1]!.score).toBeLessThanOrEqual(ranked.results[i]!.score);
    }

    const limited = await handler(db, { query: 'helpers', limit: 1 });
    expect(limited.results.length).toBeLessThanOrEqual(1);
  });

  it.each<[string, SearchArgs, number, (r: { name: string; kind: string; file_path: string }) => void]>([
    ['no match', { query: 'zzzzNonExistent' }, 0, () => {}],
    ['signature match', { query: 'parseConfig' }, 1, (r) => expect(r.name).toBe('parseConfig')],
    ['kind match (function)', { query: 'helpers', kind: 'function' }, 1, (r) => expect(r.kind).toBe('function')],
    ['kind match (class)', { query: 'ConfigClass', kind: 'class' }, 1, (r) => expect(r.kind).toBe('class')],
    ['kind mismatch', { query: 'ConfigClass', kind: 'function' }, 0, () => {}],
    ['path_prefix match', { query: 'helpers', path_prefix: 'src/' }, 1, (r) => expect(r.file_path).toMatch(/^src\//)],
    ['path_prefix mismatch', { query: 'helpers', path_prefix: 'nonexistent/' }, 0, () => {}],
    ['language match (ts)', { query: 'helpers', language: 'typescript' }, 1, () => {}],
    ['language match (py)', { query: 'run', language: 'python' }, 1, () => {}],
    ['language mismatch', { query: 'helpers', language: 'python' }, 0, () => {}],
    ['branch match', { query: 'helpers', branch: 'main' }, 1, () => {}],
    ['branch mismatch', { query: 'helpers', branch: 'nonexistent' }, 0, () => {}],
    ['combined match', { query: 'helpers', language: 'typescript', kind: 'function', path_prefix: 'src/' }, 1, (r) => {
      expect(r.kind).toBe('function');
      expect(r.file_path).toMatch(/^src\//);
    }],
    ['combined mismatch', { query: 'helpers', path_prefix: 'lib/', kind: 'function' }, 0, () => {}],
  ])('structural filter: %s', async (_label, args, minLen, check) => {
    const res = await handler(db, args);
    if (minLen === 0) {
      expect(res.results).toHaveLength(0);
    } else {
      expect(res.results.length).toBeGreaterThanOrEqual(minLen);
      for (const r of res.results) check(r);
    }
  });

  it('handles special FTS syntax, empty DB, and overlay shadowing', async () => {
    expect((await handler(db, { query: 'operator+' })).results).toBeDefined();
    expect((await handler(db, { query: '"helpers"' })).results).toBeDefined();

    const emptyDb = openDb(':memory:');
    try {
      expect((await handler(emptyDb, { query: 'anything' })).results).toHaveLength(0);
    } finally {
      emptyDb.close();
    }

    db.prepare(`INSERT INTO files (id, path, branch, language, source, layer, generation) VALUES (20, 'src/shadowed.ts', 'main', 'typescript', 'baseline', 'baseline', 0)`).run();
    db.prepare(`INSERT INTO files (id, path, branch, language, source, layer, generation) VALUES (21, 'src/shadowed.ts', 'main', 'typescript', 'overlay', 'overlay', 0)`).run();
    db.prepare(`INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, layer, generation) VALUES (20, 20, 'baselineOnlyName', 'function', 0, 0, 'baseline', 0)`).run();
    db.prepare(`INSERT INTO symbols (id, file_id, name, kind, start_line, end_line, layer, generation) VALUES (21, 21, 'overlayOnlyName', 'function', 0, 0, 'overlay', 0)`).run();
    db.prepare(`INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('src/shadowed.ts', 'main', 0)`).run();
    db.prepare(`INSERT INTO symbols_fts (rowid, name, signature, kind) VALUES (20, 'baselineOnlyName', '', 'function')`).run();
    db.prepare(`INSERT INTO symbols_fts (rowid, name, signature, kind) VALUES (21, 'overlayOnlyName', '', 'function')`).run();

    await expect(handler(db, { query: 'baselineOnlyName' })).resolves.toMatchObject({ results: [] });
    const visible = await handler(db, { query: 'overlayOnlyName' });
    expect(visible.results.map((r) => r.name)).toEqual(['overlayOnlyName']);
  });

  it('emits complete observations and isolates observer errors', async () => {
    const observations: SearchObservation[] = [];
    const obs = (o: SearchObservation) => { observations.push(o); };

    await handler(db, { query: 'helpers', mode: 'structural', branch: 'main' }, undefined, obs);
    await handler(db, { query: 'zzzzNothingHere' }, undefined, obs);
    await handler(db, { query: 'helpers', mode: 'semantic' }, undefined, obs);
    await handler(db, { query: 'helpers', mode: 'fused' }, undefined, obs);

    expect(observations[0]).toMatchObject({
      query: 'helpers', requestedMode: 'structural', modeUsed: 'structural', branch: 'main',
    });
    expect(observations[0]!.timestamp).toMatch(/^\d{4}-/);
    expect(typeof observations[0]!.topScore).toBe('number');
    expect(observations[0]!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(observations[1]).toMatchObject({ topScore: null, resultCount: 0 });
    expect(observations[2]!.modeUsed).toContain('no query-time embedder');
    expect(observations[3]!.modeUsed).toContain('no query-time embedder');

    const res = await handler(db, { query: 'helpers' }, undefined, () => { throw new Error('observer boom'); });
    expect(res.results.length).toBeGreaterThanOrEqual(1);
  });

  describe('degradation & embedder error handling', () => {
    it.each<[string, SearchArgs, EmbeddingProvider | undefined]>([
      ['semantic without embedder', { query: 'helpers', mode: 'semantic' }, undefined],
      ['fused without embedder', { query: 'helpers', mode: 'fused' }, undefined],
      ['semantic without embeddings table', { query: 'helpers', mode: 'semantic' }, makeMockEmbedder()],
      ['fused without embeddings table', { query: 'helpers', mode: 'fused' }, makeMockEmbedder()],
      ['semantic with empty vector', { query: 'helpers', mode: 'semantic' }, makeMockEmbedder(async () => [[]], 0)],
      ['semantic with undefined vector', { query: 'helpers', mode: 'semantic' }, makeMockEmbedder(async () => [undefined as unknown as number[]])],
      ['semantic when embedder throws', { query: 'helpers', mode: 'semantic' }, makeMockEmbedder(async () => { throw new Error('embed failed'); })],
      ['fused when embedder throws', { query: 'helpers', mode: 'fused' }, makeMockEmbedder(async () => { throw new Error('embed failed'); })],
    ])('falls back to structural for %s', async (_label, args, embedder) => {
      const res = await handler(db, args, embedder);
      expect(res.mode_used).toContain('structural');
      expect(res.results.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('embedding cache', () => {
    it('reuses cached vectors for identical queries and invalidates on clear', async () => {
      const embedFn = vi.fn(async (_texts: string[]) => [[0.1, 0.2, 0.3]]);
      const embedder = makeMockEmbedder(embedFn);

      await handler(db, { query: 'cacheTest', mode: 'semantic' }, embedder);
      await handler(db, { query: 'cacheTest', mode: 'semantic' }, embedder);
      expect(embedFn).toHaveBeenCalledTimes(1);

      await handler(db, { query: 'queryB', mode: 'semantic' }, embedder);
      expect(embedFn).toHaveBeenCalledTimes(2);

      clearQueryEmbeddingCache();
      await handler(db, { query: 'cacheTest', mode: 'semantic' }, embedder);
      expect(embedFn).toHaveBeenCalledTimes(3);
    });
  });

  describe('LIKE fallback (when symbols_fts is dropped)', () => {
    beforeEach(() => {
      db.prepare('DROP TABLE symbols_fts').run();
    });

    it.each<[string, SearchArgs, number]>([
      ['basic match + score 0', { query: 'helpers' }, 1],
      ['path_prefix filter', { query: 'helpers', path_prefix: 'src/' }, 1],
      ['kind filter', { query: 'helpers', kind: 'function' }, 1],
      ['language filter', { query: 'helpers', language: 'typescript' }, 1],
      ['branch filter', { query: 'helpers', branch: 'main' }, 1],
      ['escaped % wildcard in query', { query: 'test%value' }, 0],
      ['escaped _ wildcard in path_prefix', { query: 'helpers', path_prefix: 'src/%_test/' }, 0],
    ])('%s', async (_label, args, expectedMin) => {
      const res = await handler(db, args);
      if (expectedMin === 0) {
        expect(res.results).toHaveLength(0);
      } else {
        expect(res.results.length).toBeGreaterThanOrEqual(expectedMin);
        expect(res.results[0]!.score).toBe(0);
      }
    });
  });

  describe('semantic and fused paths via fakeVec0', () => {
    beforeEach(() => {
      installFakeVec0(db, FAKE_VEC_ROWS);
    });

    afterEach(() => {
      removeFakeVec0(db);
    });

    it('supports semantic, fused (RRF), branch/kind/path filters, observer, and fallback on empty post-filter', async () => {
      const embedFn = vi.fn(async () => [[0.1, 0.2, 0.3]]);
      const embedder = makeMockEmbedder(embedFn);
      let observed: SearchObservation | null = null;

      const sem = await handler(db, { query: 'helpers', mode: 'semantic', branch: 'main' }, embedder, (o) => { observed = o; });
      expect(sem.mode_used).toBe('semantic');
      expect(sem.results.length).toBeGreaterThanOrEqual(1);
      expect(observed).toMatchObject({ requestedMode: 'semantic', modeUsed: 'semantic' });

      const fused = await handler(db, { query: 'helpers', mode: 'fused' }, embedder);
      expect(fused.mode_used).toBe('fused');
      expect(fused.results.length).toBeGreaterThanOrEqual(1);
      expect(embedFn).toHaveBeenCalledTimes(1); // reused cache

      const byKind = await handler(db, { query: 'helpers', mode: 'semantic', kind: 'function' }, embedder);
      expect(byKind.results.every((r) => r.kind === 'function')).toBe(true);

      const byPath = await handler(db, { query: 'helpers', mode: 'semantic', path_prefix: 'src/' }, embedder);
      expect(byPath.results.every((r) => r.file_path.startsWith('src/'))).toBe(true);

      const emptyPost = await handler(db, { query: 'helpers', mode: 'semantic', kind: 'interface' }, embedder);
      expect(emptyPost.results).toHaveLength(0);
    });

    it('over-fetches past closer out-of-scope vectors and keeps the requested limit', async () => {
      removeFakeVec0(db);
      const makeRow = (id: number, filePath: string, score: number) => ({
        result_type: 'symbol', symbol_id: id, name: `semanticTarget${id}`, kind: 'function',
        file_path: filePath, start_line: 0, start_character: null, end_line: 0, end_character: null,
        selection_line: null, selection_character: null, score, branch: 'main', language: 'typescript',
      });
      installFakeVec0(db, [
        ...Array.from({ length: 5 }, (_, i) => makeRow(100 + i, 'vendor/closer.ts', i / 1000)),
        ...Array.from({ length: 5 }, (_, i) => makeRow(200 + i, `target/match-${i}.ts`, 1 + i / 1000)),
      ]);

      const res = await handler(db, {
        query: 'semantic-only target', mode: 'semantic', limit: 3, path_prefix: 'target/',
      }, makeMockEmbedder(async () => [[1, 0, 0]]));
      expect(res.mode_used).toBe('semantic');
      expect(res.results).toHaveLength(3);
      expect(res.results.every((r) => r.file_path.startsWith('target/'))).toBe(true);
    });
  });

  describe('real sqlite-vec integration (when vec0 extension is available)', () => {
    it('executes real vec0 semantic, fused, and post-filter queries', async () => {
      if (!hasVecSupport(db)) return;
      setupRealEmbeddingsTable(db);
      const embedder = makeMockEmbedder();

      const sem = await handler(db, { query: 'helpers', mode: 'semantic', language: 'typescript', branch: 'main' }, embedder);
      expect(sem.mode_used).toBe('semantic');
      expect(sem.results.length).toBeGreaterThanOrEqual(1);

      const fused = await handler(db, { query: 'helpers', mode: 'fused', path_prefix: 'src/', kind: 'function' }, embedder);
      expect(fused.mode_used).toBe('fused');
      expect(fused.results.every((r) => r.file_path.startsWith('src/') && r.kind === 'function')).toBe(true);

      const filteredOut = await handler(db, { query: 'helpers', mode: 'fused', kind: 'interface' }, embedder);
      expect(filteredOut.mode_used).toContain('structural');
      expect((await handler(db, { query: 'helpers', mode: 'semantic', path_prefix: 'nonexistent/' }, embedder)).results).toHaveLength(0);
    });
  });
});
