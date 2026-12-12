import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { openDb, type Database } from '../../src/db/schema.js';
import { beginIndexRun } from '../../src/db/index-runs.js';
import {
  LspEnrichmentCoordinator,
  type LspClientFactory,
} from '../../src/lsp/enrichment.js';
import type { LspClientOptions, LspServerCommand } from '../../src/lsp/client.js';
import type { EffectiveLspSettings } from '../../src/lsp/config.js';
import {
  planBaselineLspSupplementation,
  type SupplementationUnitInfo,
} from '../../src/indexer/stages/lsp-supplementation.js';
import type { ProjectUnit, ResolvedProjectUnits } from '../../src/discovery/units.js';
import type { LanguageEcosystem } from '../../src/languages/registry.js';
import { LspExtractionStage } from '../../src/indexer/stages/lsp-extraction.js';
import { LspEnrichmentStage } from '../../src/indexer/stages/lsp-enrichment.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';
import { FakeLspClient } from '../helpers/fakeLspClient.js';

function makeProjectUnit(
  overrides: Pick<ProjectUnit, 'id' | 'rootPath' | 'absRootPath' | 'ecosystem' | 'languages' | 'files'>
    & Partial<ProjectUnit>,
): ProjectUnit {
  return {
    manifestPath: null,
    workspaceUnitId: null,
    source: 'auto',
    tier: 'required',
    lspEnabled: true,
    scipEnabled: true,
    ...overrides,
  };
}

function makeResolvedUnits(units: readonly ProjectUnit[]): ResolvedProjectUnits {
  const fileToUnit = new Map<string, ProjectUnit>();
  const unitById = new Map<string, ProjectUnit>();
  for (const unit of units) {
    unitById.set(unit.id, unit);
    for (const file of unit.files) {
      fileToUnit.set(file, unit);
    }
  }
  return { units, fileToUnit, unitById };
}

function createFakeBinDir(commands: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'lore-polyglot-bin-'));
  for (const command of commands) {
    writeFileSync(join(dir, command), '#!/bin/sh\n', { mode: 0o755 });
  }
  return dir;
}

function makeSettings(overrides: Partial<EffectiveLspSettings> = {}): EffectiveLspSettings {
  return {
    enabled: true,
    requestTimeoutMs: 1_000,
    maxConcurrentServers: 2,
    allowServerExecution: true,
    allowedCwdRoots: [],
    servers: {
      go: { command: 'fake-gopls', args: [] },
      typescript: { command: 'fake-tsc', args: ['--lsp', '--stdio'] },
      javascript: { command: 'fake-tsc', args: ['--lsp', '--stdio'] },
      c: { command: 'fake-clangd', args: [] },
      cpp: { command: 'fake-clangd', args: [] },
      objc: { command: 'fake-clangd', args: [] },
      python: { command: 'fake-pyright', args: ['--stdio'] },
      ruby: { command: 'fake-solargraph', args: ['stdio'] },
      bash: { command: 'fake-bash-lsp', args: ['start'] },
      rust: { command: 'fake-rust-analyzer', args: [] },
    },
    ...overrides,
  };
}

