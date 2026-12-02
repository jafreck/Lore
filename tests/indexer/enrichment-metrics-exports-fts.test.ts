import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDb, type Database } from '../../src/db/schema.js';
import {
  collectFileExplicitExports,
  inferIsExported,
} from '../../src/indexer/stages/export-detection.js';
import {
  MetricsStage,
  computeSymbolMetrics,
  countParameters,
  maskCommentsAndStrings,
} from '../../src/indexer/stages/metrics.js';
import { FtsRefreshStage, splitIdentifierTokens } from '../../src/indexer/stages/fts-refresh.js';
import { handler as searchHandler } from '../../src/server/tools/search.js';
import { handler as diffHandler } from '../../src/server/tools/diff.js';
import { buildStructuralEmbeddingText } from '../../src/embeddings/embedder.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';

function makeContext(db: Database.Database, overrides: Partial<PipelineContext> = {}): PipelineContext {
  return {
    db,
    dbPath: ':memory:',
    walkerConfig: { rootDir: '/repo' },
    branch: 'main',
    lsp: null,
    scip: null,
    embedder: null,
    log: initLogger({ level: LogLevel.SILENT }),
    files: [],
    indexDependencies: false,
    history: false,
    staleSymbolIds: [],
    changedSourcePaths: [],
    sourceCache: new Map(),
    layer: 'baseline',
    generation: 1,
    ...overrides,
  };
}

describe('export-detection', () => {
  it('detects TypeScript/JavaScript inline and explicit re-list exports', () => {
    const source = [
      'export function directExport() {}',
      'function listExported() {}',
      'function internalOnly() {}',
      'export { listExported as renamedExport };',
    ].join('\n');
    const explicit = collectFileExplicitExports('typescript', source);
    expect(explicit.has('listExported')).toBe(true);

    expect(inferIsExported({
      language: 'typescript',
      name: 'directExport',
      kind: 'function',
      parentSymbolId: null,
      sourceLine: 'export function directExport() {}',
      explicitExports: explicit,
    })).toBe(1);

    expect(inferIsExported({
      language: 'typescript',
      name: 'listExported',
      kind: 'function',
      parentSymbolId: null,
      sourceLine: 'function listExported() {}',
      explicitExports: explicit,
    })).toBe(1);

    expect(inferIsExported({
      language: 'typescript',
      name: 'internalOnly',
      kind: 'function',
      parentSymbolId: null,
      sourceLine: 'function internalOnly() {}',
      explicitExports: explicit,
    })).toBe(0);
  });

  it('infers visibility across Go, Rust, Python, Java, and C', () => {
    expect(inferIsExported({ language: 'go', name: 'ServeHTTP', kind: 'function', parentSymbolId: null })).toBe(1);
    expect(inferIsExported({ language: 'go', name: 'helper', kind: 'function', parentSymbolId: null })).toBe(0);

    expect(inferIsExported({ language: 'rust', name: 'parse', kind: 'function', parentSymbolId: null, sourceLine: 'pub fn parse() {}' })).toBe(1);
    expect(inferIsExported({ language: 'rust', name: 'parse', kind: 'function', parentSymbolId: null, sourceLine: 'fn parse() {}' })).toBe(0);

    expect(inferIsExported({ language: 'python', name: 'run', kind: 'function', parentSymbolId: null })).toBe(1);
    expect(inferIsExported({ language: 'python', name: '_internal', kind: 'function', parentSymbolId: null })).toBe(0);

    expect(inferIsExported({ language: 'java', name: 'handle', kind: 'method', parentSymbolId: 1, sourceLine: 'public void handle() {}' })).toBe(1);
    expect(inferIsExported({ language: 'java', name: 'helper', kind: 'method', parentSymbolId: 1, sourceLine: 'private void helper() {}' })).toBe(0);

    expect(inferIsExported({ language: 'c', name: 'api_init', kind: 'function', parentSymbolId: null, sourceLine: 'int api_init(void) {' })).toBe(1);
    expect(inferIsExported({ language: 'c', name: 'file_local', kind: 'function', parentSymbolId: null, sourceLine: 'static int file_local(void) {' })).toBe(0);
  });
});

