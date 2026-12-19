import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { TestPipelineOverrides } from '../helpers/pipeline-context.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { LORE_META_SCIP_C_CPP_REPRODUCIBILITY } from '../../src/db/meta.js';
import { createLoreScipTsconfig } from '../../src/indexer/stages/scip-helpers/process.js';
import { ScipIndexerStage } from '../../src/indexer/stages/scip-indexer.js';
import {
  buildInternalPrefixes,
  isExternalSymbol,
  buildSymbolDefinitionMap,
  buildContainmentIndex,
  findContainingSymbol,
} from '../../src/indexer/stages/scip-helpers/references.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { buildScipIndexBuffer, SymbolRole } from '../helpers/scipFixture.js';
import { PositionEncoding } from '../../src/scip/scip_pb.js';
import { installStagingEffectiveViews } from '../../src/indexer/staging-views.js';
import { resolveScipScope } from '../../src/scip/scope.js';

// ── Mock loadScipIndexes ────────────────────────────────────────────────────

const { loadScipIndexesMock } = vi.hoisted(() => {
  const loadScipIndexesMock = vi.fn().mockResolvedValue([] as Uint8Array[]);
  return { loadScipIndexesMock };
});

vi.mock('../../src/indexer/stages/scip-helpers/process.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/indexer/stages/scip-helpers/process.js')>();
  return {
    ...mod,
    loadScipIndexes: loadScipIndexesMock,
  };
});

import { createTestPipelineContext, makeTempDir, writeTestSource } from '../helpers/testDb.js';
import type { DocumentInit } from '../helpers/scipFixture.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

let tmpDir: string;
const openDbs: Array<{ close(): void }> = [];

function makeMinimalContext(overrides: TestPipelineOverrides = {}): PipelineContext {
  const ctx = createTestPipelineContext(tmpDir, overrides);
  openDbs.push(ctx.db);
  return ctx;
}

function writeSource(relativePath: string, content: string, cache: Map<string, string>): string {
  return writeTestSource(tmpDir, relativePath, content, cache);
}

async function runScipBuild(
  sources: Record<string, string>,
  docs: DocumentInit[],
  overrides: TestPipelineOverrides = {},
): Promise<PipelineContext> {
  const sourceCache = new Map<string, string>();
  for (const [relPath, content] of Object.entries(sources)) {
    writeSource(relPath, content, sourceCache);
  }
  loadScipIndexesMock.mockResolvedValue([buildScipIndexBuffer(docs)]);
  const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache, ...overrides });
  await new ScipIndexerStage().execute(ctx, 'build');
  return ctx;
}

// ── Setup / Teardown ────────────────────────────────────────────────────────

beforeEach(() => {
  tmpDir = fs.realpathSync(makeTempDir('scip-test-'));
  loadScipIndexesMock.mockReset();
  loadScipIndexesMock.mockResolvedValue([]);
});

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch { /* already closed */ }
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ── ScipIndexerStage ────────────────────────────────────────────────────────

