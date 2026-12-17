import * as fs from 'node:fs';
import { testPipelineContext, type TestPipelineOverrides } from '../helpers/pipeline-context.js';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Database } from '../../src/db/schema.js';
import { beginIndexRun } from '../../src/db/index-runs.js';
import {
  discoverProjectUnits,
  persistProjectUnits,
  type ProjectUnit,
} from '../../src/discovery/units.js';
import {
  LspEnrichmentCoordinator,
  type LspClientFactory,
  type LspServerRunDiagnostic,
} from '../../src/lsp/enrichment.js';
import type { LspClientOptions, LspServerCommand } from '../../src/lsp/client.js';
import type { EffectiveLspSettings } from '../../src/lsp/config.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { FileDiscoveryStage } from '../../src/indexer/stages/source-index.js';
import { LspExtractionStage } from '../../src/indexer/stages/lsp-extraction.js';
import { planBaselineLspSupplementation } from '../../src/indexer/stages/lsp-supplementation.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';
import { FakeLspClient } from '../helpers/fakeLspClient.js';

function createWorkspace(): string {
  const base = path.join(process.cwd(), '.test-work-lsp-polyglot');
  fs.mkdirSync(base, { recursive: true });
  return fs.realpathSync(fs.mkdtempSync(path.join(base, 'case-')));
}

function cleanupWorkspace(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  const parent = path.dirname(dir);
  try {
    if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
      fs.rmdirSync(parent);
    }
  } catch {
    // Ignore concurrent cleanup
  }
}

