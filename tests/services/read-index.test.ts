import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openPromotedTestDb } from '../helpers/promotedDb.js';
import { openDb, type Database } from '../../src/db/schema.js';
import { tableHasColumns } from '../../src/db/schema-info.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import { clearQueryEmbeddingCache, QueryEmbeddingCache } from '../../src/embeddings/query-cache.js';
import { LoreLogger, LogLevel } from '../../src/logger.js';
import { createLore } from '../../src/index.js';
import { openReadIndex } from '../../src/services/read-index.js';
import { readIndexForTest } from '../helpers/read-index.js';
import {
  diffSymbols, getArchitecture, getBlame, getCohesion, getDependents, getHistory, getMetrics,
  getSnippet, getStructure, lookup, queryGraph, searchSymbols, traceCalls,
  type ReadIndexOptions,
} from '../../src/queries/index.js';

const directories: string[] = [];

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture(): Database.Database {
  const db = openPromotedTestDb(':memory:');
  db.prepare(`INSERT INTO project_units (id, unit_key, branch, root_path, ecosystem, generation)
    VALUES (1, 'js-ts:src', 'main', 'src', 'js-ts', 0),
           (2, 'python:src', 'feature', 'src', 'python', 0)`).run();
  db.prepare(`INSERT INTO files (id, path, branch, language, source, unit_id)
    VALUES (1, '/repo/src/main.ts', 'main', 'typescript', 'function entry() { target(); }\n\nfunction target() {}', 1),
           (2, '/repo/src/feature.py', 'feature', 'python', 'def entry(): pass', 2),
           (3, '/repo/lib/other.ts', 'main', 'typescript', 'function other() {}', NULL)`).run();
  db.prepare(`INSERT INTO symbols (id, file_id, name, kind, start_line, start_character, end_line, end_character,
      selection_line, selection_character, signature, is_exported)
    VALUES (1, 1, 'entry', 'function', 0, 0, 0, 30, 0, 9, '(): void', 1),
           (2, 1, 'target', 'function', 2, 0, 2, 18, 2, 9, '(): void', 1),
           (3, 2, 'entry', 'function', 0, 0, 0, 17, 0, 4, '(): None', 1),
           (4, 3, 'other', 'function', 0, 0, 0, 18, 0, 9, '(): void', 1)`).run();
  db.prepare(`INSERT INTO symbols_fts (rowid, name, signature, kind)
    VALUES (1, 'entry', '(): void', 'function'), (2, 'target', '(): void', 'function'),
           (3, 'entry', '(): None', 'function'), (4, 'other', '(): void', 'function')`).run();
  db.prepare(`INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_character,
      resolution_method, definition_path, definition_line, definition_character)
    VALUES (1, 1, 2, 'target', 0, 3, 'scip_definition', '/repo/src/main.ts', 1, 5)`).run();
  db.prepare(`INSERT INTO file_imports (file_id, raw_import, resolved_id, resolution_method)
    VALUES (3, '../src/main', 1, 'scip_import')`).run();
  db.prepare(`INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting)
    VALUES (1, 1, 0, 2, 1), (2, 1, 0, 1, 0)`).run();
  db.prepare(`INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, started_at, completed_at, status)
    VALUES ('run-main', 'build', '/repo', 'main', 'baseline', 0, 10, 11, 'succeeded'),
           ('run-feature', 'build', '/repo', 'feature', 'baseline', 0, 12, 13, 'succeeded')`).run();
  db.prepare(`INSERT INTO indexer_runs (run_id, provider, indexer, languages_json, status, attempted, files)
    VALUES ('run-main', 'scip', 'scip-typescript', '["typescript"]', 'succeeded', 1, 2)`).run();
  db.prepare(`INSERT INTO commits (sha, author, author_email, timestamp, message)
    VALUES ('abc123', 'A', 'a@example.com', 10, 'fixture')`).run();
  db.prepare(`INSERT INTO commit_files (commit_sha, file_path, change_type)
    VALUES ('abc123', 'src/main.ts', 'M')`).run();
  return db;
}

function embedder(): EmbeddingProvider & { embed: ReturnType<typeof vi.fn> } {
  return {
    modelName: 'read-service-test', dims: 3, init: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
    embed: vi.fn(async () => [[1, 0, 0]]),
  };
}

