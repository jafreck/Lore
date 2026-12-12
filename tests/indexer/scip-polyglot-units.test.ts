import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { create, toBinary } from '@bufbuild/protobuf';
import {
  DocumentSchema,
  IndexSchema,
  OccurrenceSchema,
  SymbolInformationSchema,
  SymbolRole,
} from '../../src/scip/scip_pb.js';
import {
  createLoreScipTsconfig,
  loadScipIndexes,
  type ScipIndexLoadDiagnostics,
  type ScipProcessIO,
} from '../../src/indexer/stages/scip-helpers/process.js';
import { ScipIndexerStage } from '../../src/indexer/stages/scip-indexer.js';
import { discoverProjectUnits, type ProjectUnit } from '../../src/discovery/units.js';
import type { EffectiveScipSettings } from '../../src/scip/config.js';
import { openDb } from '../../src/db/schema.js';
import { beginIndexRun } from '../../src/db/index-runs.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';
import type { PipelineContext } from '../../src/indexer/pipeline.js';
import { loadCompilationDatabase } from '../../src/scip/compdb.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-scip-polyglot-')));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, rel: string, content: string | Uint8Array): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function makeFakeExecutable(dir: string, name: string): string {
  const target = path.join(dir, name);
  fs.symlinkSync(process.execPath, target);
  return target;
}

function mockIO(
  overrides: Partial<Omit<ScipProcessIO, 'execFile'>> & {
    execFile?: (
      ...args: Parameters<ScipProcessIO['execFile']>
    ) => Promise<Awaited<ReturnType<ScipProcessIO['execFile']>> | void>;
  } = {},
): ScipProcessIO {
  return {
    existsSync: (p) => fs.existsSync(p),
    realpathSync: (p) => fs.realpathSync.native(p),
    readFileSync: (p) => fs.readFileSync(p),
    unlinkSync: (p) => {
      try {
        fs.unlinkSync(p);
      } catch {
        /* ok */
      }
    },
    installScipIndexer: async () => ({ installed: false }),
    ensureCompilationDatabase: async () => ({ path: null }),
    ...overrides,
    execFile: async (...args) => (await overrides.execFile?.(...args)) ?? { stdout: '', stderr: '' },
  };
}

function baseSettings(overrides: Partial<EffectiveScipSettings> = {}): EffectiveScipSettings {
  return {
    enabled: true,
    timeoutMs: 30_000,
    concurrency: 2,
    allowIndexerExecution: true,
    allowBuildExecution: false,
    allowAutoInstall: false,
    allowedCwdRoots: [],
    indexers: {},
    indexDir: null,
    ...overrides,
  };
}

function extractOutputArg(args: readonly string[]): string {
  const eq = args.find((arg) => arg.startsWith('--output=') || arg.startsWith('--index-output-path='));
  if (eq) return eq.slice(eq.indexOf('=') + 1);
  const idx = args.indexOf('--output');
  if (idx >= 0 && args[idx + 1]) return args[idx + 1]!;
  return args[args.length - 1]!;
}