function makeFakeBin(dir: string, commands: readonly string[]): NodeJS.ProcessEnv {
  const binDir = path.join(dir, '.fake-bin');
  fs.mkdirSync(binDir, { recursive: true });
  for (const cmd of commands) {
    fs.writeFileSync(path.join(binDir, cmd), '#!/bin/sh\n', { mode: 0o755 });
  }
  return { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` };
}

function makeSettings(overrides: Partial<EffectiveLspSettings> = {}): EffectiveLspSettings {
  return {
    enabled: true,
    requestTimeoutMs: 2_000,
    maxConcurrentServers: 2,
    allowServerExecution: true,
    allowedCwdRoots: [],
    servers: {
      go: { command: 'fake-gopls', args: [] },
      typescript: { command: 'fake-ts-lsp', args: ['--stdio'] },
      javascript: { command: 'fake-ts-lsp', args: ['--stdio'] },
      c: { command: 'fake-clangd', args: [] },
      cpp: { command: 'fake-clangd', args: [] },
    },
    supplementation: {
      maxFiles: 500,
      fileConcurrency: 4,
      strict: false,
    },
    ...overrides,
  };
}

function makePipelineContext(
  db: Database.Database,
  rootDir: string,
  overrides: TestPipelineOverrides = {},
): PipelineContext {
  return testPipelineContext({
    db,
    dbPath: ':memory:',
    walkerConfig: {
      rootDir,
      includeGlobs: ['**/*'],
      excludeGlobs: [],
    },
    branch: 'main',
    lsp: makeSettings(),
    scip: null,
    embedder: null,
    log: {
      indexing: vi.fn(),
      startup: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      toolCall: vi.fn(),
    } as unknown as PipelineContext['log'],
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

describe('polyglot unit-scoped pooled LSP', () => {
  let workDir: string;
  let db: Database.Database;

  beforeEach(() => {
    resetLogger();
    initLogger({ level: LogLevel.SILENT });
    workDir = createWorkspace();
    db = openDb(':memory:');
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    cleanupWorkspace(workDir);
  });

  it('launches separate unit-rooted servers with distinct rootUri and repo-relative diagnostics for two Go subprojects', async () => {
    const svcA = path.join(workDir, 'services', 'alpha');
    const svcB = path.join(workDir, 'services', 'beta');
    fs.mkdirSync(svcA, { recursive: true });
    fs.mkdirSync(svcB, { recursive: true });

    const env = makeFakeBin(workDir, ['fake-gopls']);
    const launched: Array<{ server: LspServerCommand; options: LspClientOptions; client: FakeLspClient }> = [];
    const factory: LspClientFactory = (server, options) => {
      const client = new FakeLspClient();
      launched.push({ server, options, client });
      return client;
    };

    const coord = new LspEnrichmentCoordinator(makeSettings(), workDir, factory, env);
    await coord.start(['go'], { unitRoot: svcA, unitKey: 'go:services/alpha' });
    await coord.start(['go'], { unitRoot: svcB, unitKey: 'go:services/beta' });

    expect(launched).toHaveLength(2);
    expect(launched[0]!.options.rootUri).toBe(pathToFileURL(svcA).toString());
    expect(launched[0]!.options.processCwd).toBe(svcA);
    expect(launched[1]!.options.rootUri).toBe(pathToFileURL(svcB).toString());
    expect(launched[1]!.options.processCwd).toBe(svcB);

    await coord.disposeUnitServer('go', svcA);
    expect(launched[0]!.client.closed).toBe(true);
    expect(launched[1]!.client.closed).toBe(false);

    // Diagnostic snapshot is preserved after per-unit disposal and never leaks absolute host paths.
    const diagnostics = coord.getDiagnostics();
    expect(diagnostics).toEqual([
      expect.objectContaining({
        language: 'go',
        status: 'succeeded',
        unitKey: 'go:services/alpha',
        unitRoot: 'services/alpha',
      }),
      expect.objectContaining({
        language: 'go',
        status: 'succeeded',
        unitKey: 'go:services/beta',
        unitRoot: 'services/beta',
      }),
    ]);
    for (const diag of diagnostics) {
      expect(diag.unitRoot).not.toBeNull();
      expect(path.isAbsolute(diag.unitRoot!)).toBe(false);
    }

    await coord.dispose();
    expect(launched[1]!.client.closed).toBe(true);
  });

  it('shares a single server for typescript+javascript and c+cpp within the same unit', async () => {
    const webDir = path.join(workDir, 'packages', 'web');
    const coreDir = path.join(workDir, 'libs', 'core');
    fs.mkdirSync(webDir, { recursive: true });
    fs.mkdirSync(coreDir, { recursive: true });

    const env = makeFakeBin(workDir, ['fake-ts-lsp', 'fake-clangd']);
    const launched: Array<{ command: string; rootUri: string }> = [];
    const factory: LspClientFactory = (server, options) => {
      launched.push({ command: server.command, rootUri: options.rootUri ?? '' });
      return new FakeLspClient();
    };

    const coord = new LspEnrichmentCoordinator(makeSettings(), workDir, factory, env);
    expect(coord.getServerGroupKey('typescript', webDir)).toBe(
      coord.getServerGroupKey('javascript', webDir),
    );
    expect(coord.getServerGroupKey('c', coreDir)).toBe(
      coord.getServerGroupKey('cpp', coreDir),
    );
    expect(coord.getServerGroupKey('typescript', webDir)).not.toBe(
      coord.getServerGroupKey('typescript', coreDir),
    );

    await coord.start(['typescript', 'javascript'], { unitRoot: webDir, unitKey: 'js-ts:packages/web' });
    await coord.documentSymbol(path.join(webDir, 'a.ts'), 'typescript', 'export const a = 1;', {
      unitRoot: webDir,
      unitKey: 'js-ts:packages/web',
    });
    await coord.documentSymbol(path.join(webDir, 'b.js'), 'javascript', 'export const b = 2;', {
      unitRoot: webDir,
      unitKey: 'js-ts:packages/web',
    });

    await coord.start(['c', 'cpp'], { unitRoot: coreDir, unitKey: 'c-family:libs/core' });
    await coord.documentSymbol(path.join(coreDir, 'a.c'), 'c', 'int a(void) { return 1; }', {
      unitRoot: coreDir,
      unitKey: 'c-family:libs/core',
    });
    await coord.documentSymbol(path.join(coreDir, 'b.cpp'), 'cpp', 'int b() { return 2; }', {
      unitRoot: coreDir,
      unitKey: 'c-family:libs/core',
    });

    expect(launched).toHaveLength(2);
    expect(launched[0]!.rootUri).toBe(pathToFileURL(webDir).toString());
    expect(launched[1]!.rootUri).toBe(pathToFileURL(coreDir).toString());
    await coord.dispose();
  });

  it('caps concurrent servers to maxConcurrentServers and disposes each group server upon completion', async () => {
    const unitNames = ['u1', 'u2', 'u3', 'u4'];
    const files: Array<{ path: string; language: string }> = [];
    const sourceCache = new Map<string, string>();

    for (let i = 0; i < unitNames.length; i++) {
      const unitDir = path.join(workDir, 'services', unitNames[i]!);
      fs.mkdirSync(unitDir, { recursive: true });
      fs.writeFileSync(path.join(unitDir, 'go.mod'), `module example.com/${unitNames[i]}\n`);
      const filePath = path.join(unitDir, 'main.go');
      const source = `package main\nfunc Fn${i}() {}\n`;
      fs.writeFileSync(filePath, source);
      db.prepare(
        `INSERT INTO files (id, path, branch, language, source, layer, generation)
         VALUES (?, ?, 'main', 'go', ?, 'baseline', 1)`,
      ).run(i + 1, filePath, source);
      files.push({ path: filePath, language: 'go' });
      sourceCache.set(filePath, source);
    }

    const projectUnits = discoverProjectUnits(workDir, files);
    const activeServers = new Set<string>();
    let maxActiveServers = 0;
    const disposedRoots: string[] = [];

    vi.spyOn(LspEnrichmentCoordinator.prototype, 'start').mockImplementation(
      async function (_languages, options) {
        const key = options?.unitRoot ?? workDir;
        activeServers.add(key);
        maxActiveServers = Math.max(maxActiveServers, activeServers.size);
        await new Promise((resolve) => setTimeout(resolve, 15));
      },
    );
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'documentSymbol').mockImplementation(
      async (filePath) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return [{
          name: path.basename(path.dirname(filePath)),
          kind: 12,
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 14 } },
          selectionRange: { start: { line: 1, character: 5 }, end: { line: 1, character: 8 } },
          children: [],
        }];
      },
    );
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'outgoingCalls').mockResolvedValue([]);
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'enrich').mockResolvedValue([]);
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'disposeUnitServer').mockImplementation(
      async function (_language, unitRoot) {
        const key = unitRoot ?? workDir;
        activeServers.delete(key);
        disposedRoots.push(key);
      },
    );

    const ctx = makePipelineContext(db, workDir, {
      lsp: makeSettings({ maxConcurrentServers: 2 }),
      files,
      sourceCache,
      projectUnits,
      scipSourcedFiles: new Set(),
    });

    await new LspExtractionStage().execute(ctx, 'build');

    expect(maxActiveServers).toBe(2);
    expect(activeServers.size).toBe(0);
    expect(disposedRoots).toHaveLength(4);
  });

  it('isolates per-group metrics and writes repo-relative unit_root in indexer_runs', async () => {
    const dirA = path.join(workDir, 'services', 'a');
    const dirB = path.join(workDir, 'services', 'b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'go.mod'), 'module example.com/a\n');
    fs.writeFileSync(path.join(dirB, 'go.mod'), 'module example.com/b\n');

    const fileA = path.join(dirA, 'a.go');
    const fileB = path.join(dirB, 'b.go');
    const srcA = 'package a\nfunc Alpha() {}\n';
    const srcB = 'package b\nfunc Beta() {}\nfunc Gamma() {}\n';
    fs.writeFileSync(fileA, srcA);
    fs.writeFileSync(fileB, srcB);

    db.prepare(
      `INSERT INTO files (id, path, branch, language, source, layer, generation)
       VALUES (1, ?, 'main', 'go', ?, 'baseline', 1),
              (2, ?, 'main', 'go', ?, 'baseline', 1)`,
    ).run(fileA, srcA, fileB, srcB);

    const files = [
      { path: fileA, language: 'go' },
      { path: fileB, language: 'go' },
    ];
    const projectUnits = discoverProjectUnits(workDir, files);
    const runId = beginIndexRun(db, {
      mode: 'build',
      rootDir: workDir,
      branch: 'main',
      layer: 'baseline',
      generation: 1,
    });

    const recordedDiagnostics: LspServerRunDiagnostic[] = [];
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'start').mockImplementation(
      async function (_languages, options) {
        const unitRoot = options?.unitRoot
          ? path.relative(workDir, options.unitRoot).split(path.sep).join('/') || '.'
          : '.';
        recordedDiagnostics.push({
          language: 'go',
          command: 'fake-gopls',
          status: 'succeeded',
          attempted: true,
          unitKey: options?.unitKey ?? null,
          unitRoot,
        });
      },
    );
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'getDiagnostics').mockImplementation(
      () => recordedDiagnostics,
    );
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'documentSymbol').mockImplementation(
      async (filePath) => {
        if (filePath === fileA) {
          return [{
            name: 'Alpha',
            kind: 12,
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 15 } },
            selectionRange: { start: { line: 1, character: 5 }, end: { line: 1, character: 10 } },
            children: [],
          }];
        }
        return [
          {
            name: 'Beta',
            kind: 12,
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 14 } },
            selectionRange: { start: { line: 1, character: 5 }, end: { line: 1, character: 9 } },
            children: [],
          },
          {
            name: 'Gamma',
            kind: 12,
            range: { start: { line: 2, character: 0 }, end: { line: 2, character: 15 } },
            selectionRange: { start: { line: 2, character: 5 }, end: { line: 2, character: 10 } },
            children: [],
          },
        ];
      },
    );
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'outgoingCalls').mockResolvedValue([]);
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'enrich').mockImplementation(async (req) => {
      if (req.filePath === fileA) {
        throw new Error('unit A enrichment boom');
      }
      return req.targets.map(() => null);
    });
    vi.spyOn(LspEnrichmentCoordinator.prototype, 'disposeUnitServer').mockResolvedValue(undefined);

    const ctx = makePipelineContext(db, workDir, {
      runId,
      lsp: makeSettings({ maxConcurrentServers: 2 }),
      files,
      sourceCache: new Map([[fileA, srcA], [fileB, srcB]]),
      projectUnits,
      scipSourcedFiles: new Set(),
    });

    await new LspExtractionStage().execute(ctx, 'build');

    const rows = db.prepare(
      `SELECT unit_key, unit_root, status, files, symbols, details_json
         FROM indexer_runs
        WHERE run_id = ? AND provider = 'lsp'
        ORDER BY unit_key`,
    ).all(runId) as Array<{
      unit_key: string | null;
      unit_root: string | null;
      status: string;
      files: number;
      symbols: number;
      details_json: string;
    }>;

    expect(rows).toHaveLength(2);

    const rowA = rows[0]!;
    expect(rowA.unit_key).toBe('go:services/a');
    expect(rowA.unit_root).toBe('services/a');
    expect(path.isAbsolute(rowA.unit_root!)).toBe(false);
    expect(rowA.status).toBe('degraded');
    expect(rowA.files).toBe(1);
    expect(rowA.symbols).toBe(1);
    const detailsA = JSON.parse(rowA.details_json) as {
      symbolsInserted: number;
      supplementation: { fallbackEnrichmentFailed: boolean };
    };
    expect(detailsA.symbolsInserted).toBe(1);
    expect(detailsA.supplementation.fallbackEnrichmentFailed).toBe(true);

    const rowB = rows[1]!;
    expect(rowB.unit_key).toBe('go:services/b');
    expect(rowB.unit_root).toBe('services/b');
    expect(path.isAbsolute(rowB.unit_root!)).toBe(false);
    expect(rowB.status).toBe('succeeded');
    expect(rowB.files).toBe(1);
    expect(rowB.symbols).toBe(2);
    const detailsB = JSON.parse(rowB.details_json) as {
      symbolsInserted: number;
      supplementation: { fallbackEnrichmentFailed: boolean };
    };
    expect(detailsB.symbolsInserted).toBe(2);
    expect(detailsB.supplementation.fallbackEnrichmentFailed).toBe(false);
  });

  it('budgets supplementation fairly via tier-ordered round-robin across (unitId, language) buckets', () => {
    const bigUnit: ProjectUnit = {
      id: 'go:services/big',
      rootPath: 'services/big',
      absRootPath: path.join(workDir, 'services/big'),
      ecosystem: 'go',
      languages: ['go'],
      manifestPath: 'services/big/go.mod',
      tier: 'required',
      files: [],
    };
    const smallUnit: ProjectUnit = {
      id: 'python:ml',
      rootPath: 'ml',
      absRootPath: path.join(workDir, 'ml'),
      ecosystem: 'python',
      languages: ['python'],
      manifestPath: 'ml/pyproject.toml',
      tier: 'required',
      files: [],
    };
    const legacyUnit: ProjectUnit = {
      id: 'ruby:legacy',
      rootPath: 'legacy',
      absRootPath: path.join(workDir, 'legacy'),
      ecosystem: 'ruby',
      languages: ['ruby'],
      manifestPath: 'legacy/Gemfile',
      tier: 'best-effort',
      files: [],
    };

    const allFiles: Array<{ path: string; language: string; unit: ProjectUnit }> = [
      { path: path.join(workDir, 'services/big/a.go'), language: 'go', unit: bigUnit },
      { path: path.join(workDir, 'services/big/b.go'), language: 'go', unit: bigUnit },
      { path: path.join(workDir, 'services/big/c.go'), language: 'go', unit: bigUnit },
      { path: path.join(workDir, 'services/big/d.go'), language: 'go', unit: bigUnit },
      { path: path.join(workDir, 'ml/train.py'), language: 'python', unit: smallUnit },
      { path: path.join(workDir, 'ml/eval.py'), language: 'python', unit: smallUnit },
      { path: path.join(workDir, 'legacy/old1.rb'), language: 'ruby', unit: legacyUnit },
      { path: path.join(workDir, 'legacy/old2.rb'), language: 'ruby', unit: legacyUnit },
    ];

    const fileToUnit = new Map<string, ProjectUnit>();
    allFiles.forEach((f, idx) => {
      db.prepare(
        `INSERT INTO files (id, path, branch, language, source, layer, generation)
         VALUES (?, ?, 'main', ?, '', 'baseline', 1)`,
      ).run(idx + 1, f.path, f.language);
      fileToUnit.set(f.path, f.unit);
    });

    // Under tight cap (4), both required units receive 2 files each and best-effort gets 0.
    const tightPlan = planBaselineLspSupplementation(
      db,
      'main',
      allFiles.map(({ path: p, language }) => ({ path: p, language })),
      new Set(),
      { maxFiles: 4, fileConcurrency: 2, strict: false },
      fileToUnit,
    );
    expect(tightPlan.files.map((f) => path.relative(workDir, f.path))).toEqual([
      'services/big/a.go',
      'ml/eval.py',
      'services/big/b.go',
      'ml/train.py',
    ]);
    expect(tightPlan.skippedByCap).toBe(4);
    expect(tightPlan.complete).toBe(false);

    // Once required units (6 files) are exhausted, best-effort fills remaining capacity (7 total).
    const relaxedPlan = planBaselineLspSupplementation(
      db,
      'main',
      allFiles.map(({ path: p, language }) => ({ path: p, language })),
      new Set(),
      { maxFiles: 7, fileConcurrency: 2, strict: false },
      fileToUnit,
    );
    expect(relaxedPlan.files.slice(0, 6).every((f) => fileToUnit.get(f.path)?.tier === 'required')).toBe(true);
    expect(path.relative(workDir, relaxedPlan.files[6]!.path)).toBe('legacy/old1.rb');
  });

  it('persists baseline unit_id and assigns overlay files to nearest promoted effective_project_units without inserting overlay unit rows', async () => {
    const apiDir = path.join(workDir, 'services', 'api');
    const nestedDir = path.join(apiDir, 'internal');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'go.mod'), 'module example.com/root\n');
    fs.writeFileSync(path.join(apiDir, 'go.mod'), 'module example.com/api\n');

    const rootGo = path.join(workDir, 'root.go');
    const apiGo = path.join(nestedDir, 'handler.go');
    fs.writeFileSync(rootGo, 'package main\n');
    fs.writeFileSync(apiGo, 'package internal\n');

    const baselineCtx = makePipelineContext(db, workDir, {
      walkerConfig: { rootDir: workDir, extensions: ['.go', '.py'], includeGlobs: ['**/*'], excludeGlobs: [] },
      layer: 'baseline',
      generation: 1,
    });
    await new FileDiscoveryStage().execute(baselineCtx, 'build');

    const baselineUnits = db.prepare(
      'SELECT id, unit_key, root_path, ecosystem, generation FROM project_units ORDER BY unit_key',
    ).all() as Array<{ id: number; unit_key: string; root_path: string; ecosystem: string; generation: number }>;
    expect(baselineUnits.map((u) => [u.unit_key, u.root_path, u.generation])).toEqual([
      ['go:.', '.', 1],
      ['go:services/api', 'services/api', 1],
    ]);

    const unitIdByKey = new Map(baselineUnits.map((u) => [u.unit_key, u.id]));
    const baselineFiles = db.prepare(
      'SELECT path, unit_id FROM files WHERE layer = ? ORDER BY path',
    ).all('baseline') as Array<{ path: string; unit_id: number | null }>;
    expect(baselineFiles).toEqual([
      { path: rootGo, unit_id: unitIdByKey.get('go:.') },
      { path: apiGo, unit_id: unitIdByKey.get('go:services/api') },
    ]);

    // Overlay update: modify nested Go file + add root Go file + add Python file with no matching ecosystem unit.
    const extraRootGo = path.join(workDir, 'extra.go');
    const scriptPy = path.join(workDir, 'script.py');
    fs.writeFileSync(apiGo, 'package internal\n// updated\n');
    fs.writeFileSync(extraRootGo, 'package main\n// extra\n');
    fs.writeFileSync(scriptPy, 'print(1)\n');

    const overlayCtx = makePipelineContext(db, workDir, {
      walkerConfig: { rootDir: workDir, extensions: ['.go', '.py'], includeGlobs: ['**/*'], excludeGlobs: [] },
      layer: 'overlay',
      generation: 0,
      changedFiles: [apiGo, extraRootGo, scriptPy],
    });
    await new FileDiscoveryStage().execute(overlayCtx, 'update');

    // No new rows inserted into project_units during overlay mode!
    const totalUnitRows = (db.prepare('SELECT COUNT(*) AS cnt FROM project_units').get() as { cnt: number }).cnt;
    expect(totalUnitRows).toBe(2);

    const overlayFiles = db.prepare(
      "SELECT path, unit_id FROM files WHERE layer = 'overlay' ORDER BY path",
    ).all() as Array<{ path: string; unit_id: number | null }>;
    expect(overlayFiles).toEqual([
      { path: extraRootGo, unit_id: unitIdByKey.get('go:.') },
      { path: scriptPy, unit_id: null },
      { path: apiGo, unit_id: unitIdByKey.get('go:services/api') },
    ]);

    // Ensure persistProjectUnits export works as expected too (sanity check).
    expect(persistProjectUnits(db, 'main', 2, baselineCtx.run.scope.units!.units).size).toBe(2);
  });
});