function makePipelineContext(
  db: Database.Database,
  rootDir: string,
  overrides: Partial<PipelineContext> = {},
): PipelineContext {
  return {
    db,
    dbPath: ':memory:',
    walkerConfig: {
      rootDir,
      extensions: ['.go', '.ts', '.js', '.py', '.rb', '.sh', '.c', '.cpp', '.rs'],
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
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

describe('unit-scoped LspEnrichmentCoordinator', () => {
  let repoDir: string;
  let binDir: string;
  let processEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), 'lore-polyglot-repo-'));
    binDir = createFakeBinDir([
      'fake-gopls',
      'fake-tsc',
      'fake-clangd',
      'fake-pyright',
      'fake-solargraph',
      'fake-bash-lsp',
      'fake-rust-analyzer',
    ]);
    processEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` };
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });

  it('launches separate unit-rooted servers for two Go subprojects with distinct rootUri values', async () => {
    const apiDir = join(repoDir, 'services', 'api');
    const billingDir = join(repoDir, 'services', 'billing');
    mkdirSync(apiDir, { recursive: true });
    mkdirSync(billingDir, { recursive: true });

    const launches: Array<{ server: LspServerCommand; options: LspClientOptions; client: FakeLspClient }> = [];
    const factory: LspClientFactory = (server, options) => {
      const client = new FakeLspClient();
      launches.push({ server, options, client });
      return client;
    };

    const coordinator = new LspEnrichmentCoordinator(makeSettings(), repoDir, factory, processEnv);
    expect(coordinator.getServerGroupKey('go', apiDir)).not.toBe(
      coordinator.getServerGroupKey('go', billingDir),
    );

    await coordinator.documentSymbol(
      join(apiDir, 'main.go'),
      'go',
      'package main',
      apiDir,
      'go:services/api',
    );
    await coordinator.documentSymbol(
      join(billingDir, 'main.go'),
      'go',
      'package main',
      billingDir,
      'go:services/billing',
    );

    expect(launches).toHaveLength(2);
    expect(launches[0]!.options.rootUri).toBe(pathToFileURL(apiDir).toString());
    expect(launches[0]!.options.processCwd).toBe(realpathSync(apiDir));
    expect(launches[1]!.options.rootUri).toBe(pathToFileURL(billingDir).toString());
    expect(launches[1]!.options.processCwd).toBe(realpathSync(billingDir));

    expect(coordinator.getDiagnostics()).toEqual([
      expect.objectContaining({
        language: 'go',
        status: 'succeeded',
        unitKey: 'go:services/api',
        unitRoot: apiDir,
      }),
      expect.objectContaining({
        language: 'go',
        status: 'succeeded',
        unitKey: 'go:services/billing',
        unitRoot: billingDir,
      }),
    ]);

    await coordinator.dispose();
    expect(launches[0]!.client.closed).toBe(true);
    expect(launches[1]!.client.closed).toBe(true);
  });

  it('shares a single server instance for typescript+javascript and c+cpp inside the same unit', async () => {
    const webDir = join(repoDir, 'web');
    const nativeDir = join(repoDir, 'native');
    mkdirSync(webDir, { recursive: true });
    mkdirSync(nativeDir, { recursive: true });

    const launches: Array<{ server: LspServerCommand; options: LspClientOptions; client: FakeLspClient }> = [];
    const factory: LspClientFactory = (server, options) => {
      const client = new FakeLspClient();
      launches.push({ server, options, client });
      return client;
    };

    const coordinator = new LspEnrichmentCoordinator(makeSettings(), repoDir, factory, processEnv);

    expect(coordinator.getServerGroupKey('typescript', webDir)).toBe(
      coordinator.getServerGroupKey('javascript', webDir),
    );
    expect(coordinator.getServerGroupKey('c', nativeDir)).toBe(
      coordinator.getServerGroupKey('cpp', nativeDir),
    );
    expect(coordinator.getServerGroupKey('cpp', nativeDir)).toBe(
      coordinator.getServerGroupKey('objc', nativeDir),
    );

    await coordinator.start(['typescript', 'javascript'], webDir, 'node:web');
    await coordinator.documentSymbol(join(webDir, 'a.ts'), 'typescript', 'export const a = 1;', webDir, 'node:web');
    await coordinator.documentSymbol(join(webDir, 'b.js'), 'javascript', 'export const b = 2;', webDir, 'node:web');

    await coordinator.start(['c', 'cpp'], nativeDir, 'c:native');
    await coordinator.documentSymbol(join(nativeDir, 'a.c'), 'c', 'int a(void) { return 1; }', nativeDir, 'c:native');
    await coordinator.documentSymbol(join(nativeDir, 'b.cpp'), 'cpp', 'int b() { return 2; }', nativeDir, 'c:native');

    // Exactly 1 tsc server for TS+JS and 1 clangd server for C+C++.
    expect(launches).toHaveLength(2);
    expect(launches[0]!.options.rootUri).toBe(pathToFileURL(webDir).toString());
    expect(launches[1]!.options.rootUri).toBe(pathToFileURL(nativeDir).toString());

    // Disposing a unit server closes the process while retaining diagnostics.
    await coordinator.disposeUnitServer('typescript', webDir);
    expect(launches[0]!.client.closed).toBe(true);
    expect(launches[1]!.client.closed).toBe(false);

    const diagnostics = coordinator.getDiagnostics();
    expect(diagnostics.map((d) => [d.language, d.unitKey, d.status])).toEqual([
      ['c', 'c:native', 'succeeded'],
      ['cpp', 'c:native', 'succeeded'],
      ['javascript', 'node:web', 'succeeded'],
      ['typescript', 'node:web', 'succeeded'],
    ]);

    await coordinator.dispose();
    expect(launches[1]!.client.closed).toBe(true);
  });
});

describe('pooled LSP stage execution', () => {
  let db: Database.Database;
  let repoDir: string;
  let binDir: string;
  let processEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    resetLogger();
    initLogger({ level: LogLevel.SILENT });
    db = openDb(':memory:');
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    repoDir = mkdtempSync(join(tmpdir(), 'lore-pool-repo-'));
    binDir = createFakeBinDir([
      'fake-gopls',
      'fake-tsc',
      'fake-pyright',
      'fake-solargraph',
      'fake-bash-lsp',
      'fake-rust-analyzer',
    ]);
    processEnv = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` };
  });

  afterEach(() => {
    db.close();
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  });

  it('caps peak simultaneous active clients at maxConcurrentServers and disposes between groups in LspExtractionStage', async () => {
    const unitSpecs: Array<{
      id: string;
      relDir: string;
      fileName: string;
      language: string;
      ecosystem: LanguageEcosystem;
      source: string;
      lspEnabled?: boolean;
    }> = [
      { id: 'go:api', relDir: 'services/api', fileName: 'main.go', language: 'go', ecosystem: 'go', source: 'package main\nfunc Api() {}' },
      { id: 'go:billing', relDir: 'services/billing', fileName: 'main.go', language: 'go', ecosystem: 'go', source: 'package main\nfunc Bill() {}' },
      { id: 'py:ml', relDir: 'ml', fileName: 'train.py', language: 'python', ecosystem: 'python', source: 'def train():\n  pass' },
      { id: 'rb:scripts', relDir: 'scripts', fileName: 'run.rb', language: 'ruby', ecosystem: 'ruby', source: 'def run; end' },
      { id: 'sh:ops', relDir: 'ops', fileName: 'deploy.sh', language: 'bash', ecosystem: 'other', source: 'deploy() { echo ok; }' },
      { id: 'rs:disabled', relDir: 'crates/off', fileName: 'lib.rs', language: 'rust', ecosystem: 'rust', source: 'pub fn off() {}', lspEnabled: false },
    ];

    const files: Array<{ path: string; language: string }> = [];
    const sourceCache = new Map<string, string>();
    const units: ProjectUnit[] = [];

    for (let i = 0; i < unitSpecs.length; i++) {
      const spec = unitSpecs[i]!;
      const absUnitDir = join(repoDir, spec.relDir);
      mkdirSync(absUnitDir, { recursive: true });
      const filePath = join(absUnitDir, spec.fileName);
      writeFileSync(filePath, spec.source);
      db.prepare(
        `INSERT INTO files (id, path, branch, language, source, layer, generation)
         VALUES (?, ?, 'main', ?, ?, 'baseline', 1)`,
      ).run(i + 1, filePath, spec.language, spec.source);
      files.push({ path: filePath, language: spec.language });
      sourceCache.set(filePath, spec.source);
      units.push(makeProjectUnit({
        id: spec.id,
        rootPath: spec.relDir,
        absRootPath: absUnitDir,
        ecosystem: spec.ecosystem,
        languages: [spec.language],
        files: [filePath],
        lspEnabled: spec.lspEnabled ?? true,
      }));
    }

    let activeClients = 0;
    let peakActiveClients = 0;
    let totalCreated = 0;
    let totalClosed = 0;
    const launchedRootUris: string[] = [];

    const factory: LspClientFactory = (_server, options) => {
      totalCreated++;
      if (options.rootUri) launchedRootUris.push(options.rootUri);
      const client = new FakeLspClient();
      const baseStart = client.start.bind(client);
      const baseClose = client.close.bind(client);
      client.start = async () => {
        await baseStart();
        activeClients++;
        peakActiveClients = Math.max(peakActiveClients, activeClients);
      };
      client.close = async () => {
        if (!client.closed) {
          activeClients--;
          totalClosed++;
        }
        await baseClose();
      };
      client.documentSymbol = async () => {
        await delay(25);
        return [
          {
            name: 'entry',
            kind: 12,
            range: { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } },
            selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          },
        ];
      };
      return client;
    };

    const runId = beginIndexRun(db, {
      mode: 'build',
      rootDir: repoDir,
      branch: 'main',
      layer: 'baseline',
      generation: 1,
    });
    const stage = new LspExtractionStage(factory, processEnv);
    const context = makePipelineContext(db, repoDir, {
      runId,
      lsp: makeSettings({ maxConcurrentServers: 2 }),
      files,
      sourceCache,
      scipSourcedFiles: new Set(),
      projectUnits: makeResolvedUnits(units),
    });

    await stage.execute(context, 'build');

    // 5 enabled groups ran; disabled Rust unit was skipped.
    expect(totalCreated).toBe(5);
    expect(totalClosed).toBe(5);
    expect(activeClients).toBe(0);
    expect(peakActiveClients).toBeLessThanOrEqual(2);
    expect(peakActiveClients).toBe(2);

    // Separate root URIs for both Go subprojects.
    expect(launchedRootUris).toContain(pathToFileURL(join(repoDir, 'services', 'api')).toString());
    expect(launchedRootUris).toContain(pathToFileURL(join(repoDir, 'services', 'billing')).toString());
    expect(launchedRootUris).not.toContain(pathToFileURL(join(repoDir, 'crates', 'off')).toString());

    // Provenance rows record unit_key and unit_root.
    const runRows = db.prepare(
      `SELECT unit_key, unit_root, status FROM indexer_runs
       WHERE run_id = ? AND provider = 'lsp'
       ORDER BY unit_key`,
    ).all(runId) as Array<{ unit_key: string | null; unit_root: string | null; status: string }>;
    expect(runRows).toEqual([
      { unit_key: 'go:api', unit_root: join(repoDir, 'services', 'api'), status: 'succeeded' },
      { unit_key: 'go:billing', unit_root: join(repoDir, 'services', 'billing'), status: 'succeeded' },
      { unit_key: 'py:ml', unit_root: join(repoDir, 'ml'), status: 'succeeded' },
      { unit_key: 'rb:scripts', unit_root: join(repoDir, 'scripts'), status: 'succeeded' },
      { unit_key: 'sh:ops', unit_root: join(repoDir, 'ops'), status: 'succeeded' },
    ]);
  });

  it('caps peak simultaneous active clients at maxConcurrentServers in LspEnrichmentStage', async () => {
    const unitSpecs: Array<{
      id: string;
      relDir: string;
      fileName: string;
      language: string;
      ecosystem: LanguageEcosystem;
      source: string;
    }> = [
      { id: 'go:api', relDir: 'services/api', fileName: 'main.go', language: 'go', ecosystem: 'go', source: 'func Api() {}' },
      { id: 'go:billing', relDir: 'services/billing', fileName: 'main.go', language: 'go', ecosystem: 'go', source: 'func Bill() {}' },
      { id: 'py:ml', relDir: 'ml', fileName: 'train.py', language: 'python', ecosystem: 'python', source: 'def train(): pass' },
      { id: 'rb:scripts', relDir: 'scripts', fileName: 'run.rb', language: 'ruby', ecosystem: 'ruby', source: 'def run; end' },
    ];

    const files: Array<{ path: string; language: string }> = [];
    const sourceCache = new Map<string, string>();
    const units: ProjectUnit[] = [];

    for (let i = 0; i < unitSpecs.length; i++) {
      const spec = unitSpecs[i]!;
      const absUnitDir = join(repoDir, spec.relDir);
      mkdirSync(absUnitDir, { recursive: true });
      const filePath = join(absUnitDir, spec.fileName);
      writeFileSync(filePath, spec.source);
      const fileId = i + 1;
      db.prepare(
        `INSERT INTO files (id, path, branch, language, source, layer, generation)
         VALUES (?, ?, 'main', ?, ?, 'baseline', 1)`,
      ).run(fileId, filePath, spec.language, spec.source);
      db.prepare(
        `INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
         VALUES (?, 'entry', 'function', 0, 0, 'baseline', 1)`,
      ).run(fileId);
      files.push({ path: filePath, language: spec.language });
      sourceCache.set(filePath, spec.source);
      units.push(makeProjectUnit({
        id: spec.id,
        rootPath: spec.relDir,
        absRootPath: absUnitDir,
        ecosystem: spec.ecosystem,
        languages: [spec.language],
        files: [filePath],
      }));
    }

    let activeClients = 0;
    let peakActiveClients = 0;
    let totalCreated = 0;
    let totalClosed = 0;

    const factory: LspClientFactory = () => {
      totalCreated++;
      const client = new FakeLspClient();
      const baseStart = client.start.bind(client);
      const baseClose = client.close.bind(client);
      client.start = async () => {
        await baseStart();
        activeClients++;
        peakActiveClients = Math.max(peakActiveClients, activeClients);
      };
      client.close = async () => {
        if (!client.closed) {
          activeClients--;
          totalClosed++;
        }
        await baseClose();
      };
      client.hover = async () => {
        await delay(25);
        return { contents: 'fn(): void' };
      };
      return client;
    };

    const stage = new LspEnrichmentStage(factory, processEnv);
    const context = makePipelineContext(db, repoDir, {
      lsp: makeSettings({ maxConcurrentServers: 2 }),
      files,
      sourceCache,
      projectUnits: makeResolvedUnits(units),
    });

    await stage.execute(context, 'build');
    await stage.dispose();

    expect(totalCreated).toBe(4);
    expect(totalClosed).toBe(4);
    expect(activeClients).toBe(0);
    expect(peakActiveClients).toBe(2);

    const enriched = db.prepare(
      'SELECT COUNT(*) AS count FROM symbols WHERE resolved_type_signature IS NOT NULL',
    ).get() as { count: number };
    expect(enriched.count).toBe(4);
  });
});