describe('ScipIndexerStage', () => {
  it('preserves scip-clang reference-only header declarations without turning calls into definitions', async () => {
    const sourceCache = new Map<string, string>();
    const inlineSource = 'static int inline_call(void) { return helper(); }';
    const callCharacter = inlineSource.indexOf('helper');
    writeSource('main.h', `int helper(void);\n${inlineSource}\n`, sourceCache);
    writeSource('main.c', 'int helper(void) { return 1; }\n', sourceCache);
    const helper = 'cxx . . $ helper(123).';
    const inlineCall = 'cxx . . $ inline_call(123).';
    loadScipIndexesMock.mockResolvedValue([buildScipIndexBuffer([
      {
        relativePath: 'main.h', language: 'c',
        occurrences: [
          { symbol: helper, symbolRoles: 0, range: [0, 4, 10] },
          { symbol: inlineCall, symbolRoles: SymbolRole.Definition, range: [1, 11, 22], enclosingRange: [1, 0, 1, inlineSource.length] },
          { symbol: helper, symbolRoles: 0, range: [1, callCharacter, callCharacter + 6] },
        ],
        symbols: [{ symbol: inlineCall, displayName: 'inline_call' }],
      },
      {
        relativePath: 'main.c', language: 'c',
        occurrences: [{ symbol: helper, symbolRoles: SymbolRole.Definition, range: [0, 4, 10] }],
        symbols: [{ symbol: helper, displayName: 'helper' }],
      },
    ])]);
    const context = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
      scipScope: resolveScipScope({ rootDir: tmpDir }, { languages: ['c'] },
        [...sourceCache.keys()].map(filePath => ({ path: fs.realpathSync(filePath), language: 'c' }))),
    });
    await new ScipIndexerStage().execute(context, 'build');
    const declarations = context.db.prepare(`
      SELECT symbols.name, symbols.start_line, symbols.end_line, symbols.definition_path
      FROM symbols JOIN files ON files.id = symbols.file_id WHERE files.path = ?
    `).all(path.join(tmpDir, 'main.h'));
    expect(declarations).toHaveLength(2);
    expect(declarations).toContainEqual(expect.objectContaining({
      name: 'helper', start_line: 0, end_line: 0, definition_path: path.join(tmpDir, 'main.c'),
    }));
    const calls = context.db.prepare('SELECT COUNT(*) AS count FROM symbol_refs').get() as { count: number };
    expect(calls.count).toBe(1);
    context.db.close();
  });

  it('returns early when scip is null', async () => {
    const stage = new ScipIndexerStage();
    const ctx = makeMinimalContext({ scip: null });
    await stage.execute(ctx, 'build');
    ctx.db.close();
  });

  it('returns early when scip is disabled', async () => {
    const stage = new ScipIndexerStage();
    const ctx = makeMinimalContext({ scip: { enabled: false } as any });
    await stage.execute(ctx, 'build');
    ctx.db.close();
  });

  it('returns early when layer is overlay', async () => {
    const stage = new ScipIndexerStage();
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      layer: 'overlay',
    });
    await stage.execute(ctx, 'build');
    ctx.db.close();
  });

  it('has correct stage name', () => {
    expect(new ScipIndexerStage().name).toBe('scip-indexer');
  });

  it('returns early when loadScipIndexes returns empty', async () => {
    const stage = new ScipIndexerStage();
    loadScipIndexesMock.mockResolvedValue([]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any });
    await stage.execute(ctx, 'build');
    const count = ctx.db.prepare('SELECT count(*) as c FROM files').get() as any;
    expect(count.c).toBe(0);
    ctx.db.close();
  });

  it('returns early when index has zero documents', async () => {
    const stage = new ScipIndexerStage();
    const buf = buildScipIndexBuffer([]);
    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any });
    await stage.execute(ctx, 'build');
    const count = ctx.db.prepare('SELECT count(*) as c FROM files').get() as any;
    expect(count.c).toBe(0);
    ctx.db.close();
  });

  it('records portable C/C++ compilation reproducibility metadata', async () => {
    const sourceCache = new Map<string, string>();
    writeSource('src/main.c', 'int main(void) { return 0; }\n', sourceCache);
    const buffer = buildScipIndexBuffer([{
      relativePath: 'src/main.c',
      language: 'c',
    }]);
    const validation = {
      valid: true,
      status: 'valid' as const,
      totalEntries: 1,
      wellFormedEntries: 1,
      malformedEntries: 0,
      existingFiles: 1,
      missingFiles: 0,
      existingDirectories: 1,
      missingDirectories: 0,
      entriesWithinRoot: 1,
      warnings: [],
    };
    loadScipIndexesMock.mockImplementation(async (...args: any[]) => {
      const diagnostics = args[3];
      diagnostics.cCppByUnit = {
        'c-family:.': {
          compilationDatabase: {
            path: path.join(tmpDir, 'build', 'compile_commands.json'),
            buildSystem: 'cmake',
            preExisting: true,
            generationAttempted: false,
            candidateDiagnostics: [],
            database: {
              path: path.join(tmpDir, 'build', 'compile_commands.json'),
              sha256: 'a'.repeat(64),
              entries: [],
              includePaths: { byFile: new Map(), entries: [] },
              validation,
            },
          },
          indexerCommand: '/opt/tools/scip-clang',
          unitRoot: '.',
        },
      };
      return [buffer];
    });

    const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache });
    await new ScipIndexerStage().execute(ctx, 'build');

    const row = ctx.db.prepare('SELECT value FROM lore_meta WHERE key = ?')
      .get(LORE_META_SCIP_C_CPP_REPRODUCIBILITY) as { value: string };
    const metadata = JSON.parse(row.value);
    expect(metadata).toMatchObject({
      schemaVersion: 1,
      compilationDatabase: {
        path: 'build/compile_commands.json',
        sha256: 'a'.repeat(64),
        status: 'valid',
      },
      indexer: { command: 'scip-clang' },
      coverage: {
        compilationEntries: 1,
        indexedDocuments: 1,
        indexedFiles: 1,
      },
    });
    expect(row.value).not.toContain(tmpDir);
    expect(ctx.compilationDatabasesByUnit?.get('c-family:.')?.database?.path)
      .toBe(path.join(tmpDir, 'build', 'compile_commands.json'));
    ctx.db.close();
  });

  it('processes a single document with definition symbols', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    const sourceCode = 'function greet(name: string): string {\n  return "Hello " + name;\n}\n';
    writeSource('src/main.ts', sourceCode, sourceCache);

    const buf = buildScipIndexBuffer([{
      relativePath: 'src/main.ts',
      language: 'typescript',
      occurrences: [{
        range: [0, 9, 14],
        symbol: 'scip-typescript npm test-pkg 1.0.0 src/main.ts/greet().',
        symbolRoles: SymbolRole.Definition,
        enclosingRange: [0, 0, 2, 1],
      }],
      symbols: [{
        symbol: 'scip-typescript npm test-pkg 1.0.0 src/main.ts/greet().',
        documentation: ['function greet(name: string): string', 'Greets a person'],
        displayName: 'greet',
      }],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
    });
    await stage.execute(ctx, 'build');

    // Verify files table
    const files = ctx.db.prepare('SELECT * FROM files').all() as any[];
    expect(files.length).toBe(1);
    expect(files[0].language).toBe('typescript');
    expect(files[0].path).toContain('src/main.ts');

    // Verify symbols table
    const symbols = ctx.db.prepare('SELECT * FROM symbols').all() as any[];
    expect(symbols.length).toBe(1);
    expect(symbols[0].name).toBe('greet');
    expect(symbols[0].kind).toBe('function');
    expect(symbols[0].start_line).toBe(0);
    expect(symbols[0].end_line).toBe(2);
    expect(symbols[0].doc_comment).toBe('Greets a person');

    // Verify enrichment columns populated inline
    expect(symbols[0].resolved_type_signature).toBe('function greet(name: string): string');
    expect(symbols[0].definition_uri).toContain('src/main.ts');
    expect(symbols[0].definition_path).toContain('src/main.ts');

    // Verify context was updated
    expect(ctx.run.coverage.coveredLanguages).toBeDefined();
    expect(ctx.run.coverage.coveredLanguages!.has('typescript')).toBe(true);
    expect(ctx.run.coverage.sourcedFiles).toBeDefined();
    expect(ctx.run.scope.files.length).toBe(1);

    // Verify refs are inserted inline (no deferred ScipRefStage)
    expect((ctx as any).scipRefData).toBeUndefined();

    ctx.db.close();
  });

  it('processes Import-role occurrences into file_imports', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    const sourceCode = 'import { helper } from "./helper";\nconsole.log(helper());\n';
    writeSource('src/app.ts', sourceCode, sourceCache);

    const buf = buildScipIndexBuffer([{
      relativePath: 'src/app.ts',
      language: 'typescript',
      occurrences: [
        {
          range: [0, 9, 15],
          symbol: 'scip-typescript npm test-pkg 1.0.0 src/helper.ts/helper().',
          symbolRoles: SymbolRole.Import,
        },
      ],
      symbols: [],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
    });
    await stage.execute(ctx, 'build');

    const imports = ctx.db.prepare('SELECT * FROM file_imports').all() as any[];
    expect(imports.length).toBe(1);
    expect(imports[0].raw_import).toBeTruthy();

    ctx.db.close();
  });

  it('processes symbol relationships', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    const sourceCode = [
      'interface Greeter { greet(): void; }',
      'class FriendlyGreeter implements Greeter {',
      '  greet() { console.log("hi"); }',
      '}',
    ].join('\n');
    writeSource('src/greeter.ts', sourceCode, sourceCache);

    const interfaceSymbol = 'scip-typescript npm test-pkg 1.0.0 src/greeter.ts/Greeter#';
    const classSymbol = 'scip-typescript npm test-pkg 1.0.0 src/greeter.ts/FriendlyGreeter#';

    const buf = buildScipIndexBuffer([{
      relativePath: 'src/greeter.ts',
      language: 'typescript',
      occurrences: [
        {
          range: [0, 10, 17],
          symbol: interfaceSymbol,
          symbolRoles: SymbolRole.Definition,
          enclosingRange: [0, 0, 0, 36],
        },
        {
          range: [1, 6, 21],
          symbol: classSymbol,
          symbolRoles: SymbolRole.Definition,
          enclosingRange: [1, 0, 3, 1],
        },
      ],
      symbols: [
        {
          symbol: interfaceSymbol,
          documentation: ['interface Greeter'],
          displayName: 'Greeter',
        },
        {
          symbol: classSymbol,
          documentation: ['class FriendlyGreeter'],
          displayName: 'FriendlyGreeter',
          relationships: [{
            symbol: interfaceSymbol,
            isImplementation: true,
          }],
        },
      ],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
    });
    await stage.execute(ctx, 'build');

    const rels = ctx.db.prepare('SELECT * FROM symbol_relationships').all() as any[];
    expect(rels.length).toBe(1);
    expect(rels[0].target_symbol_name).toBe('Greeter');
    expect(rels[0].relationship_type).toBe('implements');

    ctx.db.close();
  });

  it('handles multiple documents in one index', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    writeSource('src/a.ts', 'export const A = 1;\n', sourceCache);
    writeSource('src/b.ts', 'export const B = 2;\n', sourceCache);

    const buf = buildScipIndexBuffer([
      {
        relativePath: 'src/a.ts',
        language: 'typescript',
        occurrences: [{
          range: [0, 13, 14],
          symbol: 'scip-typescript npm test-pkg 1.0.0 src/a.ts/A.',
          symbolRoles: SymbolRole.Definition,
        }],
        symbols: [{
          symbol: 'scip-typescript npm test-pkg 1.0.0 src/a.ts/A.',
          documentation: ['const A: number'],
          displayName: 'A',
        }],
      },
      {
        relativePath: 'src/b.ts',
        language: 'typescript',
        occurrences: [{
          range: [0, 13, 14],
          symbol: 'scip-typescript npm test-pkg 1.0.0 src/b.ts/B.',
          symbolRoles: SymbolRole.Definition,
        }],
        symbols: [{
          symbol: 'scip-typescript npm test-pkg 1.0.0 src/b.ts/B.',
          documentation: ['const B: number'],
          displayName: 'B',
        }],
      },
    ]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
    });
    await stage.execute(ctx, 'build');

    const fileCount = (ctx.db.prepare('SELECT count(*) as c FROM files').get() as any).c;
    expect(fileCount).toBe(2);
    const symCount = (ctx.db.prepare('SELECT count(*) as c FROM symbols').get() as any).c;
    expect(symCount).toBe(2);
    expect(ctx.run.scope.files.length).toBe(2);

    ctx.db.close();
  });

  it('merges duplicate documents from different compilation configurations', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    writeSource('src/configured.ts', 'export const ALPHA = 1;\nexport const BETA = 2;\n', sourceCache);

    const alpha = 'scip-typescript npm test-pkg 1.0.0 src/configured.ts/ALPHA.';
    const beta = 'scip-typescript npm test-pkg 1.0.0 src/configured.ts/BETA.';
    const buf = buildScipIndexBuffer([
      {
        relativePath: 'src/configured.ts',
        language: 'typescript',
        occurrences: [{ range: [0, 13, 18], symbol: alpha, symbolRoles: SymbolRole.Definition }],
        symbols: [{ symbol: alpha, displayName: 'ALPHA' }],
      },
      {
        relativePath: 'src/configured.ts',
        language: 'typescript',
        occurrences: [{ range: [1, 13, 17], symbol: beta, symbolRoles: SymbolRole.Definition }],
        symbols: [{ symbol: beta, displayName: 'BETA' }],
      },
    ]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache });
    await stage.execute(ctx, 'build');

    const files = ctx.db.prepare('SELECT COUNT(*) AS count FROM files').get() as { count: number };
    const symbols = ctx.db.prepare('SELECT name FROM symbols ORDER BY name').all() as Array<{ name: string }>;
    expect(files.count).toBe(1);
    expect(symbols.map((symbol) => symbol.name)).toEqual(['ALPHA', 'BETA']);

    ctx.db.close();
  });

  it('skips in overlay layer without calling loadScipIndexes', async () => {
    const stage = new ScipIndexerStage();
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      layer: 'overlay',
      changedFiles: ['src/main.ts'],
    });
    await stage.execute(ctx, 'update');
    expect(loadScipIndexesMock).not.toHaveBeenCalled();
    ctx.db.close();
  });

  it('resolves parent_symbol_id from SCIP descriptor chain', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    writeSource('src/cls.ts', 'class Foo {\n  bar() {}\n}\n', sourceCache);

    const classSymbol = 'scip-typescript npm test-pkg 1.0.0 src/cls.ts/Foo#';
    const methodSymbol = 'scip-typescript npm test-pkg 1.0.0 src/cls.ts/Foo#bar().';

    const buf = buildScipIndexBuffer([{
      relativePath: 'src/cls.ts',
      language: 'typescript',
      occurrences: [
        {
          range: [0, 6, 9],
          symbol: classSymbol,
          symbolRoles: SymbolRole.Definition,
          enclosingRange: [0, 0, 2, 1],
        },
        {
          range: [1, 2, 5],
          symbol: methodSymbol,
          symbolRoles: SymbolRole.Definition,
          enclosingRange: [1, 2, 1, 12],
        },
      ],
      symbols: [
        { symbol: classSymbol, documentation: ['class Foo'], displayName: 'Foo' },
        { symbol: methodSymbol, documentation: ['method bar(): void'], displayName: 'bar' },
      ],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
    });
    await stage.execute(ctx, 'build');

    const symbols = ctx.db.prepare('SELECT id, name, parent_symbol_id FROM symbols ORDER BY start_line').all() as any[];
    expect(symbols.length).toBe(2);
    const fooSym = symbols.find((s: any) => s.name === 'Foo');
    const barSym = symbols.find((s: any) => s.name === 'bar');
    expect(fooSym.parent_symbol_id).toBeNull();
    expect(barSym.parent_symbol_id).toBe(fooSym.id);

    ctx.db.close();
  });

  it('skips documents whose files cannot be read', async () => {
    const stage = new ScipIndexerStage();
    const buf = buildScipIndexBuffer([{
      relativePath: 'src/missing.ts',
      language: 'typescript',
      occurrences: [{
        range: [0, 0, 5],
        symbol: 'scip-typescript npm test-pkg 1.0.0 src/missing.ts/x.',
        symbolRoles: SymbolRole.Definition,
      }],
      symbols: [{
        symbol: 'scip-typescript npm test-pkg 1.0.0 src/missing.ts/x.',
        displayName: 'x',
      }],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any });
    await stage.execute(ctx, 'build');
    const count = (ctx.db.prepare('SELECT count(*) as c FROM files').get() as any).c;
    expect(count).toBe(0);
    ctx.db.close();
  });

  it('skips occurrences with local symbols', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    writeSource('src/loc.ts', 'let x = 1;\n', sourceCache);

    const buf = buildScipIndexBuffer([{
      relativePath: 'src/loc.ts',
      language: 'typescript',
      occurrences: [{
        range: [0, 4, 5],
        symbol: 'local 0',
        symbolRoles: SymbolRole.Definition,
      }],
      symbols: [],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
    });
    await stage.execute(ctx, 'build');

    const fileCount = (ctx.db.prepare('SELECT count(*) as c FROM files').get() as any).c;
    expect(fileCount).toBe(1);
    const symCount = (ctx.db.prepare('SELECT count(*) as c FROM symbols').get() as any).c;
    expect(symCount).toBe(0);

    ctx.db.close();
  });

  it('dispose does not throw', async () => {
    const stage = new ScipIndexerStage();
    await expect(stage.dispose()).resolves.toBeUndefined();
  });
});

