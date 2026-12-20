import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FactBatch, FileKey, IndexStage, LspProvider, ProviderInput, RepoPath, ScipProvider, SourceReader, StageContext,
} from '../../src/services/contracts.js';
import { resolveIndexExecutionPolicy } from '../../src/execution-policy.js';
import { DefaultScipProvider } from '../../src/indexer/providers/scip.js';
import { DefaultLspProvider } from '../../src/indexer/providers/lsp.js';
import type { LspStructuralReader } from '../../src/indexer/providers/lsp-state.js';
import { ScipIndexerStage } from '../../src/indexer/stages/scip-indexer.js';
import { LspExtractionStage } from '../../src/indexer/stages/lsp-extraction.js';
import { DEFAULT_STAGE_ORDER, IndexPipeline } from '../../src/indexer/pipeline.js';
import { testPipelineContext } from '../helpers/pipeline-context.js';
import { effectiveLspSettings } from '../helpers/effective-settings.js';
import { buildScipIndexBuffer, SymbolRole } from '../helpers/scipFixture.js';
import type { LspEnrichmentCoordinator } from '../../src/lsp/enrichment.js';
import { openDb, type Database } from '../../src/db/schema.js';

const root = process.cwd();
const repoPath = (input: string): RepoPath => {
  const relative = input.startsWith(`${root}/`) ? input.slice(root.length + 1) : input;
  if (relative.startsWith('../') || relative.startsWith('/')) throw new Error('outside workspace');
  return relative as RepoPath;
};
const file = (name: string, language = 'typescript') => ({
  path: `${root}/${name}`, absolutePath: `${root}/${name}`, language,
  key: { branch: 'main', path: repoPath(name) } satisfies FileKey,
});
const sourceReader = (entries: Record<string, string>): SourceReader => ({
  get(key) {
    const source = entries[key.path];
    return source === undefined ? undefined : { key, source, hash: 'fixture', sizeBytes: Buffer.byteLength(source) };
  },
});
const input = (files = [file('app.ts')], sources = sourceReader({ 'app.ts': 'function main() {}' })): ProviderInput => ({
  run: { id: 'run', mode: 'build', layer: 'baseline', branch: 'main', generation: 1 },
  workspace: { rootDir: root, branch: 'main', files, units: { units: [], fileToUnit: new Map(), unitById: new Map() } },
  files, sources, control: Object.freeze({ checkpoint() {} }), execution: resolveIndexExecutionPolicy(), repoPath,
});