afterEach(() => {
  resetLogger();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('multi-unit SCIP invocation planning', () => {
  it('plans unit-rooted invocations across TS+JS and multiple Go units with deduplication', async () => {
    const root = makeTempDir();
    const binDir = makeTempDir();
    const tsBin = makeFakeExecutable(binDir, 'scip-typescript');
    const goBin = makeFakeExecutable(binDir, 'scip-go');

    writeFile(root, 'web/tsconfig.json', JSON.stringify({ compilerOptions: { strict: true } }));
    const webTs = writeFile(root, 'web/src/app.ts', 'export const a = 1;');
    const webJs = writeFile(root, 'web/src/util.js', 'export const b = 2;');
    writeFile(root, 'services/api/go.mod', 'module example.com/api\n');
    const apiGo = writeFile(root, 'services/api/main.go', 'package main\nfunc main() {}');
    writeFile(root, 'services/billing/go.mod', 'module example.com/billing\n');
    const billingGo = writeFile(root, 'services/billing/main.go', 'package main\nfunc main() {}');

    const files = [
      { path: webTs, language: 'typescript' },
      { path: webJs, language: 'javascript' },
      { path: apiGo, language: 'go' },
      { path: billingGo, language: 'go' },
    ];
    const discovered = discoverProjectUnits(root, files);
    expect(discovered.units).toHaveLength(3);

    const launches: Array<{ command: string; args: string[]; cwd: string }> = [];
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const buffers = await loadScipIndexes(
      baseSettings({
        concurrency: 2,
        indexers: {
          typescript: { command: tsBin, args: ['index', '--output', '{output}'] },
          javascript: { command: tsBin, args: ['index', '--output', '{output}'] },
          go: { command: goBin, args: ['--output', '{output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (command, args, opts) => {
          launches.push({ command: path.basename(command), args: [...args], cwd: opts.cwd });
          const out = extractOutputArg(args);
          fs.writeFileSync(out, new Uint8Array([launches.length]));
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files, units: discovered.units },
    );

    expect(launches).toHaveLength(3);
    expect(buffers).toHaveLength(3);

    const cwds = launches.map((launch) => path.relative(root, launch.cwd).split(path.sep).join('/')).sort();
    expect(cwds).toEqual(['services/api', 'services/billing', 'web']);

    const webDiag = diagnostics.indexers?.find((diag) => diag.unitRoot === 'web');
    expect(webDiag).toMatchObject({
      unitKey: 'js-ts:web',
      unitRoot: 'web',
      languages: ['javascript', 'typescript'],
      status: 'succeeded',
    });

    const apiDiag = diagnostics.indexers?.find((diag) => diag.unitRoot === 'services/api');
    expect(apiDiag).toMatchObject({
      unitKey: 'go:services/api',
      unitRoot: 'services/api',
      languages: ['go'],
      status: 'succeeded',
    });

    const billingDiag = diagnostics.indexers?.find((diag) => diag.unitRoot === 'services/billing');
    expect(billingDiag).toMatchObject({
      unitKey: 'go:services/billing',
      unitRoot: 'services/billing',
      languages: ['go'],
      status: 'succeeded',
    });
  });

  it('deduplicates c+cpp and java+kotlin+scala within a unit and skips scipEnabled=false units', async () => {
    const root = makeTempDir();
    const binDir = makeTempDir();
    const clangBin = makeFakeExecutable(binDir, 'scip-clang');
    const javaBin = makeFakeExecutable(binDir, 'scip-java');
    const goBin = makeFakeExecutable(binDir, 'scip-go');

    writeFile(root, 'native/CMakeLists.txt', '');
    const cFile = writeFile(root, 'native/a.c', 'int a() { return 1; }');
    const cppFile = writeFile(root, 'native/b.cpp', 'int b() { return 2; }');
    const compdbPath = writeFile(
      root,
      'native/compile_commands.json',
      JSON.stringify([
        { directory: path.join(root, 'native'), file: 'a.c', arguments: ['cc', '-c', 'a.c'] },
      ]),
    );

    writeFile(root, 'jvm/pom.xml', '<project></project>');
    const javaFile = writeFile(root, 'jvm/A.java', 'class A {}');
    const ktFile = writeFile(root, 'jvm/B.kt', 'class B');
    const scalaFile = writeFile(root, 'jvm/C.scala', 'object C');

    writeFile(root, 'disabled-go/go.mod', 'module example.com/disabled\n');
    const disabledGo = writeFile(root, 'disabled-go/main.go', 'package main');

    const files = [
      { path: cFile, language: 'c' },
      { path: cppFile, language: 'cpp' },
      { path: javaFile, language: 'java' },
      { path: ktFile, language: 'kotlin' },
      { path: scalaFile, language: 'scala' },
      { path: disabledGo, language: 'go' },
    ];
    const units: ProjectUnit[] = [
      {
        id: 'c-family:native',
        rootPath: 'native',
        absRootPath: path.join(root, 'native'),
        ecosystem: 'c-family',
        languages: ['c', 'cpp'],
        manifestPath: 'native/compile_commands.json',
        workspaceUnitId: null,
        source: 'auto',
        tier: 'required',
        compdbPath,
        files: [cFile, cppFile],
      },
      {
        id: 'jvm:jvm',
        rootPath: 'jvm',
        absRootPath: path.join(root, 'jvm'),
        ecosystem: 'jvm',
        languages: ['java', 'kotlin', 'scala'],
        manifestPath: 'jvm/pom.xml',
        workspaceUnitId: null,
        source: 'auto',
        tier: 'required',
        files: [javaFile, ktFile, scalaFile],
      },
      {
        id: 'go:disabled-go',
        rootPath: 'disabled-go',
        absRootPath: path.join(root, 'disabled-go'),
        ecosystem: 'go',
        languages: ['go'],
        manifestPath: 'disabled-go/go.mod',
        workspaceUnitId: null,
        source: 'config',
        tier: 'best-effort',
        scipEnabled: false,
        files: [disabledGo],
      },
    ];

    const launches: Array<{ command: string; cwd: string }> = [];
    const diagnostics: ScipIndexLoadDiagnostics = {};
    await loadScipIndexes(
      baseSettings({
        indexers: {
          c: { command: clangBin, args: ['--compdb-path={compdb}', '--index-output-path={output}'] },
          cpp: { command: clangBin, args: ['--compdb-path={compdb}', '--index-output-path={output}'] },
          java: { command: javaBin, args: ['index', '--output', '{output}'] },
          kotlin: { command: javaBin, args: ['index', '--output', '{output}'] },
          scala: { command: javaBin, args: ['index', '--output', '{output}'] },
          go: { command: goBin, args: ['--output', '{output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (command, args, opts) => {
          launches.push({ command: path.basename(command), cwd: opts.cwd });
          fs.writeFileSync(extractOutputArg(args), new Uint8Array([1]));
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files, units },
    );

    expect(launches).toHaveLength(2);
    expect(diagnostics.indexers).toMatchObject([
      { unitKey: 'c-family:native', languages: ['c', 'cpp'], status: 'succeeded' },
      { unitKey: 'jvm:jvm', languages: ['java', 'kotlin', 'scala'], status: 'succeeded' },
    ]);
  });
});

describe('JS/TS unit tsconfig handling', () => {
  it('passes --infer-tsconfig for a pure JS unit with no tsconfig.json', async () => {
    const root = makeTempDir();
    const binDir = makeTempDir();
    const tsBin = makeFakeExecutable(binDir, 'scip-typescript');

    writeFile(root, 'js-app/package.json', JSON.stringify({ name: 'js-app' }));
    const jsFile = writeFile(root, 'js-app/index.js', 'export function hi() { return 1; }');
    const files = [{ path: jsFile, language: 'javascript' }];
    const discovered = discoverProjectUnits(root, files);

    const capturedArgs: string[][] = [];
    await loadScipIndexes(
      baseSettings({
        indexers: {
          javascript: { command: tsBin, args: ['index', '--output', '{output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_command, args) => {
          capturedArgs.push([...args]);
          fs.writeFileSync(extractOutputArg(args), new Uint8Array([42]));
        },
      }),
      undefined,
      undefined,
      undefined,
      { files, units: discovered.units },
    );

    expect(capturedArgs).toHaveLength(1);
    expect(capturedArgs[0]).toContain('--infer-tsconfig');
  });

  it('generates unit-scoped tsconfig resolving relative extends and stripping build fields', () => {
    const root = makeTempDir();
    writeFile(
      root,
      'tsconfig.base.json',
      `{
        // shared base config
        "compilerOptions": {
          "strict": true,
          "target": "ES2022",
          "module": "Node16",
          "declaration": true,
          "outDir": "./base-dist",
        }
      }`,
    );
    writeFile(
      root,
      'web/tsconfig.json',
      JSON.stringify({
        extends: '../tsconfig.base.json',
        compilerOptions: {
          target: 'ES2023',
          jsx: 'react-jsx',
          rootDir: './src',
          outDir: './dist',
        },
        exclude: ['node_modules', 'dist'],
      }),
    );

    const webRoot = path.join(root, 'web');
    const generatedPath = createLoreScipTsconfig(webRoot);
    expect(generatedPath).not.toBeNull();
    try {
      const parsed = JSON.parse(fs.readFileSync(generatedPath!, 'utf8')) as {
        compilerOptions: Record<string, unknown>;
        include: string[];
        exclude: string[];
      };

      expect(parsed.compilerOptions['strict']).toBe(true);
      expect(parsed.compilerOptions['module']).toBe('Node16');
      expect(parsed.compilerOptions['target']).toBe('ES2023');
      expect(parsed.compilerOptions['jsx']).toBe('react-jsx');
      expect(parsed.compilerOptions['outDir']).toBeUndefined();
      expect(parsed.compilerOptions['rootDir']).toBeUndefined();
      expect(parsed.compilerOptions['declaration']).toBeUndefined();

      expect(parsed.include).toEqual([
        path.join(webRoot, '**/*.ts'),
        path.join(webRoot, '**/*.tsx'),
      ]);
      expect(parsed.exclude).toEqual([
        path.join(webRoot, 'node_modules'),
        path.join(webRoot, 'dist'),
      ]);
    } finally {
      if (generatedPath) fs.unlinkSync(generatedPath);
    }
  });
});

describe('multi-unit precomputed scip.indexDir', () => {
  it('discovers per-unit slug and nested index files, deduplicates by canonical path, and records unit provenance', async () => {
    const root = makeTempDir();
    writeFile(root, 'web/tsconfig.json', '{}');
    const webTs = writeFile(root, 'web/index.ts', 'export const x = 1;');
    writeFile(root, 'services/api/go.mod', 'module example.com/api\n');
    const apiGo = writeFile(root, 'services/api/main.go', 'package main');
    writeFile(root, 'services/billing/go.mod', 'module example.com/billing\n');
    const billingGo = writeFile(root, 'services/billing/main.go', 'package main');

    const slugBytes = new Uint8Array([10, 11]);
    const nestedIndexBytes = new Uint8Array([20, 21]);
    const nestedLangBytes = new Uint8Array([30, 31]);

    // Slug file for services/api
    writeFile(root, '.scip/go-services-api.scip', slugBytes);
    // Nested index.scip for services/billing
    writeFile(root, '.scip/services/billing/index.scip', nestedIndexBytes);
    // Nested typescript.scip for web + symlink alias to verify canonical dedup
    const webScip = writeFile(root, '.scip/web/typescript.scip', nestedLangBytes);
    fs.symlinkSync(webScip, path.join(root, '.scip/js-ts-web.scip'));

    const files = [
      { path: webTs, language: 'typescript' },
      { path: apiGo, language: 'go' },
      { path: billingGo, language: 'go' },
    ];
    const discovered = discoverProjectUnits(root, files);
    const diagnostics: ScipIndexLoadDiagnostics = {};

    const buffers = await loadScipIndexes(
      baseSettings({ indexDir: '.scip', allowIndexerExecution: false }),
      root,
      undefined,
      diagnostics,
      undefined,
      undefined,
      { files, units: discovered.units },
    );

    expect(buffers).toHaveLength(3);
    expect(diagnostics.indexers).toEqual([
      expect.objectContaining({
        source: 'precomputed',
        unitKey: 'go:services/api',
        unitRoot: 'services/api',
        languages: ['go'],
        outputBytes: 2,
      }),
      expect.objectContaining({
        source: 'precomputed',
        unitKey: 'go:services/billing',
        unitRoot: 'services/billing',
        languages: ['go'],
        outputBytes: 2,
      }),
      expect.objectContaining({
        source: 'precomputed',
        unitKey: 'js-ts:web',
        unitRoot: 'web',
        languages: ['typescript'],
        outputBytes: 2,
      }),
    ]);
  });

  it('rejects path escapes via unit rootPath traversal and symlink escapes inside indexDir', async () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const tsFile = writeFile(root, 'web/index.ts', 'export const x = 1;');
    fs.mkdirSync(path.join(root, '.scip/web'), { recursive: true });

    const escapingUnit: ProjectUnit = {
      id: 'js-ts:escape',
      rootPath: '../../outside',
      absRootPath: outside,
      ecosystem: 'js-ts',
      languages: ['typescript'],
      manifestPath: null,
      workspaceUnitId: null,
      source: 'config',
      tier: 'required',
      files: [tsFile],
    };

    await expect(
      loadScipIndexes(
        baseSettings({ indexDir: '.scip', allowIndexerExecution: false }),
        root,
        undefined,
        undefined,
        undefined,
        undefined,
        { files: [{ path: tsFile, language: 'typescript' }], units: [escapingUnit] },
      ),
    ).rejects.toThrow(/escapes indexDir/u);

    // Symlink escape inside a valid nested unit folder
    const outsideScip = writeFile(outside, 'secret.scip', new Uint8Array([9, 9]));
    fs.symlinkSync(outsideScip, path.join(root, '.scip/web/index.scip'));
    const validUnit: ProjectUnit = {
      id: 'js-ts:web',
      rootPath: 'web',
      absRootPath: path.join(root, 'web'),
      ecosystem: 'js-ts',
      languages: ['typescript'],
      manifestPath: null,
      workspaceUnitId: null,
      source: 'auto',
      tier: 'required',
      files: [tsFile],
    };

    await expect(
      loadScipIndexes(
        baseSettings({ indexDir: '.scip', allowIndexerExecution: false }),
        root,
        undefined,
        undefined,
        undefined,
        undefined,
        { files: [{ path: tsFile, language: 'typescript' }], units: [validUnit] },
      ),
    ).rejects.toThrow(/resolves outside the project root and host-approved roots/u);
  });
});

describe('bounded parallel SCIP execution and heavy-indexer serialization', () => {
  it('preserves deterministic buffer and diagnostic ordering when earlier tasks finish later', async () => {
    const root = makeTempDir();
    const binDir = makeTempDir();
    const goBin = makeFakeExecutable(binDir, 'scip-go');

    writeFile(root, 'a/go.mod', 'module a\n');
    const aGo = writeFile(root, 'a/main.go', 'package main');
    writeFile(root, 'b/go.mod', 'module b\n');
    const bGo = writeFile(root, 'b/main.go', 'package main');
    writeFile(root, 'c/go.mod', 'module c\n');
    const cGo = writeFile(root, 'c/main.go', 'package main');

    const files = [
      { path: aGo, language: 'go' },
      { path: bGo, language: 'go' },
      { path: cGo, language: 'go' },
    ];
    const discovered = discoverProjectUnits(root, files);

    const delays: Record<string, number> = { a: 60, b: 10, c: 30 };
    const payloads: Record<string, number> = { a: 1, b: 2, c: 3 };
    let active = 0;
    let maxActive = 0;
    const diagnostics: ScipIndexLoadDiagnostics = {};

    const buffers = await loadScipIndexes(
      baseSettings({
        concurrency: 2,
        indexers: {
          go: { command: goBin, args: ['--output', '{output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_command, args, opts) => {
          active++;
          maxActive = Math.max(maxActive, active);
          const unitDir = path.basename(opts.cwd);
          await new Promise((r) => setTimeout(r, delays[unitDir] ?? 5));
          fs.writeFileSync(extractOutputArg(args), new Uint8Array([payloads[unitDir] ?? 0]));
          active--;
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files, units: discovered.units },
    );

    expect(maxActive).toBe(2);
    expect(buffers.map((buf) => buf[0])).toEqual([1, 2, 3]);
    expect(diagnostics.indexers?.map((diag) => diag.unitRoot)).toEqual(['a', 'b', 'c']);
    expect(diagnostics.indexers?.map((diag) => diag.bufferIndex)).toEqual([0, 1, 2]);
  });

  it('serializes heavy indexers to 1 while running light indexers concurrently without head-of-line blocking', async () => {
    const root = makeTempDir();
    const binDir = makeTempDir();
    const rustBin = makeFakeExecutable(binDir, 'rust-analyzer');
    const javaBin = makeFakeExecutable(binDir, 'scip-java');
    const goBin = makeFakeExecutable(binDir, 'scip-go');
    const pyBin = makeFakeExecutable(binDir, 'scip-python');

    const rustFile = writeFile(root, 'crate-a/src/lib.rs', 'pub fn a() {}');
    const javaFile = writeFile(root, 'jvm-b/App.java', 'class App {}');
    const goFile = writeFile(root, 'svc-c/main.go', 'package main');
    const pyFile = writeFile(root, 'py-d/app.py', 'def hi(): pass');

    const files = [
      { path: rustFile, language: 'rust' },
      { path: javaFile, language: 'java' },
      { path: goFile, language: 'go' },
      { path: pyFile, language: 'python' },
    ];
    // Order: [heavy1, heavy2, light1, light2] to verify light1 & light2 bypass queued heavy2
    const units: ProjectUnit[] = [
      {
        id: 'rust:crate-a',
        rootPath: 'crate-a',
        absRootPath: path.join(root, 'crate-a'),
        ecosystem: 'rust',
        languages: ['rust'],
        manifestPath: null,
        workspaceUnitId: null,
        source: 'auto',
        tier: 'required',
        files: [rustFile],
      },
      {
        id: 'jvm:jvm-b',
        rootPath: 'jvm-b',
        absRootPath: path.join(root, 'jvm-b'),
        ecosystem: 'jvm',
        languages: ['java'],
        manifestPath: null,
        workspaceUnitId: null,
        source: 'auto',
        tier: 'required',
        files: [javaFile],
      },
      {
        id: 'go:svc-c',
        rootPath: 'svc-c',
        absRootPath: path.join(root, 'svc-c'),
        ecosystem: 'go',
        languages: ['go'],
        manifestPath: null,
        workspaceUnitId: null,
        source: 'auto',
        tier: 'required',
        files: [goFile],
      },
      {
        id: 'python:py-d',
        rootPath: 'py-d',
        absRootPath: path.join(root, 'py-d'),
        ecosystem: 'python',
        languages: ['python'],
        manifestPath: null,
        workspaceUnitId: null,
        source: 'auto',
        tier: 'required',
        files: [pyFile],
      },
    ];

    let activeTotal = 0;
    let maxActiveTotal = 0;
    let activeHeavy = 0;
    let maxActiveHeavy = 0;
    let lightStartedWhileHeavyRunning = false;
    const diagnostics: ScipIndexLoadDiagnostics = {};

    const buffers = await loadScipIndexes(
      baseSettings({
        concurrency: 3,
        indexers: {
          rust: { command: rustBin, args: ['scip', '.', '--output', '{output}'] },
          java: { command: javaBin, args: ['index', '--output', '{output}'] },
          go: { command: goBin, args: ['--output', '{output}'] },
          python: { command: pyBin, args: ['index', '.', '--output', '{output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (command, args, opts) => {
          const name = path.basename(command);
          const isHeavy = name === 'rust-analyzer' || name === 'scip-java';
          activeTotal++;
          maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
          if (isHeavy) {
            activeHeavy++;
            maxActiveHeavy = Math.max(maxActiveHeavy, activeHeavy);
          } else if (activeHeavy > 0) {
            lightStartedWhileHeavyRunning = true;
          }

          await new Promise((r) => setTimeout(r, isHeavy ? 45 : 15));
          const byte = path.basename(opts.cwd).charCodeAt(0);
          fs.writeFileSync(extractOutputArg(args), new Uint8Array([byte]));

          if (isHeavy) activeHeavy--;
          activeTotal--;
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files, units },
    );

    expect(maxActiveHeavy).toBe(1);
    expect(maxActiveTotal).toBe(3);
    expect(lightStartedWhileHeavyRunning).toBe(true);
    // Deterministic ordering matches planned unit order [crate-a, jvm-b, svc-c, py-d]
    expect(diagnostics.indexers?.map((diag) => diag.unitKey)).toEqual([
      'rust:crate-a',
      'jvm:jvm-b',
      'go:svc-c',
      'python:py-d',
    ]);
    expect(buffers.map((buf) => buf[0])).toEqual([
      'crate-a'.charCodeAt(0),
      'jvm-b'.charCodeAt(0),
      'svc-c'.charCodeAt(0),
      'py-d'.charCodeAt(0),
    ]);
  });
});

describe('multi-unit C/C++ compilation databases', () => {
  it('populates cCppByUnit per unit, falls back to repo root compdb, and sets cCpp to the first unit', async () => {
    const root = makeTempDir();
    const binDir = makeTempDir();
    const clangBin = makeFakeExecutable(binDir, 'scip-clang');

    const libAFile = writeFile(root, 'native/liba/a.c', 'int a(void) { return 1; }');
    const libBFile = writeFile(root, 'native/libb/b.c', 'int b(void) { return 2; }');

    const libACompdb = writeFile(
      root,
      'native/liba/compile_commands.json',
      JSON.stringify([
        { directory: path.join(root, 'native/liba'), file: 'a.c', arguments: ['cc', '-c', 'a.c'] },
      ]),
    );
    const rootCompdb = writeFile(
      root,
      'build/compile_commands.json',
      JSON.stringify([
        { directory: root, file: 'native/libb/b.c', arguments: ['cc', '-c', 'native/libb/b.c'] },
      ]),
    );

    const files = [
      { path: libAFile, language: 'c' },
      { path: libBFile, language: 'c' },
    ];
    const units: ProjectUnit[] = [
      {
        id: 'c-family:native/liba',
        rootPath: 'native/liba',
        absRootPath: path.join(root, 'native/liba'),
        ecosystem: 'c-family',
        languages: ['c'],
        manifestPath: 'native/liba/compile_commands.json',
        workspaceUnitId: null,
        source: 'auto',
        tier: 'required',
        compdbPath: null, // exercise ensureCompilationDatabase(unit.absRootPath)
        files: [libAFile],
      },
      {
        id: 'c-family:native/libb',
        rootPath: 'native/libb',
        absRootPath: path.join(root, 'native/libb'),
        ecosystem: 'c-family',
        languages: ['c'],
        manifestPath: 'native/libb/CMakeLists.txt',
        workspaceUnitId: null,
        source: 'auto',
        tier: 'required',
        compdbPath: null, // no local compdb -> falls back to rootDir
        files: [libBFile],
      },
    ];

    const searchedRoots: string[] = [];
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const buffers = await loadScipIndexes(
      baseSettings({
        concurrency: 2,
        indexers: {
          c: { command: clangBin, args: ['--compdb-path={compdb}', '--index-output-path={output}'] },
        },
      }),
      root,
      mockIO({
        ensureCompilationDatabase: async (searchRoot) => {
          searchedRoots.push(searchRoot);
          if (searchRoot === path.join(root, 'native/liba')) {
            const loaded = loadCompilationDatabase(libACompdb, undefined, searchRoot);
            return { path: libACompdb, database: loaded.database, preExisting: true };
          }
          if (searchRoot === root) {
            const loaded = loadCompilationDatabase(rootCompdb, undefined, root);
            return { path: rootCompdb, database: loaded.database, preExisting: true };
          }
          return { path: null, candidateDiagnostics: [] };
        },
        execFile: async (_command, args) => {
          fs.writeFileSync(extractOutputArg(args), new Uint8Array([7]));
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files, units },
    );

    expect(buffers).toHaveLength(2);
    expect(searchedRoots).toContain(path.join(root, 'native/liba'));
    expect(searchedRoots).toContain(path.join(root, 'native/libb'));
    expect(searchedRoots).toContain(root);

    expect(diagnostics.cCppByUnit?.['c-family:native/liba']).toMatchObject({
      unitRoot: 'native/liba',
      compilationDatabase: { path: libACompdb },
    });
    expect(diagnostics.cCppByUnit?.['c-family:native/libb']).toMatchObject({
      unitRoot: 'native/libb',
      compilationDatabase: { path: rootCompdb },
    });
    expect(diagnostics.cCpp?.compilationDatabase.path).toBe(libACompdb);
  });

  it('rejects a configured unit compdbPath that escapes approved roots', async () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const binDir = makeTempDir();
    const clangBin = makeFakeExecutable(binDir, 'scip-clang');

    const cFile = writeFile(root, 'native/a.c', 'int a(void) { return 1; }');
    const outsideCompdb = writeFile(outside, 'compile_commands.json', '[]');

    const unit: ProjectUnit = {
      id: 'c-family:native',
      rootPath: 'native',
      absRootPath: path.join(root, 'native'),
      ecosystem: 'c-family',
      languages: ['c'],
      manifestPath: null,
      workspaceUnitId: null,
      source: 'config',
      tier: 'required',
      compdbPath: outsideCompdb,
      files: [cFile],
    };

    const diagnostics: ScipIndexLoadDiagnostics = {};
    const buffers = await loadScipIndexes(
      baseSettings({
        indexers: {
          c: { command: clangBin, args: ['--compdb-path={compdb}', '--index-output-path={output}'] },
        },
      }),
      root,
      mockIO(),
      diagnostics,
      undefined,
      undefined,
      { files: [{ path: cFile, language: 'c' }], units: [unit] },
    );

    expect(buffers).toEqual([]);
    expect(diagnostics.indexers).toContainEqual(
      expect.objectContaining({
        unitKey: 'c-family:native',
        status: 'failed',
        message: expect.stringContaining('escapes approved roots'),
      }),
    );
  });
});

describe('ScipIndexerStage polyglot unit persistence and provenance', () => {
  it('persists project_units, sets files.unit_id, and records unit_key/unit_root on indexer_runs', async () => {
    const root = makeTempDir();
    const dbPath = path.join(root, 'test.db');

    writeFile(root, 'web/tsconfig.json', '{}');
    const webTs = writeFile(root, 'web/src/app.ts', 'export function greet(): string { return "hi"; }\n');
    writeFile(root, 'services/api/go.mod', 'module example.com/api\n');
    const apiGo = writeFile(root, 'services/api/main.go', 'package main\nfunc serve() {}\n');

    // Precomputed SCIP for web/ with metadata.projectRoot pointing to web/
    const webIndex = create(IndexSchema, {
      metadata: {
        projectRoot: pathToFileURL(path.join(root, 'web')).href,
        toolInfo: { name: 'scip-typescript', version: '0.6.2', arguments: [] },
      },
      documents: [
        create(DocumentSchema, {
          relativePath: 'src/app.ts',
          language: 'typescript',
          occurrences: [
            create(OccurrenceSchema, {
              range: [0, 16, 21],
              enclosingRange: [0, 0, 0, 48],
              symbol: 'scip-typescript npm web 1.0.0 src/`app.ts`/greet().',
              symbolRoles: SymbolRole.Definition,
            }),
          ],
          symbols: [
            create(SymbolInformationSchema, {
              symbol: 'scip-typescript npm web 1.0.0 src/`app.ts`/greet().',
              displayName: 'greet',
            }),
          ],
        }),
      ],
    });
    writeFile(root, '.scip/web/index.scip', toBinary(IndexSchema, webIndex));

    // Precomputed SCIP for services/api/ without metadata.projectRoot (uses unitRoot fallback)
    const apiIndex = create(IndexSchema, {
      documents: [
        create(DocumentSchema, {
          relativePath: 'main.go',
          language: 'go',
          occurrences: [
            create(OccurrenceSchema, {
              range: [1, 5, 10],
              enclosingRange: [1, 0, 1, 16],
              symbol: 'scip-go gomod example.com/api 0.0.0 main/serve().',
              symbolRoles: SymbolRole.Definition,
            }),
          ],
          symbols: [
            create(SymbolInformationSchema, {
              symbol: 'scip-go gomod example.com/api 0.0.0 main/serve().',
              displayName: 'serve',
            }),
          ],
        }),
      ],
    });
    writeFile(root, '.scip/go-services-api.scip', toBinary(IndexSchema, apiIndex));

    const db = openDb(dbPath);
    try {
      const log = initLogger({ level: LogLevel.SILENT });
      const runId = beginIndexRun(db, {
        mode: 'build',
        rootDir: root,
        branch: 'main',
        layer: 'baseline',
        generation: 1,
      });

      const walkedFiles = [
        { path: webTs, language: 'typescript' },
        { path: apiGo, language: 'go' },
      ];
      const context: PipelineContext = {
        db,
        runId,
        dbPath,
        walkerConfig: { rootDir: root },
        branch: 'main',
        lsp: null,
        scip: baseSettings({ indexDir: '.scip', allowIndexerExecution: false }),
        walkedFiles,
        embedder: null,
        log,
        files: [],
        history: false,
        staleSymbolIds: [],
        changedSourcePaths: [],
        sourceCache: new Map(),
        layer: 'baseline',
        generation: 1,
      };

      const stage = new ScipIndexerStage();
      await stage.execute(context, 'build');

      expect(context.projectUnits?.units).toHaveLength(2);
      expect(context.unitRowIds?.size).toBe(2);

      const unitRows = db
        .prepare('SELECT id, unit_key, root_path, ecosystem FROM project_units ORDER BY unit_key')
        .all() as Array<{ id: number; unit_key: string; root_path: string; ecosystem: string }>;
      expect(unitRows).toEqual([
        expect.objectContaining({ unit_key: 'go:services/api', root_path: 'services/api', ecosystem: 'go' }),
        expect.objectContaining({ unit_key: 'js-ts:web', root_path: 'web', ecosystem: 'js-ts' }),
      ]);

      const fileRows = db
        .prepare(
          `SELECT f.path, f.language, f.unit_id, u.unit_key
           FROM files f
           LEFT JOIN project_units u ON u.id = f.unit_id
           ORDER BY f.path`,
        )
        .all() as Array<{ path: string; language: string; unit_id: number | null; unit_key: string | null }>;
      expect(fileRows).toEqual([
        { path: apiGo, language: 'go', unit_id: expect.any(Number), unit_key: 'go:services/api' },
        { path: webTs, language: 'typescript', unit_id: expect.any(Number), unit_key: 'js-ts:web' },
      ]);

      const indexerRuns = db
        .prepare(
          `SELECT provider, unit_key, unit_root, status
           FROM indexer_runs
           WHERE run_id = ?
           ORDER BY unit_key`,
        )
        .all(runId) as Array<{ provider: string; unit_key: string | null; unit_root: string | null; status: string }>;
      expect(indexerRuns).toEqual([
        { provider: 'scip', unit_key: 'go:services/api', unit_root: 'services/api', status: 'succeeded' },
        { provider: 'scip', unit_key: 'js-ts:web', unit_root: 'web', status: 'succeeded' },
      ]);
    } finally {
      db.close();
    }
  });
});