describe('MetricsStage and complexity computation', () => {
  let db: Database.Database;

  beforeEach(() => {
    resetLogger();
    db = openDb(':memory:');
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
  });

  afterEach(() => {
    db.close();
    resetLogger();
  });

  it('ignores branch keywords and braces inside comments and strings', () => {
    const code = [
      'export function evaluate(a: Map<string, number>, b: number): number {',
      '  // if (fake) { while (true) {} }',
      '  const msg = "if (x && y) || z ? 1 : 2";',
      '  if (a.size > 0 && b > 0) {',
      '    for (const v of a.values()) {',
      '      if (v > b) return v;',
      '    }',
      '  }',
      '  return b ?? 0;',
      '}',
    ].join('\n');

    expect(maskCommentsAndStrings(code, 'typescript')).not.toContain('fake');
    expect(countParameters('(a: Map<string, number>, b: number): number')).toBe(2);
    expect(countParameters('(self, x: int, y: int) -> int')).toBe(2);

    const metrics = computeSymbolMetrics(code, 'typescript', '(a: Map<string, number>, b: number): number', 0, 9);
    expect(metrics.lineCount).toBe(10);
    expect(metrics.paramCount).toBe(2);
    // 1 base + if + && + for + if + ?? = 6
    expect(metrics.cyclomatic).toBe(6);
    // function { -> if { (depth 1) -> for { (depth 2)
    expect(metrics.maxNesting).toBe(2);
  });

  it('populates symbol_metrics in baseline and overlay modes', async () => {
    const src = [
      'export function simple(): void {',
      '  return;',
      '}',
      'export function branchy(x: number): number {',
      '  if (x > 0) {',
      '    if (x > 10) return 10;',
      '    return x;',
      '  }',
      '  return 0;',
      '}',
    ].join('\n');

    const fid = Number(db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation)
       VALUES ('/repo/a.ts', 'main', 'typescript', ?, 'baseline', 1)`,
    ).run(src).lastInsertRowid);
    const s1 = Number(db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, layer, generation)
       VALUES (?, 'simple', 'function', 0, 2, '(): void', 'baseline', 1)`,
    ).run(fid).lastInsertRowid);
    const s2 = Number(db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, layer, generation)
       VALUES (?, 'branchy', 'function', 3, 9, '(x: number): number', 'baseline', 1)`,
    ).run(fid).lastInsertRowid);

    const stage = new MetricsStage();
    await stage.execute(makeContext(db), 'build');

    const rows = db.prepare(
      'SELECT symbol_id, line_count, param_count, cyclomatic, max_nesting FROM effective_symbol_metrics ORDER BY symbol_id',
    ).all() as Array<{ symbol_id: number; line_count: number; param_count: number; cyclomatic: number; max_nesting: number }>;

    expect(rows).toEqual([
      { symbol_id: s1, line_count: 3, param_count: 0, cyclomatic: 1, max_nesting: 0 },
      { symbol_id: s2, line_count: 7, param_count: 1, cyclomatic: 3, max_nesting: 1 },
    ]);

    // Overlay update replaces metrics for changed file
    db.prepare("INSERT INTO dirty_files (path, branch, overlay_gen) VALUES ('/repo/a.ts', 'main', 0)").run();
    const overlaySrc = 'export function simple(a: number, b: number): number {\n  return a || b;\n}\n';
    const overlayFid = Number(db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation)
       VALUES ('/repo/a.ts', 'main', 'typescript', ?, 'overlay', 0)`,
    ).run(overlaySrc).lastInsertRowid);
    const s3 = Number(db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, layer, generation)
       VALUES (?, 'simple', 'function', 0, 2, '(a: number, b: number): number', 'overlay', 0)`,
    ).run(overlayFid).lastInsertRowid);

    await stage.execute(makeContext(db, {
      layer: 'overlay',
      generation: 0,
      staleSymbolIds: [s1, s2],
      changedSourcePaths: ['/repo/a.ts'],
    }), 'update');

    const overlayRows = db.prepare(
      'SELECT symbol_id, line_count, param_count, cyclomatic FROM effective_symbol_metrics',
    ).all();
    expect(overlayRows).toEqual([
      { symbol_id: s3, line_count: 3, param_count: 2, cyclomatic: 2 },
    ]);
  });
});

describe('FTS identifier splitting, doc_comment indexing, multi-term search, diff exported_only, and embeddings text', () => {
  let db: Database.Database;

  beforeEach(() => {
    resetLogger();
    db = openDb(':memory:');
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('feature', 1)").run();
  });

  afterEach(() => {
    db.close();
    resetLogger();
  });

  it('splits camelCase, PascalCase, acronyms, and snake_case tokens cleanly', () => {
    expect(splitIdentifierTokens('parseCliArgs')).toBe('parse Cli Args');
    expect(splitIdentifierTokens('resolve_symbol_edges')).toBe('resolve symbol edges');
    expect(splitIdentifierTokens('LoreHTTPServer')).toBe('Lore HTTP Server');
  });

  it('finds camelCase/snake_case symbols and doc_comment terms via multi-word lore_search', async () => {
    const fid = Number(db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation)
       VALUES ('/repo/src/cli.ts', 'main', 'typescript', '', 'baseline', 1)`,
    ).run().lastInsertRowid);
    db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, doc_comment, is_exported, layer, generation) VALUES
         (?, 'parseCliArgs', 'function', 0, 5, '(argv: string[]): ParsedArgs', 'Validates command-line flags and options', 1, 'baseline', 1),
         (?, 'resolve_symbol_edges', 'function', 6, 15, '(db: Database): void', 'Resolves call graph targets across files', 0, 'baseline', 1)`,
    ).run(fid, fid);

    await new FtsRefreshStage().execute(makeContext(db), 'build');

    // Multi-word camelCase query
    const camelHit = await searchHandler(db, { query: 'cli args', branch: 'main' });
    expect(camelHit.results.map((r) => r.name)).toContain('parseCliArgs');

    // Multi-word doc_comment query
    const docHit = await searchHandler(db, { query: 'validates flags', branch: 'main' });
    expect(docHit.results.map((r) => r.name)).toContain('parseCliArgs');

    // Multi-word snake_case query
    const snakeHit = await searchHandler(db, { query: 'symbol edges', branch: 'main' });
    expect(snakeHit.results.map((r) => r.name)).toContain('resolve_symbol_edges');

    // OR fallback when not all terms appear in one symbol
    const orFallback = await searchHandler(db, { query: 'flags nonexistentTermXYZ', branch: 'main' });
    expect(orFallback.results.map((r) => r.name)).toContain('parseCliArgs');
  });

  it('supports exported_only=false in lore_diff to include internal symbols', () => {
    const f1 = Number(db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation)
       VALUES ('/repo/a.ts', 'main', 'typescript', '', 'baseline', 1)`,
    ).run().lastInsertRowid);
    const f2 = Number(db.prepare(
      `INSERT INTO files (path, branch, language, source, layer, generation)
       VALUES ('/repo/a.ts', 'feature', 'typescript', '', 'baseline', 1)`,
    ).run().lastInsertRowid);

    db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation) VALUES
         (?, 'pubFn', 'function', 0, 2, '(): void', 1, 'baseline', 1),
         (?, 'privFn', 'function', 3, 5, '(): void', 0, 'baseline', 1)`,
    ).run(f1, f1);
    db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation) VALUES
         (?, 'pubFn', 'function', 0, 2, '(): void', 1, 'baseline', 1),
         (?, 'privFn', 'function', 3, 5, '(x: number): void', 0, 'baseline', 1),
         (?, 'newPriv', 'function', 6, 8, '(): void', 0, 'baseline', 1)`,
    ).run(f2, f2, f2);

    const exportedOnly = diffHandler(db, { old_branch: 'main', new_branch: 'feature' });
    expect(exportedOnly.added).toHaveLength(0);
    expect(exportedOnly.changed).toHaveLength(0);

    const allSymbols = diffHandler(db, { old_branch: 'main', new_branch: 'feature', exported_only: false });
    expect(allSymbols.added.map((a) => a.name)).toEqual(['newPriv']);
    expect(allSymbols.changed.map((c) => c.name)).toEqual(['privFn']);
  });

  it('includes kind and docComment in buildStructuralEmbeddingText', () => {
    const text = buildStructuralEmbeddingText({
      name: 'openDb',
      kind: 'function',
      signature: '(path: string): Database',
      docComment: 'Opens SQLite knowledge base',
    });
    expect(text).toContain('function openDb');
    expect(text).toContain('Opens SQLite knowledge base');
    expect(text).toContain('(path: string): Database');
  });
});
