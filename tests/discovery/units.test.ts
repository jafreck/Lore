/**
 * Tests for polyglot project-unit discovery, `.lore.config` `"units"` parsing,
 * SQLite persistence, and `FileDiscoveryStage` / `IndexBuilder` wiring.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadUnitsSettingsFromLoreConfig } from '../../src/config/units-config.js';
import { openDb, type Database } from '../../src/db/schema.js';
import {
  discoverProjectUnits,
  persistProjectUnits,
} from '../../src/discovery/units.js';
import { IndexBuilder } from '../../src/indexer/index.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { FileDiscoveryStage } from '../../src/indexer/stages/source-index.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';

let fixtureRoot: string;
let repoDir: string;
let db: Database.Database | null = null;

function writeFixtureFile(relPath: string, content = ''): string {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
  return fs.realpathSync(fullPath);
}

beforeEach(() => {
  resetLogger();
  initLogger({ level: LogLevel.SILENT });
  const base = path.join(
    process.cwd(),
    `.vitest-units-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  fs.mkdirSync(path.join(base, 'repo'), { recursive: true });
  fixtureRoot = fs.realpathSync(base);
  repoDir = path.join(fixtureRoot, 'repo');
  db = null;
});

afterEach(() => {
  if (db) {
    db.close();
    db = null;
  }
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('discoverProjectUnits', () => {
  it('discovers units across a polyglot monorepo with workspaces and fallback units', () => {
    // JS/TS frontend
    writeFixtureFile('web/tsconfig.json', '{}');
    const webApp = writeFixtureFile('web/src/app.tsx', 'export const App = () => null;');

    // Go workspace with two modules
    writeFixtureFile('go.work', 'go 1.22\nuse (\n  ./services/api\n  ./services/billing\n)\n');
    writeFixtureFile('services/api/go.mod', 'module example.com/api\n');
    const apiMain = writeFixtureFile('services/api/main.go', 'package main\nfunc main() {}\n');
    writeFixtureFile('services/billing/go.mod', 'module example.com/billing\n');
    const billingMain = writeFixtureFile('services/billing/main.go', 'package main\nfunc main() {}\n');

    // Cargo workspace with two crates
    writeFixtureFile('crates/Cargo.toml', '[workspace]\nmembers = ["core", "cli"]\n');
    writeFixtureFile('crates/core/Cargo.toml', '[package]\nname = "core"\n');
    const coreLib = writeFixtureFile('crates/core/src/lib.rs', 'pub fn core() {}\n');
    writeFixtureFile('crates/cli/Cargo.toml', '[package]\nname = "cli"\n');
    const cliMain = writeFixtureFile('crates/cli/src/main.rs', 'fn main() {}\n');

    // Python ML project
    writeFixtureFile('ml/pyproject.toml', '[project]\nname = "ml"\n');
    const mlTrain = writeFixtureFile('ml/train.py', 'def train(): pass\n');

    // C/C++ CMake project with nested Makefile (must NOT split) and nested sublib with compdb (MUST split)
    writeFixtureFile('native/CMakeLists.txt', 'cmake_minimum_required(VERSION 3.20)\n');
    writeFixtureFile('native/src/Makefile', 'all:\n');
    const nativeCpp = writeFixtureFile('native/src/engine.cpp', 'int engine() { return 0; }\n');
    const subCompdb = writeFixtureFile('native/sublib/compile_commands.json', '[]');
    const subC = writeFixtureFile('native/sublib/sub.c', 'int sub(void) { return 1; }\n');

    // Unowned bash script -> root fallback unit
    const deploySh = writeFixtureFile('scripts/deploy.sh', '#!/bin/sh\necho ok\n');

    const result = discoverProjectUnits(repoDir, [
      { path: webApp, language: 'typescript' },
      { path: apiMain, language: 'go' },
      { path: billingMain, language: 'go' },
      { path: coreLib, language: 'rust' },
      { path: cliMain, language: 'rust' },
      { path: mlTrain, language: 'python' },
      { path: nativeCpp, language: 'cpp' },
      { path: subC, language: 'c' },
      { path: deploySh, language: 'bash' },
    ]);

    const ids = result.units.map((u) => u.id);
    expect(ids).toEqual([
      'bash:.',
      'c-family:native',
      'c-family:native/sublib',
      'go:.',
      'go:services/api',
      'go:services/billing',
      'js-ts:web',
      'python:ml',
      'rust:crates',
      'rust:crates/cli',
      'rust:crates/core',
    ]);

    // Check JS/TS
    const webUnit = result.unitById.get('js-ts:web')!;
    expect(webUnit.rootPath).toBe('web');
    expect(webUnit.manifestPath).toBe('web/tsconfig.json');
    expect(webUnit.workspaceUnitId).toBeNull();
    expect(webUnit.files).toEqual([webApp]);
    expect(webUnit.languages).toEqual(['typescript']);

    // Check Go workspace linkage
    expect(result.unitById.get('go:.')!.manifestPath).toBe('go.work');
    expect(result.unitById.get('go:.')!.languages).toEqual(['go']);
    expect(result.unitById.get('go:services/api')!.workspaceUnitId).toBe('go:.');
    expect(result.unitById.get('go:services/billing')!.workspaceUnitId).toBe('go:.');
    expect(result.fileToUnit.get(apiMain)?.id).toBe('go:services/api');
    expect(result.fileToUnit.get(billingMain)?.id).toBe('go:services/billing');

    // Check Rust workspace linkage
    expect(result.unitById.get('rust:crates')!.manifestPath).toBe('crates/Cargo.toml');
    expect(result.unitById.get('rust:crates/core')!.workspaceUnitId).toBe('rust:crates');
    expect(result.unitById.get('rust:crates/cli')!.workspaceUnitId).toBe('rust:crates');

    // Check C/C++ CMake non-splitting vs explicit nested compdb splitting
    const nativeUnit = result.unitById.get('c-family:native')!;
    expect(nativeUnit.manifestPath).toBe('native/CMakeLists.txt');
    expect(nativeUnit.files).toEqual([nativeCpp]);
    expect(result.fileToUnit.get(nativeCpp)?.id).toBe('c-family:native');

    const subUnit = result.unitById.get('c-family:native/sublib')!;
    expect(subUnit.manifestPath).toBe('native/sublib/compile_commands.json');
    expect(subUnit.compdbPath).toBe(subCompdb);
    expect(subUnit.files).toEqual([subC]);

    // Check Python and Bash fallback
    expect(result.unitById.get('python:ml')!.manifestPath).toBe('ml/pyproject.toml');
    const bashUnit = result.unitById.get('bash:.')!;
    expect(bashUnit.rootPath).toBe('.');
    expect(bashUnit.manifestPath).toBeNull();
    expect(bashUnit.files).toEqual([deploySh]);
  });

  it('assigns files to the nearest enclosing unit and tracks JS/TS workspaces', () => {
    writeFixtureFile('package.json', JSON.stringify({ workspaces: ['packages/*'] }));
    writeFixtureFile('packages/ui/tsconfig.json', '{}');
    writeFixtureFile('packages/ui/sub/package.json', '{}');

    const rootScript = writeFixtureFile('scripts/check.js', 'console.log(1);');
    const uiButton = writeFixtureFile('packages/ui/src/button.tsx', 'export const B = 1;');
    const subIndex = writeFixtureFile('packages/ui/sub/index.js', 'module.exports = {};');

    const result = discoverProjectUnits(repoDir, [
      { path: rootScript, language: 'javascript' },
      { path: uiButton, language: 'typescript' },
      { path: subIndex, language: 'javascript' },
    ]);

    expect(result.fileToUnit.get(rootScript)?.id).toBe('js-ts:.');
    expect(result.fileToUnit.get(uiButton)?.id).toBe('js-ts:packages/ui');
    expect(result.fileToUnit.get(subIndex)?.id).toBe('js-ts:packages/ui/sub');

    expect(result.unitById.get('js-ts:.')?.workspaceUnitId).toBeNull();
    expect(result.unitById.get('js-ts:packages/ui')?.workspaceUnitId).toBe('js-ts:.');
    expect(result.unitById.get('js-ts:packages/ui/sub')?.workspaceUnitId).toBe('js-ts:.');
  });

  it('keeps single-manifest JS/TS root repos in a single js-ts:. unit', () => {
    writeFixtureFile('tsconfig.json', '{}');
    writeFixtureFile('package.json', '{}');
    const a = writeFixtureFile('src/a.ts', 'export const a = 1;');
    const b = writeFixtureFile('src/nested/b.ts', 'export const b = 2;');

    const result = discoverProjectUnits(repoDir, [
      { path: a, language: 'typescript' },
      { path: b, language: 'typescript' },
    ]);

    expect(result.units).toHaveLength(1);
    expect(result.units[0]!.id).toBe('js-ts:.');
    expect(result.units[0]!.manifestPath).toBe('tsconfig.json');
    expect(result.units[0]!.workspaceUnitId).toBeNull();
    expect(result.units[0]!.files).toEqual([a, b].sort());
  });

  it('discovers JVM, .NET, and other ecosystem manifests', () => {
    writeFixtureFile('jvm/settings.gradle.kts', 'rootProject.name = "demo"');
    writeFixtureFile('jvm/app/build.gradle.kts', '');
    const javaFile = writeFixtureFile('jvm/app/src/Main.java', 'class Main {}');

    writeFixtureFile('net/App.sln', '');
    writeFixtureFile('net/Api/Api.csproj', '<Project />');
    const csFile = writeFixtureFile('net/Api/Program.cs', 'class Program {}');

    writeFixtureFile('rb/Gemfile', 'source "https://rubygems.org"');
    const rbFile = writeFixtureFile('rb/app.rb', 'puts 1');

    writeFixtureFile('zigapp/build.zig', '');
    const zigFile = writeFixtureFile('zigapp/src/main.zig', 'pub fn main() void {}');

    const result = discoverProjectUnits(repoDir, [
      { path: javaFile, language: 'java' },
      { path: csFile, language: 'csharp' },
      { path: rbFile, language: 'ruby' },
      { path: zigFile, language: 'zig' },
    ]);

    expect(result.unitById.get('jvm:jvm/app')?.workspaceUnitId).toBe('jvm:jvm');
    expect(result.unitById.get('dotnet:net/Api')?.workspaceUnitId).toBe('dotnet:net');
    expect(result.unitById.get('ruby:rb')?.manifestPath).toBe('rb/Gemfile');
    expect(result.unitById.get('zig:zigapp')?.manifestPath).toBe('zigapp/build.zig');
  });

  it('supports manual discovery mode, explicit include overrides, exclude, and tier precedence', () => {
    writeFixtureFile('web/tsconfig.json', '{}');
    writeFixtureFile('services/api/go.mod', 'module api');
    writeFixtureFile('services/legacy/go.mod', 'module legacy');
    const compdb = writeFixtureFile('native/build/compile_commands.json', '[]');

    const webFile = writeFixtureFile('web/index.ts', 'export const x = 1;');
    const jsOnlyFile = writeFixtureFile('legacy-js/index.js', 'module.exports = 1;');
    const apiFile = writeFixtureFile('services/api/main.go', 'package main');
    const legacyGoFile = writeFixtureFile('services/legacy/main.go', 'package main');
    const cppFile = writeFixtureFile('native/main.cpp', 'int main() { return 0; }');

    // Manual mode skips auto manifests and uses only explicit include + root fallback
    const manual = discoverProjectUnits(
      repoDir,
      [
        { path: webFile, language: 'typescript' },
        { path: apiFile, language: 'go' },
        { path: cppFile, language: 'cpp' },
      ],
      {
        config: {
          discovery: 'manual',
          include: [
            {
              id: 'custom-native',
              root: 'native',
              ecosystem: 'c-family',
              tier: 'best-effort',
              scip: { enabled: true, compdbPath: 'native/build/compile_commands.json' },
              lsp: { enabled: false },
            },
          ],
        },
      },
    );

    expect(manual.units.map((u) => u.id)).toEqual(['custom-native', 'go:.', 'js-ts:.']);
    const customNative = manual.unitById.get('custom-native')!;
    expect(customNative.source).toBe('config');
    expect(customNative.tier).toBe('best-effort');
    expect(customNative.compdbPath).toBe(compdb);
    expect(customNative.scipEnabled).toBe(true);
    expect(customNative.lspEnabled).toBe(false);

    // Tier precedence & exclude in auto mode
    const tiered = discoverProjectUnits(
      repoDir,
      [
        { path: webFile, language: 'typescript' },
        { path: jsOnlyFile, language: 'javascript' },
        { path: apiFile, language: 'go' },
        { path: legacyGoFile, language: 'go' },
      ],
      {
        config: {
          exclude: ['services/legacy'],
          include: [
            { root: 'web', ecosystem: 'js-ts', tier: 'required' },
            { root: 'legacy-js', ecosystem: 'js-ts' },
          ],
          tiers: {
            'js-ts': 'best-effort',
            javascript: 'best-effort',
            'go:services/api': 'best-effort',
          },
        },
      },
    );

    // services/legacy was excluded -> legacyGoFile falls back to go:.
    expect(tiered.unitById.has('go:services/legacy')).toBe(false);
    expect(tiered.fileToUnit.get(legacyGoFile)?.id).toBe('go:.');

    // explicit unit tier ('required') beats ecosystem tier ('best-effort')
    expect(tiered.unitById.get('js-ts:web')?.tier).toBe('required');
    // unit ID tier override beats default 'required'
    expect(tiered.unitById.get('go:services/api')?.tier).toBe('best-effort');
    // language tier override ('javascript': 'best-effort') applies when all unit languages map to best-effort
    expect(tiered.unitById.get('js-ts:legacy-js')?.tier).toBe('best-effort');
    // default tier
    expect(tiered.unitById.get('go:.')?.tier).toBe('required');
  });

  it('rejects path traversal and symlink escapes in config.include unless explicitly allowed', () => {
    const outsideDir = path.join(fixtureRoot, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideCompdb = path.join(outsideDir, 'compile_commands.json');
    fs.writeFileSync(outsideCompdb, '[]', 'utf8');

    expect(() =>
      discoverProjectUnits(repoDir, [], {
        config: {
          include: [{ root: '../outside', ecosystem: 'go' }],
        },
      }),
    ).toThrow(/escapes approved roots/i);

    expect(() =>
      discoverProjectUnits(repoDir, [], {
        config: {
          include: [
            {
              root: '.',
              ecosystem: 'c-family',
              scip: { compdbPath: '../outside/compile_commands.json' },
            },
          ],
        },
      }),
    ).toThrow(/escapes approved roots/i);

    // Symlink escape inside repo pointing outside
    const symlinkPath = path.join(repoDir, 'linked-outside');
    fs.symlinkSync(outsideDir, symlinkPath);
    expect(() =>
      discoverProjectUnits(repoDir, [], {
        config: {
          include: [{ root: 'linked-outside', ecosystem: 'c-family' }],
        },
      }),
    ).toThrow(/escapes approved roots/i);

    // Explicitly allowed external root permits the compdbPath
    const allowed = discoverProjectUnits(repoDir, [], {
      allowedRoots: [outsideDir],
      config: {
        include: [
          {
            root: '.',
            ecosystem: 'c-family',
            scip: { compdbPath: '../outside/compile_commands.json' },
          },
        ],
      },
    });
    expect(allowed.unitById.get('c-family:.')?.compdbPath).toBe(fs.realpathSync(outsideCompdb));
  });
});

describe('loadUnitsSettingsFromLoreConfig', () => {
  it('returns undefined when .lore.config or units section is absent', () => {
    expect(loadUnitsSettingsFromLoreConfig(repoDir)).toBeUndefined();
    writeFixtureFile('.lore.config', JSON.stringify({ scip: { enabled: true } }));
    expect(loadUnitsSettingsFromLoreConfig(repoDir)).toBeUndefined();
  });

  it('parses valid units settings from .lore.config', () => {
    writeFixtureFile(
      '.lore.config',
      JSON.stringify({
        units: {
          discovery: 'manual',
          include: [
            {
              id: 'api',
              root: 'services/api',
              ecosystem: 'go',
              tier: 'required',
              scip: { enabled: true },
              lsp: { enabled: true },
            },
            {
              root: 'native',
              ecosystem: 'c-family',
              scip: { compdbPath: 'native/build/compile_commands.json' },
            },
          ],
          exclude: ['examples/**'],
          tiers: {
            bash: 'best-effort',
          },
        },
      }),
    );

    const parsed = loadUnitsSettingsFromLoreConfig(repoDir);
    expect(parsed).toEqual({
      discovery: 'manual',
      include: [
        {
          id: 'api',
          root: 'services/api',
          ecosystem: 'go',
          tier: 'required',
          scip: { enabled: true },
          lsp: { enabled: true },
        },
        {
          root: 'native',
          ecosystem: 'c-family',
          scip: { compdbPath: 'native/build/compile_commands.json' },
        },
      ],
      exclude: ['examples/**'],
      tiers: { bash: 'best-effort' },
    });
  });

  it.each([
    ['parent traversal in root', { include: [{ root: '../outside', ecosystem: 'go' }] }],
    ['absolute path in root', { include: [{ root: '/etc', ecosystem: 'go' }] }],
    ['backslash in root', { include: [{ root: 'services\\api', ecosystem: 'go' }] }],
    [
      'parent traversal in compdbPath',
      { include: [{ root: 'native', ecosystem: 'c-family', scip: { compdbPath: '../outside.json' } }] },
    ],
    [
      'absolute path in compdbPath',
      { include: [{ root: 'native', ecosystem: 'c-family', scip: { compdbPath: '/tmp/cc.json' } }] },
    ],
    [
      'backslash in compdbPath',
      { include: [{ root: 'native', ecosystem: 'c-family', scip: { compdbPath: 'build\\cc.json' } }] },
    ],
    ['unknown top-level key', { unknownKey: true }],
  ])('rejects invalid units config: %s', (_label, unitsSection) => {
    expect(() =>
      loadUnitsSettingsFromLoreConfig(repoDir, { units: unitsSection }),
    ).toThrow(/Invalid \.lore\.config units settings/i);
  });
});

describe('persistProjectUnits and FileDiscoveryStage integration', () => {
  function makeContext(
    database: Database.Database,
    overrides: Partial<PipelineContext> = {},
  ): PipelineContext {
    return {
      db: database,
      dbPath: ':memory:',
      walkerConfig: {
        rootDir: repoDir,
        includeGlobs: ['**/*'],
        excludeGlobs: [],
      },
      branch: 'main',
      lsp: null,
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

  it('persists units idempotently and populates files.unit_id in baseline and overlay modes', async () => {
    db = openDb(':memory:');

    writeFixtureFile('web/tsconfig.json', '{}');
    const webFile = writeFixtureFile('web/app.ts', 'export const a = 1;');
    writeFixtureFile('services/api/go.mod', 'module api');
    const goFile = writeFixtureFile('services/api/main.go', 'package main\nfunc main() {}');

    // Direct persistence idempotency check
    const discovered = discoverProjectUnits(repoDir, [
      { path: webFile, language: 'typescript' },
      { path: goFile, language: 'go' },
    ]);
    const firstIds = persistProjectUnits(db, 'main', 'baseline', 1, discovered.units);
    const secondIds = persistProjectUnits(db, 'main', 'baseline', 1, discovered.units);
    expect([...secondIds.entries()]).toEqual([...firstIds.entries()]);
    const unitCount = (db.prepare('SELECT COUNT(*) AS cnt FROM project_units').get() as { cnt: number }).cnt;
    expect(unitCount).toBe(2);

    // Baseline FileDiscoveryStage populates files.unit_id
    const baselineCtx = makeContext(db, { layer: 'baseline', generation: 2 });
    await new FileDiscoveryStage().execute(baselineCtx, 'build');

    expect(baselineCtx.projectUnits).toBeDefined();
    expect(baselineCtx.unitRowIds?.size).toBe(2);

    const baselineRows = db.prepare(
      `SELECT f.path, f.unit_id, u.unit_key
         FROM files f
         JOIN project_units u ON u.id = f.unit_id
        WHERE f.branch = 'main' AND f.layer = 'baseline' AND f.generation = 2
        ORDER BY f.path`,
    ).all() as Array<{ path: string; unit_id: number; unit_key: string }>;

    expect(baselineRows).toEqual([
      { path: goFile, unit_id: baselineCtx.unitRowIds!.get('go:services/api')!, unit_key: 'go:services/api' },
      { path: webFile, unit_id: baselineCtx.unitRowIds!.get('js-ts:web')!, unit_key: 'js-ts:web' },
    ]);

    // Promote generation 2 so effective_project_units sees it
    db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run('main', 2);

    // Overlay update edits web/app.ts and adds a new Python file
    fs.writeFileSync(webFile, 'export const a = 2;', 'utf8');
    const pyFile = writeFixtureFile('scripts/tool.py', 'def run():\n  return 1\n');

    const overlayCtx = makeContext(db, {
      layer: 'overlay',
      generation: 0,
      changedFiles: [webFile, pyFile],
    });
    await new FileDiscoveryStage().execute(overlayCtx, 'update');

    const overlayWebRow = db.prepare(
      `SELECT unit_id FROM files
        WHERE path = ? AND branch = 'main' AND layer = 'overlay' AND generation = 0`,
    ).get(webFile) as { unit_id: number | null };
    expect(overlayWebRow.unit_id).toBe(baselineCtx.unitRowIds!.get('js-ts:web'));

    const overlayPyRow = db.prepare(
      `SELECT f.unit_id, u.unit_key, u.layer
         FROM files f
         JOIN project_units u ON u.id = f.unit_id
        WHERE f.path = ? AND f.branch = 'main' AND f.layer = 'overlay' AND f.generation = 0`,
    ).get(pyFile) as { unit_id: number; unit_key: string; layer: string };
    expect(overlayPyRow.unit_key).toBe('python:.');
    expect(overlayPyRow.layer).toBe('overlay');
  });

  it('loads and merges units config in IndexBuilder.resolveConfiguration()', async () => {
    writeFixtureFile(
      '.lore.config',
      JSON.stringify({
        units: {
          discovery: 'auto',
          tiers: { bash: 'best-effort' },
        },
      }),
    );

    const builder = new IndexBuilder(
      path.join(fixtureRoot, 'index.db'),
      { rootDir: repoDir },
      undefined,
      {
        lsp: false,
        scip: false,
        units: {
          tiers: { python: 'best-effort' },
        },
      },
    );

    const config = await builder.resolveConfiguration();
    expect(config.units).toEqual({
      discovery: 'auto',
      tiers: {
        bash: 'best-effort',
        python: 'best-effort',
      },
    });
  });
});