// ── Inline ref insertion (formerly ScipRefStage) ────────────────────────────

describe('ScipIndexerStage - inline ref insertion', () => {
  it('inserts call refs from SCIP reference occurrences', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();

    const sourceCode = [
      'function caller() {',
      '  callee();',
      '}',
      'function callee() {',
      '  return 42;',
      '}',
    ].join('\n');
    writeSource('src/refs.ts', sourceCode, sourceCache);

    const callerSymbol = 'scip-typescript npm test-pkg 1.0.0 src/refs.ts/caller().';
    const calleeSymbol = 'scip-typescript npm test-pkg 1.0.0 src/refs.ts/callee().';

    const buf = buildScipIndexBuffer([{
      relativePath: 'src/refs.ts',
      language: 'typescript',
      occurrences: [
        {
          range: [0, 9, 15],
          symbol: callerSymbol,
          symbolRoles: SymbolRole.Definition,
          enclosingRange: [0, 0, 2, 1],
        },
        {
          range: [3, 9, 15],
          symbol: calleeSymbol,
          symbolRoles: SymbolRole.Definition,
          enclosingRange: [3, 0, 5, 1],
        },
        {
          range: [1, 2, 8],
          symbol: calleeSymbol,
          symbolRoles: 0,
        },
      ],
      symbols: [
        {
          symbol: callerSymbol,
          documentation: ['function caller(): void'],
          displayName: 'caller',
        },
        {
          symbol: calleeSymbol,
          documentation: ['function callee(): number'],
          displayName: 'callee',
        },
      ],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
    });
    await stage.execute(ctx, 'build');

    const refs = ctx.db.prepare('SELECT * FROM symbol_refs').all() as any[];
    expect(refs.length).toBeGreaterThanOrEqual(1);

    const callRef = refs.find((r: any) => r.callee_name === 'callee' || r.callee_name?.includes('callee'));
    if (callRef) {
      expect(callRef.caller_id).toBeTruthy();
      expect(callRef.resolution_method).toBeTruthy();
    }

    ctx.db.close();
  });

  it('recovers C function spans to attribute calls when scip-clang omits enclosingRange', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    const sourceCode = [
      'int callee(void) {',
      '  return 42;',
      '}',
      '',
      'int caller(void) {',
      '  return callee();',
      '}',
    ].join('\n');
    writeSource('src/calls.c', sourceCode, sourceCache);

    const callee = 'cxx . . $ callee(1111111111111111).';
    const caller = 'cxx . . $ caller(2222222222222222).';
    const buf = buildScipIndexBuffer([{
      relativePath: 'src/calls.c',
      language: 'CPP',
      occurrences: [
        { range: [0, 4, 10], symbol: callee, symbolRoles: SymbolRole.Definition },
        { range: [4, 4, 10], symbol: caller, symbolRoles: SymbolRole.Definition },
        { range: [5, 9, 15], symbol: callee, symbolRoles: 0 },
      ],
      symbols: [
        { symbol: callee, documentation: ['int callee(void)'] },
        { symbol: caller, documentation: ['int caller(void)'] },
      ],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache });
    await stage.execute(ctx, 'build');

    const callerRow = ctx.db.prepare(
      "SELECT s.id, s.start_line, s.end_line, f.language FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name = 'caller'",
    ).get() as { id: number; start_line: number; end_line: number; language: string };
    expect(callerRow).toMatchObject({ start_line: 4, end_line: 6, language: 'c' });

    const ref = ctx.db.prepare(
      "SELECT caller_id, callee_name, resolution_method FROM symbol_refs WHERE callee_name = 'callee'",
    ).get() as { caller_id: number; callee_name: string; resolution_method: string };
    expect(ref).toMatchObject({ caller_id: callerRow.id, callee_name: 'callee', resolution_method: 'scip_definition' });

    ctx.db.close();
  });

  it('recovers a C macro name from a UTF-8 SCIP range containing Unicode prefixes', async () => {
    const sourceCache = new Map<string, string>();
    const prefix = '#define /* é🚀 */ ';
    const source = `${prefix}VALUE 42\n`;
    writeSource('include/macros.h', source, sourceCache);
    const symbol = 'cxx . . $ macros.h:1!';
    const start = Buffer.byteLength(prefix, 'utf8');
    const buf = buildScipIndexBuffer([{
      relativePath: 'include/macros.h',
      language: 'c',
      positionEncoding: PositionEncoding.UTF8CodeUnitOffsetFromLineStart,
      occurrences: [{
        range: [0, start, start + Buffer.byteLength('VALUE', 'utf8')],
        symbol,
        symbolRoles: SymbolRole.Definition,
      }],
      symbols: [{ symbol, displayName: 'macros.h:1', kind: 25 }],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache });
    await new ScipIndexerStage().execute(ctx, 'build');

    const macro = ctx.db.prepare('SELECT name, kind FROM symbols').get();
    expect(macro).toEqual({ name: 'VALUE', kind: 'macro' });
    ctx.db.close();
  });

  it('recovers a C++ constructor span across initializer-list expressions', async () => {
    const sourceCache = new Map<string, string>();
    const source = [
      'Widget::Widget()',
      '  : value_{make_value()},',
      '    callback_([] { return 2; })',
      '{',
      '}',
      '',
      'int make_value() { return 1; }',
    ].join('\n');
    writeSource('src/widget.cpp', source, sourceCache);
    const constructor = 'cxx . . $ Widget#Widget(2222222222222222).';
    const makeValue = 'cxx . . $ make_value(1111111111111111).';
    const buf = buildScipIndexBuffer([{
      relativePath: 'src/widget.cpp',
      language: 'CPP',
      positionEncoding: PositionEncoding.UTF8CodeUnitOffsetFromLineStart,
      occurrences: [
        { range: [0, 8, 14], symbol: constructor, symbolRoles: SymbolRole.Definition },
        { range: [1, 11, 21], symbol: makeValue, symbolRoles: 0 },
        { range: [6, 4, 14], symbol: makeValue, symbolRoles: SymbolRole.Definition },
      ],
      symbols: [
        { symbol: constructor, displayName: 'Widget', kind: 9 },
        { symbol: makeValue, displayName: 'make_value', kind: 17 },
      ],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache });
    await new ScipIndexerStage().execute(ctx, 'build');

    const constructorRow = ctx.db.prepare(
      "SELECT s.id, s.start_line, s.end_line, f.language FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.kind = 'constructor'",
    ).get() as { id: number; start_line: number; end_line: number; language: string };
    expect(constructorRow).toMatchObject({ start_line: 0, end_line: 4, language: 'cpp' });
    expect(ctx.db.prepare("SELECT caller_id FROM symbol_refs WHERE callee_name = 'make_value'").get())
      .toEqual({ caller_id: constructorRow.id });
    ctx.db.close();
  });

  it('uses constant initializers as generic caller containers', async () => {
    const sourceCache = new Map<string, string>();
    const source = 'const result = make();\nfunction make() { return 1; }\n';
    writeSource('src/constant.ts', source, sourceCache);
    const result = 'scip-typescript npm pkg 1.0.0 src/constant.ts/result.';
    const make = 'scip-typescript npm pkg 1.0.0 src/constant.ts/make().';
    const buf = buildScipIndexBuffer([{
      relativePath: 'src/constant.ts',
      language: 'typescript',
      occurrences: [
        {
          range: [0, 6, 12],
          enclosingRange: [0, 0, 22],
          symbol: result,
          symbolRoles: SymbolRole.Definition,
        },
        { range: [0, 15, 19], symbol: make, symbolRoles: 0 },
        {
          range: [1, 9, 13],
          enclosingRange: [1, 0, 1, 29],
          symbol: make,
          symbolRoles: SymbolRole.Definition,
        },
      ],
      symbols: [
        { symbol: result, displayName: 'result', kind: 8 },
        { symbol: make, displayName: 'make', kind: 17 },
      ],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache });
    await new ScipIndexerStage().execute(ctx, 'build');

    const constant = ctx.db.prepare("SELECT id FROM symbols WHERE kind = 'constant'").get() as { id: number };
    expect(ctx.db.prepare("SELECT caller_id FROM symbol_refs WHERE callee_name = 'make'").get())
      .toEqual({ caller_id: constant.id });
    ctx.db.close();
  });

  it('prefers a same-file C definition over its forward declaration', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();
    const source = [
      'static int helper(void);',
      '',
      'static int helper(void) {',
      '  return 1;',
      '}',
    ].join('\n');
    writeSource('src/forward.c', source, sourceCache);
    const symbol = 'cxx . . $ helper(1234567890abcdef).';
    const buf = buildScipIndexBuffer([{
      relativePath: 'src/forward.c',
      language: 'CPP',
      occurrences: [
        { range: [0, 11, 17], symbol, symbolRoles: SymbolRole.Definition | SymbolRole.ForwardDefinition },
        { range: [2, 11, 17], symbol, symbolRoles: SymbolRole.Definition },
      ],
      symbols: [{ symbol, documentation: ['static int helper(void)'] }],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache });
    await stage.execute(ctx, 'build');

    const row = ctx.db.prepare("SELECT start_line, end_line FROM symbols WHERE name = 'helper'").get();
    expect(row).toEqual({ start_line: 2, end_line: 4 });
    ctx.db.close();
  });

  it('inserts type refs from SCIP type reference occurrences', async () => {
    const stage = new ScipIndexerStage();
    const sourceCache = new Map<string, string>();

    const sourceCode = [
      'class MyType {}',
      'function use(x: MyType) {',
      '  return x;',
      '}',
    ].join('\n');
    writeSource('src/types.ts', sourceCode, sourceCache);

    const typeSymbol = 'scip-typescript npm test-pkg 1.0.0 src/types.ts/MyType#';
    const funcSymbol = 'scip-typescript npm test-pkg 1.0.0 src/types.ts/use().';

    const buf = buildScipIndexBuffer([{
      relativePath: 'src/types.ts',
      language: 'typescript',
      occurrences: [
        {
          range: [0, 6, 12],
          symbol: typeSymbol,
          symbolRoles: SymbolRole.Definition,
          enclosingRange: [0, 0, 0, 15],
        },
        {
          range: [1, 9, 12],
          symbol: funcSymbol,
          symbolRoles: SymbolRole.Definition,
          enclosingRange: [1, 0, 3, 1],
        },
        {
          range: [1, 16, 22],
          symbol: typeSymbol,
          symbolRoles: 0,
        },
      ],
      symbols: [
        { symbol: typeSymbol, documentation: ['class MyType'], displayName: 'MyType' },
        { symbol: funcSymbol, documentation: ['function use(x: MyType): MyType'], displayName: 'use' },
      ],
    }]);

    loadScipIndexesMock.mockResolvedValue([buf]);
    const ctx = makeMinimalContext({
      scip: { enabled: true } as any,
      sourceCache,
    });
    await stage.execute(ctx, 'build');

    const typeRefs = ctx.db.prepare('SELECT * FROM type_refs').all() as any[];
    expect(typeRefs.length).toBeGreaterThanOrEqual(1);
    const myTypeRef = typeRefs.find((r: any) => r.type_name === 'MyType');
    if (myTypeRef) {
      expect(myTypeRef.type_name_bare).toBe('MyType');
    }

    ctx.db.close();
  });
});

// ── createLoreScipTsconfig ──────────────────────────────────────────────────

describe('createLoreScipTsconfig', () => {
  it('returns null for missing or malformed tsconfig and strips emit options when valid', () => {
    const outDir = fs.mkdtempSync(path.join(tmpDir, 'out-'));
    expect(createLoreScipTsconfig(path.join(os.tmpdir(), 'nonexistent-' + Date.now()), tmpDir, outDir, false)).toBeNull();

    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), 'not json!!!');
    expect(createLoreScipTsconfig(tmpDir, tmpDir, outDir, false)).toBeNull();

    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), JSON.stringify({}));
    const minimal = createLoreScipTsconfig(tmpDir, tmpDir, outDir, false);
    expect(minimal).not.toBeNull();
    expect(JSON.parse(fs.readFileSync(minimal!, 'utf8')).compilerOptions).toBeDefined();
    fs.unlinkSync(minimal!);

    fs.writeFileSync(path.join(tmpDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, outDir: './dist', rootDir: './src', declaration: true, target: 'es2020' },
      exclude: ['node_modules', 'dist'],
    }));
    const generatedPath = createLoreScipTsconfig(tmpDir, tmpDir, outDir, false)!;
    const generated = JSON.parse(fs.readFileSync(generatedPath, 'utf8'));
    expect(generated.compilerOptions).toMatchObject({ strict: true, target: 'es2020' });
    expect(generated.compilerOptions.outDir).toBeUndefined();
    expect(generated.compilerOptions.rootDir).toBeUndefined();
    expect(generated.compilerOptions.declaration).toBeUndefined();
    expect(generated.include).toBeDefined();
    expect(generated.exclude).toBeDefined();
    fs.unlinkSync(generatedPath);
  });
});