describe('structural provider ports', () => {
  let db: Database.Database;
  beforeEach(() => { db = openDb(':memory:'); });
  afterEach(() => { db.close(); });

  it('interprets SCIP buffers into facts without a database or writable imports', async () => {
    const source = 'function main() { return 1; }';
    const buffer = buildScipIndexBuffer([{
      relativePath: 'app.ts', language: 'typescript',
      occurrences: [{ symbol: 'scip npm fixture 1 main().', symbolRoles: SymbolRole.Definition,
        range: [0, 9, 13], enclosingRange: [0, 0, 0, source.length] }],
      symbols: [{ symbol: 'scip npm fixture 1 main().', displayName: 'main' }],
    }]);
    const provider = new DefaultScipProvider({
      settings: { enabled: true } as any,
      loadIndexes: async (_settings, _root, _io, diagnostics) => {
        diagnostics!.indexers = [{ source: 'command', indexer: 'fixture', languages: ['typescript'],
          status: 'succeeded', attempted: true, bufferIndex: 0 }];
        return [buffer];
      },
    });
    const batch = await provider.baseline(input(undefined, sourceReader({ 'app.ts': source })));
    expect(batch.facts.files?.[0]).toMatchObject({ file: { branch: 'main', path: 'app.ts' }, source, sizeBytes: source.length });
    expect(batch.facts.symbols?.[0]).toMatchObject({
      key: { kind: 'provider', provider: 'scip', id: 'scip npm fixture 1 main().', file: { path: 'app.ts' } },
      name: 'main', kind: 'function',
    });
    expect(batch.diagnostics).toEqual([expect.objectContaining({ provider: 'scip', indexer: 'fixture', status: 'succeeded' })]);
    expect(batch.sourcedFiles).toEqual([{ branch: 'main', path: 'app.ts' }]);
  });

  it('uses typed LSP state, sources and process pooling without SQLite', async () => {
    const target = file('app.ts');
    const reader: LspStructuralReader = {
      file: key => ({ key, language: 'typescript', symbols: [] }),
      targets: () => [],
      findCallee: () => undefined,
    };
    const coordinator = {
      getServerGroupKey: (language: string) => language,
      start: vi.fn(async () => {}),
      documentSymbol: vi.fn(async () => [{
        name: 'main', kind: 12, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 18 } },
        selectionRange: { start: { line: 0, character: 9 }, end: { line: 0, character: 13 } }, children: [],
      }]),
      outgoingCalls: vi.fn(async () => []),
      enrich: vi.fn(async () => []),
      disposeUnitServer: vi.fn(async () => {}),
      dispose: vi.fn(async () => {}),
      getDiagnostics: () => [],
    } as unknown as LspEnrichmentCoordinator;
    const provider = new DefaultLspProvider({
      settings: effectiveLspSettings(), reader, coordinatorFactory: () => coordinator,
    });
    const batch = await provider.extract({ ...input([target]), mode: 'baseline' });
    expect(batch.facts.symbols).toEqual([expect.objectContaining({
      key: { kind: 'provider', provider: 'lsp', file: target.key, id: expect.stringContaining('main') },
      name: 'main', kind: 'function',
    })]);
    expect(coordinator.start).toHaveBeenCalledOnce();
    expect(coordinator.disposeUnitServer).toHaveBeenCalledOnce();
    expect(coordinator.dispose).toHaveBeenCalledOnce();
  });

  it('injects custom providers and in-memory facts into legacy stages without running SCIP on overlays', async () => {
    const facts: FactBatch[] = [];
    const provenance = vi.fn();
    const scip: ScipProvider = { id: 'custom-scip', baseline: vi.fn(async () => ({
      facts: { symbols: [] }, diagnostics: [{ provider: 'custom', indexer: 'fixture', status: 'succeeded' as const, attempted: true }],
    })) };
    const lsp: LspProvider = { id: 'custom-lsp', extract: vi.fn(async () => ({
      facts: { symbols: [] }, diagnostics: [],
    })), enrich: vi.fn(async () => ({ facts: {}, diagnostics: [] })) };
    const context = testPipelineContext({
      db, dbPath: ':memory:', walkerConfig: { rootDir: root }, lsp: null, scip: null,
      embedder: null, log: { indexing() {}, warn() {}, error() {} } as any, history: false, sourceCache: new Map(),
      stagePorts: { facts: { apply: batch => facts.push(batch), removeFile() {}, reconcileTargets: () => ({
        symbolRefsRequeued: 0, typeRefsRequeued: 0, relationshipsRequeued: 0, symbolRefsInvalidated: 0,
        typeRefsInvalidated: 0, relationshipsInvalidated: 0, importsRemapped: 0, importsInvalidated: 0,
      }) }, provenance: { record: provenance, metadata() {} } },
    }, { walkedFiles: [], projectUnits: { units: [], fileToUnit: new Map(), unitById: new Map() } });
    await new ScipIndexerStage(scip).execute(context, 'build');
    expect(scip.baseline).toHaveBeenCalledOnce();
    expect(provenance).toHaveBeenCalledWith(expect.objectContaining({ provider: 'custom' }));
    await new LspExtractionStage(lsp).execute(context, 'build');
    expect(lsp.extract).toHaveBeenCalledWith(expect.objectContaining({ mode: 'baseline' }));
    const overlay = testPipelineContext({
      db, dbPath: ':memory:', walkerConfig: { rootDir: root }, lsp: null, scip: null,
      embedder: null, log: { indexing() {}, warn() {}, error() {} } as any, history: false, sourceCache: new Map(),
    }, { layer: 'overlay', generation: 0 });
    await new ScipIndexerStage(scip).execute(overlay, 'update');
    expect(scip.baseline).toHaveBeenCalledOnce();
    expect(facts).toEqual([]);
  });

  it('applies overlay facts and reconciles targets before downstream resolution', async () => {
    const reconcile = vi.fn(() => ({
      symbolRefsRequeued: 1, typeRefsRequeued: 0, relationshipsRequeued: 0, symbolRefsInvalidated: 0,
      typeRefsInvalidated: 0, relationshipsInvalidated: 0, importsRemapped: 0, importsInvalidated: 0,
    }));
    const apply = vi.fn();
    const context = testPipelineContext({
      db, dbPath: ':memory:', walkerConfig: { rootDir: root }, lsp: null, scip: null,
      embedder: null, log: { indexing() {}, warn() {}, error() {} } as any, history: false, sourceCache: new Map(),
      stagePorts: { facts: { apply, removeFile() {}, reconcileTargets: reconcile } },
    }, { layer: 'overlay', generation: 0, files: [file('app.ts')] });
    const provider: LspProvider = {
      id: 'custom', extract: async () => ({ facts: { symbols: [{
        key: { kind: 'provider', provider: 'custom', id: 'main', file: file('app.ts').key },
        name: 'main', kind: 'function', startLine: 0, endLine: 0,
      }] }, diagnostics: [] }), enrich: async () => ({ facts: {}, diagnostics: [] }),
    };
    await new LspExtractionStage(provider).execute(context, 'update');
    expect(apply).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledOnce();
  });
});