describe('fair round-robin baseline supplementation budget', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDb(':memory:');
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
  });

  afterEach(() => {
    db.close();
  });

  it('prevents a large SCIP-less language from starving other languages under maxFiles', () => {
    const files: Array<{ path: string; language: string }> = [];
    const insertFile = db.prepare(
      `INSERT INTO files (id, path, branch, language, source, layer, generation)
       VALUES (?, ?, 'main', ?, '', 'baseline', 1)`,
    );

    let nextId = 1;
    const addBatch = (prefix: string, ext: string, language: string, count: number): void => {
      for (let i = 0; i < count; i++) {
        const filePath = `/repo/${prefix}/f${String(i).padStart(4, '0')}.${ext}`;
        insertFile.run(nextId++, filePath, language);
        files.push({ path: filePath, language });
      }
    };

    db.transaction(() => {
      addBatch('scripts', 'sh', 'bash', 450);
      addBatch('py', 'py', 'python', 200);
      addBatch('rb', 'rb', 'ruby', 200);
    })();

    const plan = planBaselineLspSupplementation(db, 'main', files, new Set(), {
      maxFiles: 500,
      fileConcurrency: 4,
      strict: false,
    });

    expect(plan.eligibleFiles).toBe(850);
    expect(plan.files).toHaveLength(500);
    expect(plan.skippedByCap).toBe(350);
    expect(plan.complete).toBe(false);

    const counts = new Map<string, number>();
    for (const file of plan.files) {
      counts.set(file.language, (counts.get(file.language) ?? 0) + 1);
    }
    expect(counts.get('bash')).toBe(167);
    expect(counts.get('python')).toBe(167);
    expect(counts.get('ruby')).toBe(166);
  });

  it('prioritizes required units over best-effort units and balances buckets within each tier', () => {
    const files: Array<{ path: string; language: string }> = [];
    const unitLookup = new Map<string, SupplementationUnitInfo>();
    const insertFile = db.prepare(
      `INSERT INTO files (id, path, branch, language, source, layer, generation)
       VALUES (?, ?, 'main', ?, '', 'baseline', 1)`,
    );

    let nextId = 1;
    const addUnitFiles = (
      unit: SupplementationUnitInfo,
      dir: string,
      ext: string,
      language: string,
      count: number,
    ): void => {
      for (let i = 0; i < count; i++) {
        const filePath = `/repo/${dir}/f${String(i).padStart(3, '0')}.${ext}`;
        insertFile.run(nextId++, filePath, language);
        files.push({ path: filePath, language });
        unitLookup.set(filePath, unit);
      }
    };

    db.transaction(() => {
      addUnitFiles({ id: 'go:core', tier: 'required', rootPath: 'core' }, 'core', 'go', 'go', 20);
      addUnitFiles({ id: 'py:api', tier: 'required', rootPath: 'api' }, 'api', 'py', 'python', 20);
      addUnitFiles({ id: 'rb:tools', tier: 'best-effort', rootPath: 'tools' }, 'tools', 'rb', 'ruby', 20);
    })();

    const tightPlan = planBaselineLspSupplementation(
      db,
      'main',
      files,
      new Set(),
      { maxFiles: 30, fileConcurrency: 4, strict: false },
      unitLookup,
    );
    expect(tightPlan.files).toHaveLength(30);
    expect(tightPlan.files.every((f) => f.tier === 'required')).toBe(true);
    expect(tightPlan.files.filter((f) => f.unitId === 'go:core')).toHaveLength(15);
    expect(tightPlan.files.filter((f) => f.unitId === 'py:api')).toHaveLength(15);
    expect(tightPlan.files.filter((f) => f.unitId === 'rb:tools')).toHaveLength(0);

    const widerPlan = planBaselineLspSupplementation(
      db,
      'main',
      files,
      new Set(),
      { maxFiles: 50, fileConcurrency: 4, strict: false },
      unitLookup,
    );
    expect(widerPlan.files).toHaveLength(50);
    expect(widerPlan.files.slice(0, 40).every((f) => f.tier === 'required')).toBe(true);
    expect(widerPlan.files.slice(40).every((f) => f.tier === 'best-effort' && f.unitId === 'rb:tools')).toBe(true);
  });
});
