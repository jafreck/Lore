import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { create } from '@bufbuild/protobuf';
import {
  createLoreScipTsconfig,
  loadScipIndexes,
  type ScipIndexLoadDiagnostics,
  type ScipProcessIO,
} from '../../src/indexer/stages/scip-helpers/process.js';
import { mergeScipDocumentsDetailed } from '../../src/indexer/stages/scip-helpers/documents.js';
import { discoverProjectUnits } from '../../src/discovery/units.js';
import { resolveScipScope } from '../../src/scip/scope.js';
import {
  DEFAULT_SCIP_CONCURRENCY,
  type EffectiveScipSettings,
} from '../../src/scip/config.js';
import {
  DocumentSchema,
  IndexSchema,
  OccurrenceSchema,
  SymbolInformationSchema,
  SymbolRole,
} from '../../src/scip/scip_pb.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'lore-polyglot-scip-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content = ''): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function baseSettings(overrides: Partial<EffectiveScipSettings> = {}): EffectiveScipSettings {
  return {
    enabled: true,
    timeoutMs: 30_000,
    concurrency: DEFAULT_SCIP_CONCURRENCY,
    allowIndexerExecution: true,
    allowBuildExecution: false,
    allowAutoInstall: false,
    allowedCwdRoots: [],
    indexers: {},
    indexDir: null,
    ...overrides,
  };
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
    realpathSync: (p) => fs.realpathSync(p),
    readFileSync: (p) => fs.readFileSync(p),
    unlinkSync: (p) => { try { fs.unlinkSync(p); } catch { /* best effort */ } },
    installScipIndexer: async () => ({ installed: false }),
    ensureCompilationDatabase: async () => ({ path: null }),
    ...overrides,
    execFile: async (...args) => await overrides.execFile?.(...args) ?? { stdout: '', stderr: '' },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('multi-unit SCIP orchestration', () => {
  it('runs distinct unit cwds, deduplicates TS+JS inside web/, and preserves deterministic output order under concurrency', async () => {
    const root = makeTempDir();
    writeFile(root, 'web/package.json', '{"name":"web"}');
    writeFile(root, 'web/tsconfig.json', '{"compilerOptions":{"strict":true}}');
    const webTs = writeFile(root, 'web/src/app.ts', 'export const a = 1;');
    const webJs = writeFile(root, 'web/src/legacy.js', 'export const b = 2;');

    writeFile(root, 'services/api/go.mod', 'module example.com/api\n');
    const apiGo = writeFile(root, 'services/api/main.go', 'package main\n');

    writeFile(root, 'services/billing/go.mod', 'module example.com/billing\n');
    const billingGo = writeFile(root, 'services/billing/main.go', 'package main\n');

    const files = [
      { path: webTs, language: 'typescript' },
      { path: webJs, language: 'javascript' },
      { path: apiGo, language: 'go' },
      { path: billingGo, language: 'go' },
    ];
    const resolved = discoverProjectUnits(root, files);
    expect(resolved.units.map((u) => u.id)).toEqual([
      'go:services/api',
      'go:services/billing',
      'js-ts:web',
    ]);

    const invocations: Array<{ cwd: string; args: string[] }> = [];
    // Deliberately finish later units faster than earlier ones to verify deterministic ordering.
    const delaysByRelCwd: Record<string, number> = {
      'services/api': 40,
      'services/billing': 20,
      web: 5,
    };
    const payloadsByRelCwd: Record<string, Uint8Array> = {
      'services/api': new Uint8Array([1]),
      'services/billing': new Uint8Array([2]),
      web: new Uint8Array([3]),
    };

    const diagnostics: ScipIndexLoadDiagnostics = {};
    const buffers = await loadScipIndexes(
      baseSettings({
        concurrency: 3,
        indexers: {
          typescript: { command: process.execPath, args: ['ts-tool', '--output={output}'] },
          javascript: { command: process.execPath, args: ['ts-tool', '--output={output}'] },
          go: { command: process.execPath, args: ['go-tool', '--output={output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_cmd, args, opts) => {
          invocations.push({ cwd: opts.cwd, args });
          const relCwd = path.relative(root, opts.cwd).split(path.sep).join('/');
          await new Promise((r) => setTimeout(r, delaysByRelCwd[relCwd] ?? 0));
          const outArg = args.find((a) => a.startsWith('--output='))!.slice('--output='.length);
          fs.writeFileSync(outArg, payloadsByRelCwd[relCwd]!);
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files, units: resolved.units },
    );

    expect(invocations).toHaveLength(3);
    expect(buffers).toEqual([
      new Uint8Array([1]),
      new Uint8Array([2]),
      new Uint8Array([3]),
    ]);
    expect(diagnostics.indexers).toMatchObject([
      { unitKey: 'go:services/api', unitRoot: 'services/api', languages: ['go'], status: 'succeeded', bufferIndex: 0 },
      { unitKey: 'go:services/billing', unitRoot: 'services/billing', languages: ['go'], status: 'succeeded', bufferIndex: 1 },
      { unitKey: 'js-ts:web', unitRoot: 'web', languages: ['javascript', 'typescript'], status: 'succeeded', bufferIndex: 2 },
    ]);
  });

  it('passes --infer-tsconfig for a pure JS unit running scip-typescript without tsconfig.json', async () => {
    const root = makeTempDir();
    writeFile(root, 'scripts/package.json', '{"name":"scripts"}');
    const jsFile = writeFile(root, 'scripts/index.js', 'export const x = 1;\n');
    const fakeBin = path.join(root, 'scip-typescript');
    fs.symlinkSync(process.execPath, fakeBin);

    const seenArgs: string[][] = [];
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const buffers = await loadScipIndexes(
      baseSettings({
        indexers: {
          javascript: { command: fakeBin, args: ['index', '--output', '{output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_cmd, args) => {
          seenArgs.push([...args]);
          const outIdx = args.indexOf('--output');
          fs.writeFileSync(args[outIdx + 1]!, new Uint8Array([9]));
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files: [{ path: jsFile, language: 'javascript' }] },
    );

    expect(buffers).toEqual([new Uint8Array([9])]);
    expect(seenArgs).toHaveLength(1);
    expect(seenArgs[0]).toContain('--infer-tsconfig');
    expect(diagnostics.indexers).toMatchObject([
      { unitKey: 'js-ts:scripts', unitRoot: 'scripts', languages: ['javascript'], status: 'succeeded' },
    ]);
  });

  it('retries with a synthesized files-scoped tsconfig when --infer-tsconfig fails with ENOENT on a broken symlink', async () => {
    const root = makeTempDir();
    writeFile(root, 'scripts/browser/package.json', '{"name":"browser-tests"}');
    const jsFile = writeFile(root, 'scripts/browser/browser-tests.js', 'export function run() {}\n');

    const seenCalls: Array<{ args: string[]; fallbackFiles?: string[] }> = [];
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const buffers = await loadScipIndexes(
      baseSettings({
        indexers: {
          javascript: { command: 'scip-typescript', args: ['index', '--output', '{output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_cmd, args) => {
          if (args.includes('--infer-tsconfig')) {
            seenCalls.push({ args: [...args] });
            throw new Error(
              "Error: ENOENT: no such file or directory, stat '/repo/scripts/browser/broken.wasm'\n"
              + '    at inferTsconfig (scip-typescript/dist/src/inferTsconfig.js:46:5)',
            );
          }
          const cfgPath = args[args.length - 1]!;
          const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
          seenCalls.push({ args: [...args], fallbackFiles: cfg.files });
          const outIdx = args.indexOf('--output');
          fs.writeFileSync(args[outIdx + 1]!, new Uint8Array([42]));
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files: [{ path: jsFile, language: 'javascript' }] },
    );

    expect(buffers).toEqual([new Uint8Array([42])]);
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]!.args).toContain('--infer-tsconfig');
    expect(seenCalls[1]!.args).not.toContain('--infer-tsconfig');
    expect(seenCalls[1]!.fallbackFiles).toEqual([jsFile]);
    expect(diagnostics.indexers).toMatchObject([
      { unitKey: 'js-ts:scripts/browser', unitRoot: 'scripts/browser', languages: ['javascript'], status: 'succeeded' },
    ]);
  });

  it('retries on ELOOP reported only in stderr with explicit --infer-tsconfig and excludes out-of-repo files', async () => {
    const parent = makeTempDir('lore-eloop-parent-');
    const root = path.join(parent, 'repo');
    fs.mkdirSync(root, { recursive: true });
    writeFile(root, 'scripts/browser/package.json', '{"name":"browser-tests"}');
    const jsFile = writeFile(root, 'scripts/browser/browser-tests.js', 'export function run() {}\n');
    const outsideJs = writeFile(parent, 'outside.js', 'export const secret = 1;\n');

    const unit = {
      ...discoverProjectUnits(root, [{ path: jsFile, language: 'javascript' }]).units[0]!,
      files: [jsFile, outsideJs],
    };

    const seenFallbackFiles: string[][] = [];
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const buffers = await loadScipIndexes(
      baseSettings({
        indexers: {
          javascript: { command: 'scip-typescript', args: ['index', '--output', '{output}', '--infer-tsconfig'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_cmd, args) => {
          if (args.includes('--infer-tsconfig')) {
            const err = Object.assign(new Error('Command failed'), {
              stderr: 'Error: ELOOP: too many levels of symbolic links\n    at inferTsconfig (inferTsconfig.js:55:1)',
            });
            throw err;
          }
          const cfgPath = args[args.length - 1]!;
          const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
          seenFallbackFiles.push(cfg.files);
          const outIdx = args.indexOf('--output');
          fs.writeFileSync(args[outIdx + 1]!, new Uint8Array([43]));
        },
      }),
      diagnostics,
      undefined,
      undefined,
      { files: [{ path: jsFile, language: 'javascript' }], units: [unit] },
    );

    expect(buffers).toEqual([new Uint8Array([43])]);
    expect(seenFallbackFiles).toEqual([[jsFile]]);
    expect(diagnostics.indexers).toMatchObject([
      { unitKey: 'js-ts:scripts/browser', status: 'succeeded' },
    ]);
  });
});

describe('createLoreScipTsconfig security and rebasing', () => {
  it('writes inside outputDirectory, parses JSONC, rebases relative options, includes JS globs, and rejects escaping extends', () => {
    const parent = makeTempDir('lore-tsconfig-parent-');
    const repoRoot = path.join(parent, 'repo');
    const outsideDir = path.join(parent, 'outside');
    const outputDir = path.join(parent, 'out');
    fs.mkdirSync(repoRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(outputDir, 0o700);

    // Outside tsconfig that must NEVER be read or merged
    writeFile(
      outsideDir,
      'secret.json',
      JSON.stringify({
        compilerOptions: {
          experimentalDecorators: true,
          target: 'ES3',
        },
      }),
    );

    // In-repo base tsconfig with JSONC comments, trailing commas, and relative options
    writeFile(
      repoRoot,
      'tsconfig.base.json',
      `{
        // Shared compiler options
        "extends": "../../outside/secret.json",
        "compilerOptions": {
          "target": "ES2022",
          "typeRoots": ["./types",],
          "rootDirs": ["./shared"],
        },
      }`,
    );

    // Unit tsconfig extending in-repo base + declaring unit-relative baseUrl and paths
    writeFile(
      repoRoot,
      'packages/web/tsconfig.json',
      `{
        /* unit config */
        "extends": "../../tsconfig.base.json",
        "compilerOptions": {
          "strict": true,
          "outDir": "./dist",
          "baseUrl": ".",
          "paths": {
            "@/*": ["src/*"],
            "@shared/*": ["../../shared/*"],
          },
        },
        "exclude": ["node_modules", "dist"],
      }`,
    );

    const unitRoot = path.join(repoRoot, 'packages', 'web');
    const generatedPath = createLoreScipTsconfig(unitRoot, repoRoot, outputDir, true);
    expect(generatedPath).not.toBeNull();
    expect(path.dirname(generatedPath!)).toBe(outputDir);
    expect(fs.statSync(outputDir).mode & 0o777).toBe(0o700);

    const parsed = JSON.parse(fs.readFileSync(generatedPath!, 'utf8'));
    // Escaping extends must NOT have been merged
    expect(parsed.compilerOptions.experimentalDecorators).toBeUndefined();
    expect(parsed.compilerOptions.target).toBe('ES2022');
    expect(parsed.compilerOptions.strict).toBe(true);
    expect(parsed.compilerOptions.outDir).toBeUndefined();
    expect(parsed.compilerOptions.allowJs).toBe(true);

    // Relative options rebased to declaring config's directory
    expect(parsed.compilerOptions.baseUrl).toBe(unitRoot);
    expect(parsed.compilerOptions.paths).toEqual({
      '@/*': [path.join(unitRoot, 'src/*')],
      '@shared/*': [path.join(repoRoot, 'shared/*')],
    });
    expect(parsed.compilerOptions.typeRoots).toEqual([path.join(repoRoot, 'types')]);
    expect(parsed.compilerOptions.rootDirs).toEqual([path.join(repoRoot, 'shared')]);

    // JS globs included when includeJs=true
    expect(parsed.include).toEqual([
      path.join(unitRoot, '**/*.ts'),
      path.join(unitRoot, '**/*.tsx'),
      path.join(unitRoot, '**/*.js'),
      path.join(unitRoot, '**/*.jsx'),
      path.join(unitRoot, '**/*.mjs'),
      path.join(unitRoot, '**/*.cjs'),
    ]);
  });
});

describe('multi-unit C/C++ compilation database resolution', () => {
  it('validates repo-level build/compile_commands.json against repoRoot, populates cCppByUnit, and skips unselected units under scipScope', async () => {
    const root = makeTempDir();
    // Two independent C units (each with its own Makefile, no unit-local compdb)
    writeFile(root, 'libs/alpha/Makefile', 'all:\n');
    const alphaC = writeFile(root, 'libs/alpha/alpha.c', 'int alpha(void) { return 1; }\n');

    writeFile(root, 'libs/beta/Makefile', 'all:\n');
    const betaC = writeFile(root, 'libs/beta/beta.c', 'int beta(void) { return 2; }\n');

    // Repo-level build/compile_commands.json whose directory is <repo>/build
    // (outside both unit roots, inside repoRoot)
    const buildDir = path.join(root, 'build');
    fs.mkdirSync(buildDir, { recursive: true });
    const repoCompdb = writeFile(
      root,
      'build/compile_commands.json',
      JSON.stringify([
        { directory: buildDir, file: alphaC, arguments: ['cc', '-c', alphaC] },
        { directory: buildDir, file: betaC, arguments: ['cc', '-c', betaC] },
      ]),
    );

    const allFiles = [
      { path: alphaC, language: 'c' },
      { path: betaC, language: 'c' },
    ];
    const resolvedUnits = discoverProjectUnits(root, allFiles);
    expect(resolvedUnits.units.map((u) => u.id)).toEqual([
      'c-family:libs/alpha',
      'c-family:libs/beta',
    ]);

    // 1) Unscoped: both units discover repo-level compdb validated against repoRoot
    const unscopedLaunches: Array<{ cwd: string; compdb: string }> = [];
    const unscopedDiagnostics: ScipIndexLoadDiagnostics = {};
    const unscopedBuffers = await loadScipIndexes(
      baseSettings({
        concurrency: 2,
        indexers: {
          c: { command: process.execPath, args: ['--compdb={compdb}', '--output={output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_cmd, args, opts) => {
          const compdbArg = args.find((a) => a.startsWith('--compdb='))!.slice('--compdb='.length);
          const outArg = args.find((a) => a.startsWith('--output='))!.slice('--output='.length);
          unscopedLaunches.push({ cwd: opts.cwd, compdb: compdbArg });
          fs.writeFileSync(outArg, new Uint8Array([7]));
        },
      }),
      unscopedDiagnostics,
      undefined,
      undefined,
      { files: allFiles, units: resolvedUnits.units },
    );

    expect(unscopedBuffers).toHaveLength(2);
    expect(unscopedLaunches).toHaveLength(2);
    expect(unscopedLaunches.every((l) => l.compdb === repoCompdb)).toBe(true);
    expect(Object.keys(unscopedDiagnostics.cCppByUnit ?? {}).sort()).toEqual([
      'c-family:libs/alpha',
      'c-family:libs/beta',
    ]);
    expect(unscopedDiagnostics.cCppByUnit?.['c-family:libs/alpha']?.unitRoot).toBe('libs/alpha');
    expect(unscopedDiagnostics.cCppByUnit?.['c-family:libs/beta']?.unitRoot).toBe('libs/beta');

    // 2) Scoped to libs/alpha/**: beta is skipped cleanly (no failure, no execFile)
    const scope = resolveScipScope(
      { rootDir: root },
      { languages: ['c'], includeGlobs: ['libs/alpha/**'] },
      allFiles,
    );
    const scopedLaunches: string[][] = [];
    const scopedDiagnostics: ScipIndexLoadDiagnostics = {};
    const scopedBuffers = await loadScipIndexes(
      baseSettings({
        indexers: {
          c: { command: process.execPath, args: ['--compdb={compdb}', '--output={output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_cmd, args) => {
          scopedLaunches.push([...args]);
          const compdbArg = args.find((a) => a.startsWith('--compdb='))!.slice('--compdb='.length);
          const outArg = args.find((a) => a.startsWith('--output='))!.slice('--output='.length);
          const filteredEntries = JSON.parse(fs.readFileSync(compdbArg, 'utf8'));
          expect(filteredEntries.map((e: { file: string }) => e.file)).toEqual([alphaC]);
          fs.writeFileSync(outArg, new Uint8Array([11]));
        },
      }),
      scopedDiagnostics,
      undefined,
      undefined,
      { files: allFiles, scope, units: resolvedUnits.units },
    );

    expect(scopedBuffers).toEqual([new Uint8Array([11])]);
    expect(scopedLaunches).toHaveLength(1);
    expect(scopedDiagnostics.indexers).toMatchObject([
      { unitKey: 'c-family:libs/alpha', status: 'succeeded', attempted: true },
      { unitKey: 'c-family:libs/beta', status: 'skipped', attempted: false },
    ]);
    expect(Object.keys(scopedDiagnostics.cCppByUnit ?? {})).toEqual(['c-family:libs/alpha']);
  });
});

describe('precomputed indexDir per-unit discovery and fallback project roots', () => {
  it('loads canonical <unitRoot>/<lang>.scip files and rejects escaping symlinks', async () => {
    const parent = makeTempDir('lore-precomp-parent-');
    const root = path.join(parent, 'repo');
    fs.mkdirSync(root, { recursive: true });

    writeFile(root, 'web/package.json', '{}');
    const webTs = writeFile(root, 'web/src/index.ts', 'export const x = 1;');
    writeFile(root, 'services/api/go.mod', 'module example.com/api\n');
    const apiGo = writeFile(root, 'services/api/main.go', 'package main\n');

    writeFile(root, '.scip/web/typescript.scip', 'ts-bytes');
    writeFile(root, '.scip/services/api/go.scip', 'go-bytes');

    const files = [
      { path: webTs, language: 'typescript' },
      { path: apiGo, language: 'go' },
    ];
    const units = discoverProjectUnits(root, files).units;
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const buffers = await loadScipIndexes(
      baseSettings({ indexDir: '.scip', allowIndexerExecution: false }),
      root,
      undefined,
      diagnostics,
      undefined,
      undefined,
      { files, units },
    );

    expect(buffers).toHaveLength(2);
    expect(diagnostics.indexers).toMatchObject([
      { source: 'precomputed', unitKey: 'go:services/api', unitRoot: 'services/api', languages: ['go'], bufferIndex: 0 },
      { source: 'precomputed', unitKey: 'js-ts:web', unitRoot: 'web', languages: ['typescript'], bufferIndex: 1 },
    ]);

    // Symlink escaping repoRoot must be rejected
    const outsideFile = writeFile(parent, 'escape.scip', 'evil');
    fs.unlinkSync(path.join(root, '.scip/web/typescript.scip'));
    fs.symlinkSync(outsideFile, path.join(root, '.scip/web/typescript.scip'));
    await expect(
      loadScipIndexes(
        baseSettings({ indexDir: '.scip', allowIndexerExecution: false }),
        root,
        undefined,
        {},
        undefined,
        undefined,
        { files, units },
      ),
    ).rejects.toThrow(/resolves outside the project root/u);
  });

  it('mergeScipDocumentsDetailed uses fallbackProjectRoots when metadata.projectRoot is empty and returns coveredFilesByIndex', () => {
    const root = makeTempDir();
    writeFile(root, 'services/api/main.go', 'package main\n');
    writeFile(root, 'web/src/app.ts', 'export const x = 1;\n');

    const makeIdx = (relPath: string, sym: string) => create(IndexSchema, {
      documents: [create(DocumentSchema, {
        relativePath: relPath,
        occurrences: [create(OccurrenceSchema, {
          range: [0, 0, 1],
          symbol: sym,
          symbolRoles: SymbolRole.Definition,
        })],
        symbols: [create(SymbolInformationSchema, { symbol: sym, displayName: sym })],
      })],
    });

    const result = mergeScipDocumentsDetailed(
      [makeIdx('main.go', 'go-sym'), makeIdx('src/app.ts', 'ts-sym')],
      root,
      ['services/api', 'web'],
    );

    expect(result.documents.map((d) => d.relativePath)).toEqual([
      'services/api/main.go',
      'web/src/app.ts',
    ]);
    expect(result.coveredFilesByIndex).toEqual([
      ['services/api/main.go'],
      ['web/src/app.ts'],
    ]);
  });
});