describe('typed scheduler', () => {
  const context = (): StageContext => ({
    run: input().run, scope: { files: [] }, coverage: {
      sourcedFiles: new Set(), sourcedFilesKnown: false, coveredLanguages: new Set(), enrichedFiles: new Set(),
    }, control: { checkpoint() {} }, workspace: {
      rootDir: root, snapshot: async () => input().workspace, repoPath, compilationDatabase: async () => ({ database: null, candidates: [] }),
    }, sources: sourceReader({}), facts: { apply() {}, removeFile() {}, reconcileTargets: () => ({
      symbolRefsRequeued: 0, typeRefsRequeued: 0, relationshipsRequeued: 0, symbolRefsInvalidated: 0,
      typeRefsInvalidated: 0, relationshipsInvalidated: 0, importsRemapped: 0, importsInvalidated: 0,
    }) }, provenance: { record() {}, metadata() {} }, log: { indexing() {}, warn() {}, error() {} } as any,
  });

  it('validates dependencies and disjoint writes before running', () => {
    const read: IndexStage = { name: 'read', reads: ['symbols'], execute: async () => {} };
    const write: IndexStage = { name: 'write', writes: ['symbols'], execute: async () => {} };
    expect(() => new IndexPipeline({ entries: [read, write] })).toThrow('must precede');
    expect(() => new IndexPipeline({ entries: [[write, { ...write, name: 'other' }]] })).toThrow('write symbols');
    expect(() => new IndexPipeline({ entries: [write, read] })).not.toThrow();
    expect(DEFAULT_STAGE_ORDER).toEqual([
      'scip-indexer', 'file-discovery', 'lsp-extraction', 'import-resolution',
      ['lsp-enrichment', 'git-history'], 'symbol-resolution', 'reverse-deps', 'metrics', 'embedding', 'fts-refresh',
    ]);
  });

  it('provides an immutable shared control to each parallel group and reports typed disposal failures', async () => {
    const controls: StageContext['control'][] = [];
    const stage = (name: string): IndexStage => ({
      name, execute: async ctx => { controls.push(ctx.control); },
      dispose: name === 'bad' ? async () => { throw new Error('cleanup failed'); } : undefined,
    });
    const pipeline = new IndexPipeline({ entries: [[stage('a'), stage('bad')]] });
    await expect(pipeline.run(context())).rejects.toThrow('Pipeline cleanup failed');
    expect(controls).toHaveLength(2);
    expect(controls[0]).toBe(controls[1]);
    expect(Object.isFrozen(controls[0])).toBe(true);
    expect(pipeline.cleanupErrors).toEqual([{ stage: 'bad', error: expect.any(Error) }]);
  });
});
