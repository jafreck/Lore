import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testPipelineContext, type TestPipelineOverrides } from '../helpers/pipeline-context.js';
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

function makeContext(db: Database.Database, overrides: TestPipelineOverrides = {}): PipelineContext {
  return testPipelineContext({
    db,
    dbPath: ':memory:',
    walkerConfig: { rootDir: '/repo' },
    branch: 'main',
    lsp: null,
    scip: null,
    embedder: null,
    log: initLogger({ level: LogLevel.SILENT }),
    files: [],
    history: false,
    staleSymbolIds: [],
    changedSourcePaths: [],
    sourceCache: new Map(),
    layer: 'baseline',
    generation: 1,
    ...overrides,
  });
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

  it('handles bash, dash (lua/haskell/elm), and ocaml comments without misparsing slash or primed identifiers', () => {
    // Bash: '//' and '/*' are NOT comments; '#' IS a comment.
    const bashCode = [
      'run() {',
      '  url=http://example.com/path; if [ -n "$url" ]; then echo dir/*; fi',
      '  # if fake_comment_branch',
      '}',
    ].join('\n');
    const bashMasked = maskCommentsAndStrings(bashCode, 'bash');
    expect(bashMasked).toContain('if [ -n');
    expect(bashMasked).not.toContain('fake_comment_branch');
    expect(computeSymbolMetrics(bashCode, 'bash', '()', 0, 3).cyclomatic).toBe(2);

    // Lua: '--' line comment and '--[[ ... ]]' block comment, plus keyword logic ('and'/'or').
    const luaCode = [
      'function check(a, b)',
      '  -- if fake_line then end',
      '  --[[',
      '    if fake_block and fake_or then end',
      '  ]]',
      '  if a and b then return true end',
      'end',
    ].join('\n');
    expect(computeSymbolMetrics(luaCode, 'lua', '(a, b)', 0, 6).cyclomatic).toBe(3);

    // Haskell: '--' line comment and nested '{- ... {- ... -} ... -}' block comments.
    const haskellCode = [
      'eval x =',
      '  {- outer {- nested if inner -} still commented if outer -}',
      '  -- if line_comment',
      '  if x > 0 then 1 else 0',
    ].join('\n');
    expect(computeSymbolMetrics(haskellCode, 'haskell', null, 0, 3).cyclomatic).toBe(2);

    // Elm: nested '{- ... -}' block comments.
    const elmCode = '{- {- if fake -} if still_fake -}\ncheck x = if x then 1 else 0';
    expect(computeSymbolMetrics(elmCode, 'elm', null, 0, 1).cyclomatic).toBe(2);

    // OCaml: nested '(* ... (* ... *) ... *)' block comments and type variable "'a".
    const ocamlCode = [
      "let check (x : 'a) =",
      '  (* outer (* nested if inner *) still commented if outer *)',
      '  if true then x else x',
    ].join('\n');
    expect(computeSymbolMetrics(ocamlCode, 'ocaml', null, 0, 2).cyclomatic).toBe(2);

    // NB1 regression: primed identifiers immediately before char literals or lambdas.
    const primedChar = "eq x' 'a'";
    const primedCharMasked = maskCommentsAndStrings(primedChar, 'haskell');
    expect(primedCharMasked).toBe("eq x'    ");

    const primedLambda = "f x'\\y -> if y'";
    const primedLambdaMasked = maskCommentsAndStrings(primedLambda, 'haskell');
    expect(primedLambdaMasked).toBe("f x'\\y -> if y'");
    expect(computeSymbolMetrics(primedLambda, 'haskell', null, 0, 0).cyclomatic).toBe(2);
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

  describe('export-detection across languages', () => {
    it('collects explicit exports for TS/JS (named, default, CJS) and Python __all__', () => {
      const tsExports = collectFileExplicitExports('typescript', [
        'export { foo, localFn as publicFn };',
        'export type { Bar };',
        'export { ignored } from "./other";',
        'export default myDefault;',
        'export default function inlineFn() {}',
        'exports.cjsProp = 1;',
        'module.exports.modProp = 2;',
        'module.exports = { shorthand, aliased: targetIdent };',
      ].join('\n'));
      expect([...tsExports].sort()).toEqual(['Bar', 'cjsProp', 'foo', 'localFn', 'modProp', 'myDefault', 'shorthand', 'targetIdent']);
      expect([...collectFileExplicitExports('python', '__all__ = ["PubA", \'PubB\']')]).toEqual(['PubA', 'PubB']);
      expect(collectFileExplicitExports('typescript', undefined).size).toBe(0);
    });

    it.each<[string, Parameters<typeof inferIsExported>[0], 0 | 1]>([
      ['empty name', { language: 'typescript', name: '', kind: 'function', parentSymbolId: null }, 0],
      ['parameter kind', { language: 'typescript', name: 'x', kind: 'parameter', parentSymbolId: null }, 0],
      ['ts ambient .d.ts declare', { language: 'typescript', name: 'Foo', kind: 'class', parentSymbolId: null, sourceLine: 'declare class Foo {}', filePath: 'a.d.ts' }, 1],
      ['ts nested symbol', { language: 'typescript', name: 'm', kind: 'method', parentSymbolId: 1, sourceLine: 'export m()' }, 0],
      ['go exported method', { language: 'go', name: 'Serve', kind: 'method', parentSymbolId: 1 }, 1],
      ['go unexported fn', { language: 'go', name: 'helper', kind: 'function', parentSymbolId: null }, 0],
      ['go nested non-method', { language: 'go', name: 'Field', kind: 'property', parentSymbolId: 1 }, 0],
      ['rust pub fn', { language: 'rust', name: 'run', kind: 'function', parentSymbolId: null, sourceLine: 'pub fn run()' }, 1],
      ['rust pub(super)', { language: 'rust', name: 'inner', kind: 'function', parentSymbolId: null, sourceLine: 'pub(super) fn inner()' }, 0],
      ['rust nested non-method', { language: 'rust', name: 'f', kind: 'property', parentSymbolId: 1, sourceLine: 'pub f: i32' }, 0],
      ['java public', { language: 'java', name: 'run', kind: 'method', parentSymbolId: 1, sourceLine: 'public void run()' }, 1],
      ['java private', { language: 'java', name: 'run', kind: 'method', parentSymbolId: 1, sourceLine: 'private void run()' }, 0],
      ['swift open', { language: 'swift', name: 'Base', kind: 'class', parentSymbolId: null, sourceLine: 'open class Base {}' }, 1],
      ['csharp default internal', { language: 'csharp', name: 'Foo', kind: 'class', parentSymbolId: null, sourceLine: 'class Foo {}' }, 0],
      ['kotlin top-level default public', { language: 'kotlin', name: 'run', kind: 'function', parentSymbolId: null, sourceLine: 'fun run()' }, 1],
      ['kotlin internal', { language: 'kotlin', name: 'run', kind: 'function', parentSymbolId: null, sourceLine: 'internal fun run()' }, 0],
      ['kotlin nested', { language: 'kotlin', name: 'm', kind: 'method', parentSymbolId: 1, sourceLine: 'fun m()' }, 0],
      ['python __all__ overrides', { language: 'python', name: 'a', kind: 'function', parentSymbolId: null, explicitExports: new Set(['b']) }, 0],
      ['python nested', { language: 'python', name: 'm', kind: 'method', parentSymbolId: 1 }, 0],
      ['c forward decl', { language: 'c', name: 'api', kind: 'function', parentSymbolId: null, isForwardDeclaration: true }, 1],
      ['c header symbol', { language: 'c', name: 'api', kind: 'function', parentSymbolId: null, filePath: 'inc/api.h' }, 1],
      ['c static fn', { language: 'c', name: 'helper', kind: 'function', parentSymbolId: null, sourceLine: 'static int helper(void)' }, 0],
      ['c non-static fn', { language: 'c', name: 'entry', kind: 'function', parentSymbolId: null, sourceLine: 'int entry(void)' }, 1],
      ['c nested', { language: 'c', name: 'f', kind: 'property', parentSymbolId: 1 }, 0],
      ['zig pub', { language: 'zig', name: 'init', kind: 'function', parentSymbolId: null, sourceLine: 'pub fn init() void' }, 1],
      ['zig private', { language: 'zig', name: 'init', kind: 'function', parentSymbolId: null, sourceLine: 'fn init() void' }, 0],
      ['elixir def', { language: 'elixir', name: 'run', kind: 'function', parentSymbolId: null, sourceLine: 'def run(x), do: x' }, 1],
      ['elixir defp', { language: 'elixir', name: 'priv', kind: 'function', parentSymbolId: null, sourceLine: 'defp priv(x), do: x' }, 0],
      ['default language public', { language: 'ruby', name: 'run', kind: 'function', parentSymbolId: null }, 1],
      ['default language underscore', { language: 'ruby', name: '_priv', kind: 'function', parentSymbolId: null }, 0],
    ])('inferIsExported(%s) -> %d', (_label, input, expected) => {
      expect(inferIsExported(input)).toBe(expected);
    });
  });
});