// ── Pure utility function tests ─────────────────────────────────────────────

describe('SCIP pure helpers', () => {
  it('buildInternalPrefixes and isExternalSymbol classify internal, external, and local symbols', () => {
    expect(buildInternalPrefixes([]).size).toBe(0);
    expect(buildInternalPrefixes([{ documents: [{ symbols: [{ symbol: 'local 0' }] }] }]).size).toBe(0);

    const prefixes = buildInternalPrefixes([{
      documents: [{ symbols: [{ symbol: 'scip-typescript npm test-pkg 1.0.0 src/foo.ts/Foo#' }] }],
    }]);
    expect([...prefixes]).toEqual(['scip-typescript npm test-pkg 1.0.0']);
    expect(isExternalSymbol('scip-typescript npm test-pkg 1.0.0 src/a.ts/x.', prefixes)).toBe(false);
    expect(isExternalSymbol('scip-typescript npm @types/node 20.0.0 fs/readFile().', prefixes)).toBe(true);
    expect(isExternalSymbol('anything', new Set())).toBe(false);
  });

  it('buildSymbolDefinitionMap records only non-local definitions', () => {
    const map = buildSymbolDefinitionMap([{
      documents: [{
        relativePath: 'src/main.ts',
        occurrences: [
          { symbolRoles: SymbolRole.Definition, symbol: 'ts . main . Foo#', range: [10, 5, 10, 8] },
          { symbolRoles: SymbolRole.Definition, symbol: 'local 0', range: [0, 0, 5] },
          { symbolRoles: 0, symbol: 'ts . main . Bar#', range: [20, 0, 20, 3] },
        ],
      }],
    }], '/project');
    expect(map.size).toBe(1);
    expect(map.get('ts . main . Foo#')).toMatchObject({
      filePath: path.resolve('/project', 'src/main.ts'),
      line: 10,
    });
  });

  it('buildContainmentIndex and findContainingSymbol resolve narrowest enclosing span', () => {
    const index = buildContainmentIndex([
      { id: 1, file_id: 100, start_line: 0, end_line: 10 },
      { id: 2, file_id: 100, start_line: 5, end_line: 8 },
      { id: 3, file_id: 200, start_line: 0, end_line: 20 },
    ]);
    expect(index.size).toBe(2);
    expect(index.get(100)!.length).toBe(2);
    expect(findContainingSymbol(index, 100, 6)).toBe(2);
    expect(findContainingSymbol(index, 100, 20)).toBeNull();
    expect(findContainingSymbol(index, 999, 0)).toBeNull();
  });
});