describe('read index service composition', () => {
  it('opens a caller-owned read-only handle without exposing or disposing borrowed resources', () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-services-'));
    directories.push(directory);
    const dbPath = join(directory, 'index.db');
    const writer = openDb(dbPath);
    writer.close();
    const provider = embedder();
    const logger = new LoreLogger({ level: LogLevel.SILENT });
    const loggerClose = vi.spyOn(logger, 'close');
    const read = openReadIndex(dbPath, { embedder: provider, logger });
    expect(read).not.toHaveProperty('db');
    expect(read).not.toHaveProperty('dbPath');
    for (const service of [read.catalog, read.graph, read.search, read.architecture, read.health, read.git]) {
      expect(Object.keys(service)).not.toContain('db');
      expect(Object.getOwnPropertyNames(service)).not.toContain('db');
      expect(service).not.toHaveProperty('db');
    }
    expect(read.health.schema().status).toBe('current');
    read.close();
    read.close();
    expect(provider.dispose).not.toHaveBeenCalled();
    expect(loggerClose).not.toHaveBeenCalled();
    const reopened = openReadIndex(dbPath);
    reopened.close();
    logger.close();
  });

  it('opens independent read handles and reports missing or incompatible databases', () => {
    const db = fixture();
    try {
      const read = readIndexForTest(db);
      read.close();
      expect(db.prepare('SELECT COUNT(*) AS count FROM effective_files').get()).toEqual({ count: 3 });
      expect(() => openReadIndex(join(process.cwd(), '.lore-read-nonexistent-12345.db'))).toThrow();
    } finally { db.close(); }
  });

  it('wraps catalog, graph, search, architecture and Git with free-function parity', async () => {
    const db = fixture();
    const read = readIndexForTest(db);
    try {
      expect(read.catalog.file('src/main.ts', { branch: 'main', language: 'typescript', unit: 'src' }))
        .toMatchObject({ id: 1, path: '/repo/src/main.ts' });
      expect(read.catalog.files({ branch: 'main', pathPrefix: 'src', unit: 'src', limit: 1 }))
        .toMatchObject([{ id: 1, path: '/repo/src/main.ts' }]);
      expect(read.catalog.symbol({ id: 1 })).toMatchObject({ id: 1, start_line: 1, start_character: 1 });
      expect(read.catalog.symbol({ name: 'entry', branch: 'feature', language: 'python' }).id).toBe(3);
      expect(read.catalog.symbols({ name: 'en', matchMode: 'prefix', branch: 'main' }).map((row) => row.id)).toEqual([1]);
      expect(read.catalog.symbols({ name: 'en', matchMode: 'prefix', limit: 0 })).toEqual([]);
      expect(read.catalog.symbols({ name: '', branch: 'main', limit: 0 })).toEqual([]);
      expect(read.catalog.snippet({ path: 'src/main.ts', symbol: 'target', branch: 'main' }))
        .toEqual(getSnippet(db, { path: 'src/main.ts', symbol: 'target', branch: 'main' }));
      expect(read.catalog.snippet({ symbol_id: 2 })).toMatchObject({ start_line: 3, end_line: 3, text: 'function target() {}' });
      expect(read.catalog.diff({ old_branch: 'main', new_branch: 'feature' }))
        .toEqual(diffSymbols(db, { old_branch: 'main', new_branch: 'feature' }));

      const graph = { kind: 'call', source_id: 1, branch: 'main' } as const;
      expect(await read.graph.edges(graph)).toEqual(await queryGraph(db, graph));
      expect((await read.graph.edges(graph)).edges[0]).toMatchObject({ line: 1, character: 4, definition_line: 2, definition_character: 6 });
      expect(read.graph.trace({ from: 1, branch: 'main' })).toEqual(traceCalls(db, { from: 1, branch: 'main' }));
      expect(read.graph.trace({ from: 1, branch: 'main' }).steps[1]).toMatchObject({ symbol_id: 2, call_line: 1 });
      const dependents = { kind: 'symbol', query: 'target', branch: 'main' } as const;
      expect(read.graph.dependents(dependents)).toEqual(getDependents(db, dependents));
      expect(read.graph.dependents(dependents).dependents.callers[0]).toMatchObject({ line: 1, character: 4 });

      expect(await read.search.symbols({ query: 'entry', branch: 'main' }))
        .toEqual(await searchSymbols(db, { query: 'entry', branch: 'main' }));
      expect(await read.search.lookup({ kind: 'file', query: '', branch: 'main', path_prefix: 'src' }))
        .toEqual(await lookup(db, { kind: 'file', query: '', branch: 'main', path_prefix: 'src' }));
      expect(read.architecture.analyze({ branch: 'main' })).toEqual(getArchitecture(db, { branch: 'main' }));
      expect(read.architecture.cohesion({ branch: 'main' })).toEqual(getCohesion(db, { branch: 'main' }));
      expect(read.architecture.structure({ branch: 'main' })).toEqual(getStructure(db, { branch: 'main' }));
      expect(read.architecture.metrics({ branch: 'main' })).toEqual(getMetrics(db, { branch: 'main' }));
      expect(await read.git.history({ mode: 'recent' })).toEqual(await getHistory(db, { mode: 'recent' }));
    } finally { read.close(); db.close(); }
  });

  it('explicitly rejects ID scope mismatch and disambiguates names without relaxing supplied scope', async () => {
    const db = fixture();
    const read = readIndexForTest(db);
    try {
      expect(() => read.catalog.symbol({ id: 1, branch: 'feature' })).toThrow(/No symbol found matching 1 in the requested scope/);
      expect(() => read.catalog.symbol({ id: 1, language: 'python' })).toThrow(/requested scope/);
      expect(() => read.catalog.symbol({ id: 1, unit: 'wrong' })).toThrow(/requested scope/);
      expect(() => read.catalog.symbol({ id: 999 })).toThrow(/No symbol found matching 999 in the requested scope/);
      expect(() => read.catalog.symbol({ name: 'entry' })).toThrow(/Ambiguous/);
      expect(() => read.catalog.symbol({ name: 'target', language: 'python' })).toThrow(/No symbol found/);
      expect(read.catalog.file('src/main.ts', { branch: 'feature' })).toBeUndefined();
      expect(read.catalog.file('src/main.ts', { branch: 'main', pathPrefix: 'lib' })).toBeUndefined();
      expect((await read.graph.edges({ kind: 'call', source_id: 1, branch: 'feature' })).edges).toEqual([]);
    } finally { read.close(); db.close(); }
  });

  it('preserves explicit legacy file lookup limits while capping catalog listing', async () => {
    const db = openPromotedTestDb(':memory:');
    try {
      const insert = db.prepare("INSERT INTO files (path, branch, language) VALUES (?, 'main', 'typescript')");
      db.transaction(() => {
        for (let index = 0; index < 10_001; index++) insert.run(`/repo/files/${String(index).padStart(5, '0')}.ts`);
      })();
      const read = readIndexForTest(db);
      expect((await lookup(db, { kind: 'file', query: '', branch: 'main', limit: 10_001 })).results).toHaveLength(10_001);
      expect((await read.search.lookup({ kind: 'file', query: '', branch: 'main', limit: 10_001 })).results).toHaveLength(10_001);
      expect(read.catalog.files({ branch: 'main', limit: 10_001 })).toHaveLength(10_000);
    } finally { db.close(); }
  });

  it('isolates search caches per handle, shares explicit caches and retains the legacy global adapter', async () => {
    const db = fixture();
    const provider = embedder();
    const one = readIndexForTest(db, { embedder: provider });
    const two = readIndexForTest(db, { embedder: provider });
    try {
      clearQueryEmbeddingCache();
      await one.search.symbols({ query: 'entry', mode: 'semantic' });
      await one.search.lookup({ kind: 'symbol', query: 'entry', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledTimes(1);
      await two.search.symbols({ query: 'entry', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledTimes(2);
      clearQueryEmbeddingCache();
      await one.search.symbols({ query: 'entry', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledTimes(2);
      one.search.clearCache();
      await one.search.symbols({ query: 'entry', mode: 'semantic' });
      await two.search.symbols({ query: 'entry', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledTimes(3);
      await searchSymbols(db, { query: 'entry', mode: 'semantic' }, provider);
      await lookup(db, { kind: 'symbol', query: 'entry', mode: 'semantic' }, provider);
      expect(provider.embed).toHaveBeenCalledTimes(4);
      clearQueryEmbeddingCache();
      await searchSymbols(db, { query: 'entry', mode: 'semantic' }, provider);
      expect(provider.embed).toHaveBeenCalledTimes(5);
    } finally {
      one.close(); two.close(); db.close(); clearQueryEmbeddingCache();
    }
  });

  it('shares an explicitly injected cache while keeping default handles independent', async () => {
    const db = fixture();
    const provider = embedder();
    const cache = new QueryEmbeddingCache();
    const one = readIndexForTest(db, { embedder: provider, searchCache: cache });
    const two = readIndexForTest(db, { embedder: provider, searchCache: cache });
    const separate = readIndexForTest(db, { embedder: provider });
    try {
      await one.search.symbols({ query: 'entry', mode: 'semantic' });
      await two.search.lookup({ kind: 'symbol', query: 'entry', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledOnce();
      await separate.search.symbols({ query: 'entry', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledTimes(2);
      one.search.clearCache();
      await two.search.symbols({ query: 'entry', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledTimes(3);
    } finally { one.close(); two.close(); separate.close(); db.close(); }
  });

  it('forwards public searchCache options through Lore.openRead', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-cache-'));
    directories.push(directory);
    const dbPath = join(directory, 'index.db');
    const writer = openDb(dbPath);
    writer.close();
    const provider = embedder();
    const cache = new QueryEmbeddingCache();
    const options: ReadIndexOptions = { searchCache: cache };
    const lore = createLore({ dbPath, workspace: { rootDir: directory }, providers: { embedding: provider } });
    const one = lore.openRead(options);
    const two = lore.openRead(options);
    const separate = lore.openRead();
    try {
      await one.search.symbols({ query: 'same', mode: 'semantic' });
      await two.search.lookup({ kind: 'symbol', query: 'same', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledOnce();
      await separate.search.symbols({ query: 'same', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledTimes(2);
      one.search.clearCache();
      await two.search.symbols({ query: 'same', mode: 'semantic' });
      expect(provider.embed).toHaveBeenCalledTimes(3);
    } finally {
      one.close(); two.close(); separate.close(); await lore.close();
    }
    expect(provider.dispose).not.toHaveBeenCalled();
  });

  it('reports branch freshness without leaking global revisions and exposes persisted run provenance', () => {
    const db = fixture();
    db.prepare("INSERT INTO lore_meta (key, value) VALUES ('baseline_head_sha', 'wrong-global'), ('overlay_head_sha', 'wrong-overlay'), ('generation_pending', '99')").run();
    db.prepare("INSERT INTO dirty_files (path, branch) VALUES ('/repo/src/feature.py', 'feature')").run();
    let read = readIndexForTest(db);
    try {
      expect(read.health.freshness({ branch: 'main' })).toMatchObject({
        scope: { kind: 'branch', branch: 'main' }, dirtyFiles: 0, baselineHeadSha: null, overlayHeadSha: null, pendingGeneration: null,
      });
      expect(read.health.freshness({ branch: 'feature' })).toMatchObject({ dirtyFiles: 1, source: 'empty' });
      expect(read.health.freshness()).toMatchObject({ scope: { kind: 'database' }, dirtyFiles: 1, baselineHeadSha: null });
      expect(read.health.run('missing')).toBeUndefined();
      expect(read.health.run('run-main')).toMatchObject({
        run: { id: 'run-main', branch: 'main', status: 'succeeded' },
        providers: [{ runId: 'run-main', provider: 'scip', languages: ['typescript'] }],
      });
      if (!tableHasColumns(db, 'branch_revisions', ['branch', 'baseline_head_sha', 'overlay_head_sha', 'pending_generation'])) {
        db.exec('CREATE TABLE branch_revisions (branch TEXT PRIMARY KEY, baseline_head_sha TEXT, overlay_head_sha TEXT, pending_generation INTEGER)');
      }
      if (!tableHasColumns(db, 'index_runs', ['head_sha'])) db.exec('ALTER TABLE index_runs ADD COLUMN head_sha TEXT');
      db.prepare("INSERT OR REPLACE INTO branch_revisions VALUES ('main', 'main-sha', 'main-overlay', 7), ('feature', 'feature-sha', 'feature-overlay', 8)").run();
      db.prepare("UPDATE index_runs SET head_sha = 'candidate-sha' WHERE id = 'run-main'").run();
      read.close();
      read = readIndexForTest(db);
      expect(read.health.freshness({ branch: 'main' })).toMatchObject({ baselineHeadSha: 'main-sha', overlayHeadSha: 'main-overlay', pendingGeneration: 7 });
      expect(read.health.freshness({ branch: 'feature' })).toMatchObject({ baselineHeadSha: 'feature-sha', pendingGeneration: 8 });
      expect(read.health.validate({ branch: 'main', expectedHeadSha: 'main-sha' }).errors.map((issue) => issue.code))
        .not.toContain('SOURCE_REVISION_MISMATCH');
      expect(read.health.validate({ branch: 'main', expectedHeadSha: 'feature-sha' }).errors.map((issue) => issue.code))
        .toContain('SOURCE_REVISION_MISMATCH');
      expect(read.health.validate({ branch: 'main', candidateRunId: 'run-main', expectedHeadSha: 'candidate-sha' }).freshness.baselineHeadSha)
        .toBe('candidate-sha');
    } finally { read.close(); db.close(); }
  });

  it('uses an explicit contained checkout for live blame without relocating persisted history', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-checkout-'));
    directories.push(directory);
    const checkout = join(directory, 'checkout');
    const outside = join(directory, 'outside');
    mkdirSync(join(checkout, 'src'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(checkout, 'src', 'live.ts'), 'export const live = 1;\n');
    writeFileSync(join(outside, 'outside.ts'), 'outside\n');
    symlinkSync(outside, join(checkout, 'escape'));
    execFileSync('git', ['-C', checkout, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', checkout, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', checkout, 'config', 'user.name', 'Test']);
    execFileSync('git', ['-C', checkout, 'add', 'src/live.ts']);
    execFileSync('git', ['-C', checkout, 'commit', '-qm', 'fixture']);

    const db = openPromotedTestDb(':memory:');
    db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation) VALUES ('run', 'build', '/old/checkout', 'main', 'baseline', 0)").run();
    db.prepare(`INSERT INTO files (id, path, branch, language, source) VALUES
      (1, '/old/checkout/src/live.ts', 'main', 'typescript', 'export const live = 1;'),
      (2, '/old/checkout/escape/outside.ts', 'main', 'typescript', 'outside')`).run();
    db.prepare("INSERT INTO commits (sha, author, author_email, timestamp, message) VALUES ('persisted', 'A', 'a@example.com', 1, 'stored')").run();
    const read = readIndexForTest(db, { checkoutRoot: checkout });
    try {
      const result = await read.git.blame({ path: 'src/live.ts', line: 1, branch: 'main' });
      expect(result).toMatchObject({ path: '/old/checkout/src/live.ts', lines: [{ line: 1, text: 'export const live = 1;' }] });
      expect(await read.git.blame({ path: 'src/live.ts', line: 1, branch: 'main', mode: 'history' }))
        .toMatchObject({ mode: 'history', path: '/old/checkout/src/live.ts' });
      expect(await read.git.blame({ path: 'src/live.ts', branch: 'main', mode: 'ownership' }))
        .toMatchObject({ mode: 'ownership', path: '/old/checkout/src/live.ts', files_analyzed: 1 });
      expect((await read.git.history({ mode: 'recent' })).results[0]?.sha).toBe('persisted');
      await expect(read.git.blame({ path: 'escape/outside.ts', line: 1, branch: 'main' })).rejects.toThrow(/escapes repository root|outside checkout root/);
      await expect(getBlame(db, { path: 'src/live.ts', line: 1, branch: 'main' })).rejects.toThrow();
    } finally { read.close(); db.close(); }
  });

  it('uses each resolved ownership file branch when the caller omits a branch', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-ownership-'));
    directories.push(directory);
    const checkout = join(directory, 'checkout');
    mkdirSync(join(checkout, 'src'), { recursive: true });
    mkdirSync(join(checkout, 'main', 'src'), { recursive: true });
    writeFileSync(join(checkout, 'src', 'shared.ts'), 'correct\n');
    writeFileSync(join(checkout, 'main', 'src', 'shared.ts'), 'wrong\n');
    execFileSync('git', ['-C', checkout, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', checkout, 'add', 'src/shared.ts']);
    execFileSync('git', ['-C', checkout, '-c', 'user.name=Correct', '-c', 'user.email=correct@example.com', 'commit', '-qm', 'correct']);
    execFileSync('git', ['-C', checkout, 'add', 'main/src/shared.ts']);
    execFileSync('git', ['-C', checkout, '-c', 'user.name=Wrong', '-c', 'user.email=wrong@example.com', 'commit', '-qm', 'wrong']);

    const db = openPromotedTestDb(':memory:');
    db.prepare(`INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, started_at, status)
      VALUES ('main-run', 'build', '/old/main', 'main', 'baseline', 0, 10, 'succeeded'),
             ('feature-run', 'build', '/old/feature', 'feature', 'baseline', 0, 20, 'succeeded')`).run();
    db.prepare(`INSERT INTO files (id, path, branch, language, source)
      VALUES (1, '/old/main/src/shared.ts', 'main', 'typescript', 'correct'),
             (2, '/old/feature/other.ts', 'feature', 'typescript', 'other')`).run();
    const read = readIndexForTest(db, { checkoutRoot: checkout });
    try {
      const directoryResult = await read.git.blame({ path: '/old/main/src', scope: 'directory', mode: 'ownership' });
      expect(directoryResult).toMatchObject({ files_analyzed: 1, ownership: [{ author: 'Correct' }] });
      const fileResult = await read.git.blame({ path: '/old/main/src/shared.ts', mode: 'ownership' });
      expect(fileResult).toMatchObject({ files_analyzed: 1, ownership: [{ author: 'Correct' }] });
    } finally { read.close(); db.close(); }
  });

  it('rejects outside absolute paths with a recorded root and only falls back to suffixes without one', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-root-'));
    directories.push(directory);
    const checkout = join(directory, 'checkout');
    mkdirSync(join(checkout, 'src'), { recursive: true });
    writeFileSync(join(checkout, 'src', 'shared.ts'), 'shared\n');
    execFileSync('git', ['-C', checkout, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', checkout, 'add', 'src/shared.ts']);
    execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'shared']);

    const db = openPromotedTestDb(':memory:');
    db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation) VALUES ('main-run', 'build', '/old/repo', 'main', 'baseline', 0)").run();
    db.prepare("INSERT INTO files (id, path, branch, language, source) VALUES (1, '/outside/src/shared.ts', 'main', 'typescript', 'shared')").run();
    let read = readIndexForTest(db, { checkoutRoot: checkout });
    try {
      await expect(read.git.blame({ path: '/outside/src/shared.ts', line: 1, branch: 'main' }))
        .rejects.toThrow(/outside the recorded root or checkout/);
      const directPath = join(checkout, 'src', 'shared.ts');
      db.prepare("INSERT INTO files (id, path, branch, language, source) VALUES (2, ?, 'main', 'typescript', 'shared')").run(directPath);
      read.close();
      read = readIndexForTest(db, { checkoutRoot: checkout });
      expect(await read.git.blame({ path: directPath, line: 1, branch: 'main' }))
        .toMatchObject({ path: directPath, lines: [{ text: 'shared' }] });
      db.prepare('DELETE FROM files WHERE id = 2').run();
      db.prepare("DELETE FROM index_runs WHERE id = 'main-run'").run();
      db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation) VALUES ('feature-run', 'build', '/old/feature', 'feature', 'baseline', 0)").run();
      read.close();
      read = readIndexForTest(db, { checkoutRoot: checkout });
      const result = await read.git.blame({ path: '/outside/src/shared.ts', line: 1, branch: 'main' });
      expect(result).toMatchObject({ path: '/outside/src/shared.ts', lines: [{ text: 'shared' }] });
    } finally { read.close(); db.close(); }
  });

  it('prefers the longest checkout suffix without a recorded root and keeps recorded paths authoritative', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-suffix-'));
    directories.push(directory);
    const checkout = join(directory, 'checkout');
    mkdirSync(join(checkout, 'src'), { recursive: true });
    writeFileSync(join(checkout, 'example.ts'), 'root copy\n');
    writeFileSync(join(checkout, 'src', 'example.ts'), 'nested copy\n');
    execFileSync('git', ['-C', checkout, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', checkout, 'add', '.']);
    execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'copies']);

    const db = openPromotedTestDb(':memory:');
    db.prepare(`INSERT INTO files (id, path, branch, language, source)
      VALUES (1, '/outside/src/example.ts', 'main', 'typescript', 'nested copy'),
             (2, '/old/checkout/example.ts', 'main', 'typescript', 'root copy'),
             (3, '/old/checkout/missing/example.ts', 'main', 'typescript', 'missing'),
             (4, 'src/example.ts', 'main', 'typescript', 'nested copy')`).run();
    let read = readIndexForTest(db, { checkoutRoot: checkout });
    try {
      expect(await read.git.blame({ path: '/outside/src/example.ts', line: 1, branch: 'main' }))
        .toMatchObject({ path: '/outside/src/example.ts', lines: [{ text: 'nested copy' }] });
      expect(await read.git.blame({ path: 'src/example.ts', line: 1, branch: 'main' }))
        .toMatchObject({ path: 'src/example.ts', lines: [{ text: 'nested copy' }] });
      db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation) VALUES ('main-run', 'build', '/old/checkout', 'main', 'baseline', 0)").run();
      read.close();
      read = readIndexForTest(db, { checkoutRoot: checkout });
      expect(await read.git.blame({ path: '/old/checkout/example.ts', line: 1, branch: 'main' }))
        .toMatchObject({ path: '/old/checkout/example.ts', lines: [{ text: 'root copy' }] });
      await expect(read.git.blame({ path: '/old/checkout/missing/example.ts', line: 1, branch: 'main' }))
        .rejects.toThrow(/git blame failed/);
    } finally { read.close(); db.close(); }
  });

  it('honors direct checkout paths nested under a recorded root before stripping that root', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-nested-'));
    directories.push(directory);
    const checkout = join(directory, 'tests', 'fixtures', 'scip-projects', 'typescript');
    const duplicate = join(checkout, 'tests', 'fixtures', 'scip-projects', 'typescript');
    mkdirSync(duplicate, { recursive: true });
    mkdirSync(join(checkout, 'outside'), { recursive: true });
    writeFileSync(join(checkout, 'tsconfig.json'), 'direct copy\n');
    writeFileSync(join(duplicate, 'tsconfig.json'), 'duplicated copy\n');
    writeFileSync(join(checkout, 'outside', 'file.ts'), 'recorded copy\n');
    execFileSync('git', ['-C', checkout, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', checkout, 'add', '.']);
    execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'nested']);

    const directPath = join(checkout, 'tsconfig.json');
    const outsidePath = join(directory, 'outside', 'file.ts');
    const db = openPromotedTestDb(':memory:');
    db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation) VALUES ('main-run', 'build', ?, 'main', 'baseline', 0)").run(directory);
    db.prepare(`INSERT INTO files (id, path, branch, language, source)
      VALUES (1, ?, 'main', 'json', 'direct copy'), (2, ?, 'main', 'typescript', 'recorded copy')`).run(directPath, outsidePath);
    const read = readIndexForTest(db, { checkoutRoot: checkout });
    try {
      expect(await read.git.blame({ path: directPath, line: 1, branch: 'main' }))
        .toMatchObject({ path: directPath, lines: [{ text: 'direct copy' }] });
      expect(await read.git.blame({ path: outsidePath, line: 1, branch: 'main' }))
        .toMatchObject({ path: outsidePath, lines: [{ text: 'recorded copy' }] });
    } finally { read.close(); db.close(); }
  });

  it('honors lexical checkout symlink aliases for deleted working-tree paths', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-alias-'));
    directories.push(directory);
    const checkout = join(directory, 'checkout');
    const alias = join(directory, 'alias');
    mkdirSync(checkout);
    writeFileSync(join(checkout, 'tsconfig.json'), 'aliased copy\n');
    execFileSync('git', ['-C', checkout, 'init', '-q', '-b', 'main']);
    execFileSync('git', ['-C', checkout, 'add', 'tsconfig.json']);
    execFileSync('git', ['-C', checkout, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'alias']);
    symlinkSync(checkout, alias, 'dir');
    rmSync(join(checkout, 'tsconfig.json'));

    const persisted = join(alias, 'tsconfig.json');
    const db = openPromotedTestDb(':memory:');
    db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation) VALUES ('main-run', 'build', ?, 'main', 'baseline', 0)").run(directory);
    db.prepare("INSERT INTO files (id, path, branch, language, source) VALUES (1, ?, 'main', 'json', 'aliased copy')").run(persisted);
    const read = readIndexForTest(db, { checkoutRoot: relative(process.cwd(), alias) });
    try {
      expect(await read.git.blame({ path: persisted, line: 1, branch: 'main' }))
        .toMatchObject({ path: persisted, lines: [{ text: 'aliased copy' }] });
    } finally { read.close(); db.close(); }
  });
});