// ── Additional coverage tests ───────────────────────────────────────────────

describe('ScipIndexerStage - additional branches', () => {
  it('stages new generation without deleting prior generation until promotion', async () => {
    const sourceCache = new Map<string, string>();
    const sourceCode = 'const x = 1;\n';
    const absPath = writeSource('src/existing.ts', sourceCode, sourceCache);
    const ctx = makeMinimalContext({ scip: { enabled: true } as any, sourceCache });

    ctx.db.prepare(
      'INSERT INTO files (path, branch, language, size_bytes, last_hash, source, layer, generation) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(absPath, 'main', 'typescript', 10, 'oldhash', sourceCode, 'baseline', 0);
    const { id: fileId } = ctx.db.prepare('SELECT id FROM files WHERE path = ?').get(absPath) as { id: number };
    ctx.db.prepare(
      'INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(fileId, 'oldSym', 'function', 0, 0, 'baseline', 0);

    loadScipIndexesMock.mockResolvedValue([buildScipIndexBuffer([{
      relativePath: 'src/existing.ts',
      language: 'typescript',
      occurrences: [{ range: [0, 6, 7], symbol: 'scip-typescript npm test-pkg 1.0.0 src/existing.ts/x.', symbolRoles: SymbolRole.Definition }],
      symbols: [{ symbol: 'scip-typescript npm test-pkg 1.0.0 src/existing.ts/x.', displayName: 'x' }],
    }])]);
    installStagingEffectiveViews(ctx.db, ctx.run.branch, ctx.run.generation);
    await new ScipIndexerStage().execute(ctx, 'build');

    const syms = ctx.db.prepare('SELECT name FROM symbols').all() as Array<{ name: string }>;
    expect(syms.map((s) => s.name)).toEqual(expect.arrayContaining(['x', 'oldSym']));
    const effective = ctx.db.prepare('SELECT name FROM effective_symbols').all() as Array<{ name: string }>;
    expect(effective.map((s) => s.name)).toEqual(['x']);
  });

  it.each<[string, number[] | undefined]>([
    ['3-element enclosingRange', [0, 0, 12]],
    ['missing enclosingRange', undefined],
  ])('handles %s', async (_label, enclosingRange) => {
    const sym = 'scip-typescript npm test-pkg 1.0.0 src/enc.ts/x.';
    const ctx = await runScipBuild(
      { 'src/enc.ts': 'const x = 1;\n' },
      [{
        relativePath: 'src/enc.ts',
        language: 'typescript',
        occurrences: [{ range: [0, 6, 7], symbol: sym, symbolRoles: SymbolRole.Definition, ...(enclosingRange ? { enclosingRange } : {}) }],
        symbols: [{ symbol: sym, displayName: 'x' }],
      }],
    );
    expect(ctx.db.prepare('SELECT start_line, end_line FROM symbols').get()).toEqual({ start_line: 0, end_line: 0 });
  });

  it('persists package import metadata and deduplicates duplicate imports', async () => {
    const helperSymbol = 'scip-typescript npm test-pkg 1.0.0 src/helper.ts/helper().';
    const ctx = await runScipBuild(
      {
        'src/helper.ts': 'export function helper() { return 1; }\n',
        'src/app.ts': 'import { helper } from "./helper";\nconsole.log(helper());\n',
      },
      [
        {
          relativePath: 'src/helper.ts', language: 'typescript',
          occurrences: [{ range: [0, 16, 22], symbol: helperSymbol, symbolRoles: SymbolRole.Definition }],
          symbols: [{ symbol: helperSymbol, displayName: 'helper' }],
        },
        {
          relativePath: 'src/app.ts', language: 'typescript',
          occurrences: [
            { range: [0, 9, 15], symbol: helperSymbol, symbolRoles: SymbolRole.Import },
            { range: [0, 9, 15], symbol: helperSymbol, symbolRoles: SymbolRole.Import },
            { range: [1, 0, 7], symbol: 'scip-typescript npm @types/node 20.0.0 console.', symbolRoles: SymbolRole.Import },
          ],
          symbols: [],
        },
      ],
    );
    const imports = ctx.db.prepare(
      `SELECT raw_import, resolved_id FROM file_imports WHERE file_id = (SELECT id FROM files WHERE path LIKE '%app.ts')`,
    ).all() as Array<{ raw_import: string; resolved_id: number | null }>;
    expect(imports).toHaveLength(2);
    expect(imports.every((i) => i.raw_import.length > 0)).toBe(true);
  });

  it.each<[string, string, string, string, string, { isImplementation?: boolean; isTypeDefinition?: boolean; isDefinition?: boolean }, string]>([
    ['extends (class target)', 'class Base {}\nclass Child extends Base {}\n', 'scip-typescript npm test-pkg 1.0.0 src/r.ts/Base#', 'class Base', 'scip-typescript npm test-pkg 1.0.0 src/r.ts/Child#', { isImplementation: true }, 'extends'],
    ['implements (interface target)', 'interface I {}\nclass C implements I {}\n', 'scip-typescript npm test-pkg 1.0.0 src/r.ts/I#', 'interface I', 'scip-typescript npm test-pkg 1.0.0 src/r.ts/C#', { isImplementation: true }, 'implements'],
    ['type_definition', 'type Alias = string;\nconst x: Alias = "a";\n', 'scip-typescript npm test-pkg 1.0.0 src/r.ts/Alias#', 'type Alias', 'scip-typescript npm test-pkg 1.0.0 src/r.ts/x.', { isTypeDefinition: true }, 'type_definition'],
    ['defines', 'module M {}\n', 'scip-typescript npm test-pkg 1.0.0 src/r.ts/M.', 'module M', 'scip-typescript npm test-pkg 1.0.0 src/r.ts/M.inner.', { isDefinition: true }, 'defines'],
  ])('classifies relationship: %s', async (_label, source, targetSym, targetDoc, sourceSym, relFlags, expectedType) => {
    const ctx = await runScipBuild(
      { 'src/r.ts': source },
      [{
        relativePath: 'src/r.ts',
        language: 'typescript',
        occurrences: [
          { range: [0, 6, 10], symbol: targetSym, symbolRoles: SymbolRole.Definition },
          { range: [1, 6, 11], symbol: sourceSym, symbolRoles: SymbolRole.Definition },
        ],
        symbols: [
          { symbol: targetSym, documentation: [targetDoc], displayName: 'Target' },
          { symbol: sourceSym, documentation: ['class Src'], displayName: 'Src', relationships: [{ symbol: targetSym, ...relFlags }] },
        ],
      }],
    );
    const rels = ctx.db.prepare('SELECT relationship_type, target_symbol_id, resolution_method FROM symbol_relationships').all() as Array<{
      relationship_type: string; target_symbol_id: number | null; resolution_method: string;
    }>;
    expect(rels).toHaveLength(1);
    expect(rels[0]!.relationship_type).toBe(expectedType);
    if (expectedType === 'implements') {
      expect(rels[0]!.target_symbol_id).toBeTruthy();
      expect(rels[0]!.resolution_method).toBe('scip_definition');
    }
  });
});

describe('ScipIndexerStage - inline ref additional branches', () => {
  it('handles external calls, type refs, receiver calls, top-level no-caller skips, and term skips', async () => {
    const fooSym = 'scip-typescript npm test-pkg 1.0.0 src/all.ts/Foo#';
    const barSym = 'scip-typescript npm test-pkg 1.0.0 src/all.ts/Foo#bar().';
    const callerSym = 'scip-typescript npm test-pkg 1.0.0 src/all.ts/caller().';
    const valSym = 'scip-typescript npm test-pkg 1.0.0 src/all.ts/val.';
    const extLogSym = 'scip-typescript npm @types/node 20.0.0 console/log().';

    const ctx = await runScipBuild(
      {
        'src/all.ts': 'class Foo { bar() {} }\nconst val = 1;\nfunction caller(x: Foo) { x.bar(); console.log(val); }\nconsole.log(0);\n',
      },
      [{
        relativePath: 'src/all.ts',
        language: 'typescript',
        occurrences: [
          { range: [0, 6, 9], symbol: fooSym, symbolRoles: SymbolRole.Definition, enclosingRange: [0, 0, 0, 22] },
          { range: [0, 12, 15], symbol: barSym, symbolRoles: SymbolRole.Definition, enclosingRange: [0, 12, 0, 20] },
          { range: [1, 6, 9], symbol: valSym, symbolRoles: SymbolRole.Definition },
          { range: [2, 9, 15], symbol: callerSym, symbolRoles: SymbolRole.Definition, enclosingRange: [2, 0, 2, 54] },
          { range: [2, 19, 22], symbol: fooSym, symbolRoles: 0 },
          { range: [2, 28, 31], symbol: barSym, symbolRoles: 0 },
          { range: [2, 43, 46], symbol: extLogSym, symbolRoles: 0 },
          { range: [2, 47, 50], symbol: valSym, symbolRoles: 0 },
          { range: [3, 8, 11], symbol: extLogSym, symbolRoles: 0 },
        ],
        symbols: [
          { symbol: fooSym, documentation: ['class Foo'], displayName: 'Foo' },
          { symbol: barSym, documentation: ['method bar(): void'], displayName: 'bar' },
          { symbol: valSym, documentation: ['const val: number'], displayName: 'val' },
          { symbol: callerSym, documentation: ['function caller(x: Foo): void'], displayName: 'caller' },
        ],
      }],
    );

    const callRefs = ctx.db.prepare('SELECT callee_name, resolution_method FROM symbol_refs').all() as Array<{ callee_name: string; resolution_method: string }>;
    expect(callRefs).toContainEqual(expect.objectContaining({ callee_name: 'bar', resolution_method: 'scip_definition' }));
    expect(callRefs).toContainEqual(expect.objectContaining({ resolution_method: 'external_definition' }));
    expect(callRefs.some((r) => r.callee_name === 'val')).toBe(false);
    expect(callRefs).toHaveLength(2);
    const typeRefs = ctx.db.prepare('SELECT type_name FROM type_refs').all() as Array<{ type_name: string }>;
    expect(typeRefs).toContainEqual({ type_name: 'Foo' });
  });
});

// ── Forward-declaration → definition directionality ─────────────────────────

describe('ScipIndexerStage - forward declaration directionality', () => {
  it.each([
    ['header before impl', false],
    ['impl before header', true],
  ])('resolves forward declarations and calls to implementation (%s)', async (_label, implFirst) => {
    const funcSym = 'scip-clang pkg include/buf.h/buffer_create().';
    const runSym = 'scip-clang pkg src/main.c/run().';
    const headerDoc: DocumentInit = {
      relativePath: 'include/buf.h', language: 'c',
      occurrences: [{ range: [0, 4, 17], symbol: funcSym, symbolRoles: SymbolRole.Definition | SymbolRole.ForwardDefinition, enclosingRange: [0, 0, 0, 31] }],
      symbols: [{ symbol: funcSym, documentation: ['int buffer_create(int capacity)'], displayName: 'buffer_create' }],
    };
    const implDoc: DocumentInit = {
      relativePath: 'src/buf.c', language: 'c',
      occurrences: [{ range: [0, 4, 17], symbol: funcSym, symbolRoles: SymbolRole.Definition, enclosingRange: [0, 0, 2, 1] }],
      symbols: [{ symbol: funcSym, documentation: ['int buffer_create(int capacity)'], displayName: 'buffer_create' }],
    };
    const callerDoc: DocumentInit = {
      relativePath: 'src/main.c', language: 'c',
      occurrences: [
        { range: [0, 5, 8], symbol: runSym, symbolRoles: SymbolRole.Definition, enclosingRange: [0, 0, 0, 35] },
        { range: [0, 17, 30], symbol: funcSym, symbolRoles: 0 },
      ],
      symbols: [{ symbol: runSym, documentation: ['void run(void)'], displayName: 'run' }],
    };

    const ctx = await runScipBuild(
      {
        'include/buf.h': 'int buffer_create(int capacity);\n',
        'src/buf.c': 'int buffer_create(int capacity) {\n  return capacity > 0;\n}\n',
        'src/main.c': 'void run(void) { buffer_create(42); }\n',
      },
      implFirst ? [implDoc, headerDoc, callerDoc] : [headerDoc, implDoc, callerDoc],
    );

    const implAbs = path.resolve(tmpDir, 'src/buf.c');
    const symbols = ctx.db.prepare(
      "SELECT s.definition_path, f.path as file_path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name = 'buffer_create'",
    ).all() as Array<{ definition_path: string; file_path: string }>;
    expect(symbols).toHaveLength(2);
    expect(symbols.every((s) => s.definition_path === implAbs)).toBe(true);

    const resolvedCallee = ctx.db.prepare(
      `SELECT f.path, sr.definition_path FROM symbol_refs sr JOIN symbols callee ON callee.id = sr.callee_id JOIN files f ON f.id = callee.file_id WHERE sr.callee_name = 'buffer_create'`,
    ).get() as { path: string; definition_path: string };
    expect(resolvedCallee).toEqual({ path: implAbs, definition_path: implAbs });
  });

  it('forward declaration without implementation retains self-referential definition_path', async () => {
    const funcSym = 'scip-clang pkg include/api.h/unimplemented_func().';
    const ctx = await runScipBuild(
      { 'include/api.h': 'void unimplemented_func(void);\n' },
      [{
        relativePath: 'include/api.h', language: 'c',
        occurrences: [{ range: [0, 5, 24], symbol: funcSym, symbolRoles: SymbolRole.Definition | SymbolRole.ForwardDefinition, enclosingRange: [0, 0, 0, 30] }],
        symbols: [{ symbol: funcSym, documentation: ['void unimplemented_func(void)'], displayName: 'unimplemented_func' }],
      }],
    );
    const sym = ctx.db.prepare("SELECT definition_path FROM symbols WHERE name = 'unimplemented_func'").get() as { definition_path: string };
    expect(sym.definition_path).toBe(path.resolve(tmpDir, 'include/api.h'));
  });
});

// ── Macro name recovery ─────────────────────────────────────────────────────

describe('ScipIndexerStage - macro name recovery', () => {
  it('recovers real macro names from #define directives and uses them on call edges', async () => {
    const header = ['#ifndef MY_HEADER_H', '#define MY_HEADER_H', '#define MAX_BUFFER_SIZE 1024', '#define SQUARE(x) ((x) * (x))', '#endif'].join('\n');
    const cSrc = ['#define CHECK(value) ((value) != 0)', 'int run(void) {', '  return CHECK(1);', '}'].join('\n');
    const guardSym = 'cxx . . $ `include/config.h:2:9`!';
    const maxBufSym = 'cxx . . $ `include/config.h:3:9`!';
    const squareSym = 'cxx . . $ `include/config.h:4:9`!';
    const checkSym = 'cxx . . $ `src/check.c:1:9`!';
    const runSym = 'cxx . . $ run(1234567890abcdef).';

    const ctx = await runScipBuild(
      { 'include/config.h': header, 'src/check.c': cSrc },
      [
        {
          relativePath: 'include/config.h', language: 'c',
          occurrences: [
            { range: [1, 8, 19], symbol: guardSym, symbolRoles: SymbolRole.Definition },
            { range: [2, 8, 23], symbol: maxBufSym, symbolRoles: SymbolRole.Definition },
            { range: [3, 8, 14], symbol: squareSym, symbolRoles: SymbolRole.Definition },
          ],
          symbols: [
            { symbol: guardSym, documentation: ['No documentation available.'] },
            { symbol: maxBufSym, documentation: ['No documentation available.'] },
            { symbol: squareSym, documentation: ['No documentation available.'] },
          ],
        },
        {
          relativePath: 'src/check.c', language: 'CPP',
          occurrences: [
            { range: [0, 8, 13], symbol: checkSym, symbolRoles: SymbolRole.Definition },
            { range: [1, 4, 7], symbol: runSym, symbolRoles: SymbolRole.Definition },
            { range: [2, 9, 14], symbol: checkSym, symbolRoles: 0, syntaxKind: 17 },
          ],
          symbols: [
            { symbol: checkSym, documentation: ['No documentation available.'] },
            { symbol: runSym, documentation: ['int run(void)'] },
          ],
        },
      ],
    );

    const macros = ctx.db.prepare("SELECT name, kind FROM symbols WHERE kind = 'macro'").all() as Array<{ name: string; kind: string }>;
    expect(macros.map((m) => m.name)).toEqual(expect.arrayContaining(['MY_HEADER_H', 'MAX_BUFFER_SIZE', 'SQUARE', 'CHECK']));

    const ref = ctx.db.prepare(
      "SELECT sr.callee_name, sr.callee_id, s.name AS target_name FROM symbol_refs sr LEFT JOIN symbols s ON s.id = sr.callee_id WHERE sr.callee_name = 'CHECK'",
    ).get() as { callee_name: string; callee_id: number; target_name: string };
    expect(ref).toMatchObject({ callee_name: 'CHECK', target_name: 'CHECK' });
    expect(ref.callee_id).toBeGreaterThan(0);
  });
});
