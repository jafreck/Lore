import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  createLoreScipTsconfig,
  loadScipIndexes,
  createDefaultScipProcessIO,
  MAX_SCIP_PROCESS_OUTPUT_BYTES,
  type ScipIndexLoadDiagnostics,
  type ScipProcessIO,
} from '../../src/indexer/stages/scip-helpers/process.js';
import {
  DEFAULT_SCIP_CONCURRENCY,
  type EffectiveScipSettings,
} from '../../src/scip/config.js';
import { walkFiles } from '../../src/discovery/walker.js';
import { resolveScipScope } from '../../src/scip/scope.js';
import { loadCompilationDatabase } from '../../src/scip/compdb.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'lore-test-process-'));
}

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) {
    try { fs.rmSync(d, { recursive: true }); } catch { /* ok */ }
  }
  dirs.length = 0;
});

describe('createLoreScipTsconfig', () => {
  it('returns null if no tsconfig.json exists', () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    dirs.push(dir, outDir);
    expect(createLoreScipTsconfig(dir, dir, outDir, false)).toBeNull();
  });

  it('creates a temp tsconfig inside outputDirectory from existing tsconfig.json', () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    dirs.push(dir, outDir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, outDir: './dist', rootDir: './src' },
      exclude: ['node_modules', 'dist'],
    }));

    const result = createLoreScipTsconfig(dir, dir, outDir, false);
    expect(result).not.toBeNull();
    expect(path.dirname(result!)).toBe(outDir);
    expect(fs.existsSync(result!)).toBe(true);

    const content = JSON.parse(fs.readFileSync(result!, 'utf8'));
    // Should strip build-only fields
    expect(content.compilerOptions.outDir).toBeUndefined();
    expect(content.compilerOptions.rootDir).toBeUndefined();
    // Should keep type-checking fields
    expect(content.compilerOptions.strict).toBe(true);
    // Should have include globs
    expect(content.include).toBeDefined();
    expect(content.include.length).toBe(2);
  });

  it('handles invalid JSON in tsconfig gracefully', () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    dirs.push(dir, outDir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), 'not valid json');
    expect(createLoreScipTsconfig(dir, dir, outDir, false)).toBeNull();
  });

  it('handles tsconfig with no compilerOptions', () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    dirs.push(dir, outDir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ exclude: ['dist'] }));
    const result = createLoreScipTsconfig(dir, dir, outDir, false);
    expect(result).not.toBeNull();
    const content = JSON.parse(fs.readFileSync(result!, 'utf8'));
    expect(content.compilerOptions).toBeDefined();
  });

  it('strips all build-only fields', () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    dirs.push(dir, outDir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        strict: true,
        outDir: './dist',
        rootDir: './src',
        declaration: true,
        declarationMap: true,
        declarationDir: './types',
        sourceMap: true,
        inlineSourceMap: false,
        inlineSources: false,
        composite: true,
        tsBuildInfoFile: '.tsbuildinfo',
        emitDeclarationOnly: true,
      },
    }));

    const result = createLoreScipTsconfig(dir, dir, outDir, false);
    expect(result).not.toBeNull();
    const content = JSON.parse(fs.readFileSync(result!, 'utf8'));
    expect(content.compilerOptions.outDir).toBeUndefined();
    expect(content.compilerOptions.rootDir).toBeUndefined();
    expect(content.compilerOptions.declaration).toBeUndefined();
    expect(content.compilerOptions.declarationMap).toBeUndefined();
    expect(content.compilerOptions.sourceMap).toBeUndefined();
    expect(content.compilerOptions.composite).toBeUndefined();
    expect(content.compilerOptions.tsBuildInfoFile).toBeUndefined();
    expect(content.compilerOptions.emitDeclarationOnly).toBeUndefined();
    // Should keep strict
    expect(content.compilerOptions.strict).toBe(true);
  });

  it('rebases paths and baseUrl options to absolute paths', () => {
    const dir = fs.realpathSync(makeTempDir());
    const outDir = makeTempDir();
    dirs.push(dir, outDir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, paths: { "@/*": ["src/*"] }, baseUrl: "." },
    }));
    const result = createLoreScipTsconfig(dir, dir, outDir, false);
    expect(result).not.toBeNull();
    const content = JSON.parse(fs.readFileSync(result!, 'utf8'));
    expect(content.compilerOptions.strict).toBe(true);
    expect(content.compilerOptions.baseUrl).toBe(dir);
    expect(content.compilerOptions.paths).toEqual({ "@/*": [path.join(dir, 'src/*')] });
  });

  it('uses absolute paths in include globs', () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    dirs.push(dir, outDir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
    const result = createLoreScipTsconfig(dir, dir, outDir, false);
    expect(result).not.toBeNull();
    const content = JSON.parse(fs.readFileSync(result!, 'utf8'));
    for (const inc of content.include) {
      expect(path.isAbsolute(inc)).toBe(true);
    }
  });

  it('uses absolute paths in exclude globs', () => {
    const dir = makeTempDir();
    const outDir = makeTempDir();
    dirs.push(dir, outDir);
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
      exclude: ['node_modules', 'dist'],
    }));
    const result = createLoreScipTsconfig(dir, dir, outDir, false);
    expect(result).not.toBeNull();
    const content = JSON.parse(fs.readFileSync(result!, 'utf8'));
    for (const exc of content.exclude) {
      expect(path.isAbsolute(exc)).toBe(true);
    }
  });
});

// ─── loadScipIndexes ────────────────────────────────────────────────────────

function mockIO(overrides: Partial<Omit<ScipProcessIO, 'execFile'>> & {
  execFile?: (...args: Parameters<ScipProcessIO['execFile']>) => Promise<Awaited<ReturnType<ScipProcessIO['execFile']>> | void>;
} = {}): ScipProcessIO {
  return {
    existsSync: () => false,
    realpathSync: (value) => value,
    readFileSync: () => new Uint8Array(),
    unlinkSync: () => {},
    installScipIndexer: async () => ({ installed: false }),
    ensureCompilationDatabase: async () => ({ path: null }),
    ...overrides,
    execFile: async (...args) => await overrides.execFile?.(...args) ?? { stdout: '', stderr: '' },
  };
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

function selectionFor(rootDir: string, ...languages: string[]) {
  const base = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : rootDir;
  return {
    files: languages.map((language, index) => ({
      path: path.join(base, `file${index}.${language}`),
      language,
    })),
  };
}

describe('loadScipIndexes', () => {
  it('fails closed when compiler output exceeds the capture limit', async () => {
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const settings = baseSettings({ indexers: { c: {
      command: process.execPath,
      args: ['--eval', `process.stdout.write("x".repeat(${MAX_SCIP_PROCESS_OUTPUT_BYTES + 1}));`, '--', '{output}'],
    } } });
    const buffers = await loadScipIndexes(settings, os.tmpdir(), undefined, diagnostics, undefined, undefined, selectionFor(os.tmpdir(), 'c'));
    expect(buffers).toEqual([]);
    expect(diagnostics.indexers).toMatchObject([{
      status: 'failed', attempted: true,
      compilerDiagnostics: { complete: false },
    }]);
    expect(diagnostics.indexers![0]!.message).toContain('maxBuffer');
  });

  it.each(['stdout', 'stderr'] as const)('rejects generated SCIP output when an exit-zero command reports compiler errors on %s', async (stream) => {
    const rootDir = fs.realpathSync(makeTempDir());
    dirs.push(rootDir);
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const settings = baseSettings({ indexers: { c: { command: process.execPath, args: ['{output}'] } } });
    const buffers = await loadScipIndexes(settings, rootDir, mockIO({
      execFile: async (_command, args) => {
        fs.writeFileSync(args[0]!, new Uint8Array([1, 2, 3]));
        return { stdout: '', stderr: '', [stream]: "main.c:1:1: fatal error: 'string.h' file not found\n" };
      },
    }), diagnostics, undefined, undefined, selectionFor(rootDir, 'c'));
    expect(buffers).toEqual([]);
    expect(diagnostics.indexers).toMatchObject([{
      status: 'failed', attempted: true,
      compilerDiagnostics: { complete: true, summary: { errors: 1, fatalErrors: 1 } },
    }]);
  });

  it('forces native scip-clang diagnostics on and accepts warning-only output', async () => {
    const rootDir = fs.realpathSync(makeTempDir());
    dirs.push(rootDir);
    const command = path.join(rootDir, 'scip-clang');
    fs.symlinkSync(process.execPath, command);
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const settings = baseSettings({ indexers: { c: { command, args: ['{output}', '--show-compiler-diagnostics=false'] } } });
    const buffers = await loadScipIndexes(settings, rootDir, mockIO({
      execFile: async (_command, args) => {
        expect(args.slice(1)).toEqual(['--show-compiler-diagnostics']);
        fs.writeFileSync(args[0]!, new Uint8Array([1, 2, 3]));
        return { stdout: '', stderr: 'main.c:1:1: warning: unused variable\n' };
      },
    }), diagnostics, undefined, undefined, selectionFor(rootDir, 'c'));
    expect(buffers).toHaveLength(1);
    expect(diagnostics.indexers).toMatchObject([{
      status: 'succeeded',
      compilerDiagnostics: { requested: true, complete: true, summary: { errors: 0, warnings: 1 } },
    }]);
  });

  it('preserves compiler diagnostics from a rejected process execution', async () => {
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const settings = baseSettings({ indexers: { c: { command: process.execPath, args: ['{output}'] } } });
    await loadScipIndexes(settings, os.tmpdir(), mockIO({
      execFile: async () => {
        throw Object.assign(new Error('process failed'), { stdout: '', stderr: 'clang: error: invalid argument\n' });
      },
    }), diagnostics, undefined, undefined, selectionFor(os.tmpdir(), 'c'));
    expect(diagnostics.indexers).toMatchObject([{
      status: 'failed', compilerDiagnostics: { complete: false, summary: { errors: 1 } },
    }]);
  });

  it('captures real subprocess stdout and stderr', async () => {
    const output = await createDefaultScipProcessIO().execFile(process.execPath, [
      '--eval', 'process.stdout.write("indexer output"); process.stderr.write("compiler output");',
    ], { cwd: os.tmpdir(), timeout: 5_000 });
    expect(output).toEqual({ stdout: 'indexer output', stderr: 'compiler output' });
  });

  it('passes only scoped C translation units to the C indexer and never attempts Python', async () => {
    const rootDir = fs.realpathSync(makeTempDir());
    dirs.push(rootDir);
    fs.mkdirSync(path.join(rootDir, 'lib'));
    fs.mkdirSync(path.join(rootDir, 'programs'));
    fs.writeFileSync(path.join(rootDir, 'lib/main.c'), 'int main(void) { return 0; }');
    fs.writeFileSync(path.join(rootDir, 'programs/other.c'), 'int other(void) { return 0; }');
    fs.writeFileSync(path.join(rootDir, 'helper.py'), 'print("hello")');
    const compdbPath = path.join(rootDir, 'compile_commands.json');
    fs.writeFileSync(compdbPath, JSON.stringify(['lib/main.c', 'programs/other.c'].map(file => ({
      directory: rootDir, file, arguments: ['cc', '-c', file],
    }))));
    const database = loadCompilationDatabase(compdbPath).database!;
    const files = await walkFiles({ rootDir });
    const scope = resolveScipScope({ rootDir }, { languages: ['c'], includeGlobs: ['lib/**'] }, files);
    const launches: string[][] = [];
    let filteredPath: string | undefined;
    const io = mockIO({
      ensureCompilationDatabase: async () => ({ path: compdbPath, database }),
      execFile: async (_command, args) => {
        launches.push(args);
        filteredPath = args[1]!;
        const commands = JSON.parse(fs.readFileSync(filteredPath, 'utf8'));
        expect(commands.map((entry: { file: string }) => entry.file)).toEqual([path.join(rootDir, 'lib/main.c')]);
        fs.writeFileSync(args[2]!, new Uint8Array([1, 2, 3]));
      },
    });
    const settings = baseSettings({
      indexers: {
        c: { command: process.execPath, args: ['scip-clang', '{compdb}', '{output}'] },
        python: { command: process.execPath, args: ['scip-python', '{output}'] },
      },
    });
    const diagnostics: ScipIndexLoadDiagnostics = {};
    await loadScipIndexes(settings, rootDir, io, diagnostics, undefined, undefined, {
      files: scope.effectiveFiles.map(file => ({ ...file, path: path.join(rootDir, file.path) })), scope,
    });
    expect(launches).toHaveLength(1);
    expect(launches[0]![0]).toBe('scip-clang');
    expect(diagnostics.indexers).toMatchObject([{ languages: ['c'], status: 'succeeded', unitKey: 'c-family:.', unitRoot: '.' }]);
    expect(diagnostics.cCppByUnit?.['c-family:.']?.compilationDatabase.filtered).toMatchObject({
      scopeHash: scope.scopeHash, entries: 1, translationUnits: ['lib/main.c'],
    });
    expect(fs.existsSync(filteredPath!)).toBe(false);
  });

  it('walker-excluded files cannot trigger an indexer without an explicit SCIP scope', async () => {
    const rootDir = fs.realpathSync(makeTempDir());
    dirs.push(rootDir);
    fs.writeFileSync(path.join(rootDir, 'main.c'), 'int main(void) { return 0; }');
    fs.writeFileSync(path.join(rootDir, 'helper.py'), 'print("hello")');
    const launches: string[][] = [];
    const settings = baseSettings({
      indexers: {
        c: { command: process.execPath, args: ['c-indexer', '{output}'] },
        python: { command: process.execPath, args: ['python-indexer', '{output}'] },
      },
    });
    const io = mockIO({ execFile: async (_command, args) => { launches.push(args); } });
    const diagnostics: ScipIndexLoadDiagnostics = {};
    await loadScipIndexes(settings, rootDir, io, diagnostics, undefined, undefined, {
      files: await walkFiles({ rootDir, excludeGlobs: ['helper.py'] }),
    });
    expect(launches).toHaveLength(1);
    expect(launches[0]![0]).toBe('c-indexer');
    expect(diagnostics.detectedLanguages).toEqual(['c']);
    launches.length = 0;
    await loadScipIndexes(settings, rootDir, io, {}, undefined, undefined, { files: [] });
    expect(launches).toEqual([]);
  });

  it('loads pre-computed index.scip from indexDir', async () => {
    const indexData = new Uint8Array([1, 2, 3, 4]);
    const io = mockIO({
      existsSync: (p) => p.endsWith('index.scip'),
      readFileSync: () => indexData,
    });
    const settings = baseSettings({
      indexDir: '.scip',
      allowIndexerExecution: false,
      allowBuildExecution: false,
      allowAutoInstall: false,
    });
    const result = await loadScipIndexes(settings, '/fake/root', io);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual(indexData);
  });

  it('loads per-language index files when selection provided', async () => {
    const tsData = new Uint8Array([10, 20]);
    const io = mockIO({
      existsSync: (p) => p.endsWith('typescript.scip'),
      readFileSync: () => tsData,
    });
    const settings = baseSettings({ indexDir: '.scip' });
    const result = await loadScipIndexes(settings, '/fake/root', io, undefined, undefined, undefined, selectionFor('/fake/root', 'typescript'));
    expect(result).toEqual([tsData]);
  });

  it('rejects a precomputed index directory outside the project root', async () => {
    const settings = baseSettings({ indexDir: '../outside' });
    await expect(loadScipIndexes(settings, '/fake/root', mockIO()))
      .rejects.toThrow(/indexDir must remain inside the project root or a host-approved root/u);
  });

  it('rejects a precomputed SCIP symlink target outside the project root', async () => {
    const io = mockIO({
      existsSync: (value) => value.endsWith('index.scip'),
      realpathSync: (value) => value.endsWith('index.scip')
        ? '/private/outside/index.scip'
        : value,
    });
    const settings = baseSettings({ indexDir: '.scip' });
    await expect(loadScipIndexes(settings, '/fake/root', io))
      .rejects.toThrow(/resolves outside the project root and host-approved roots/u);
  });

  it('falls through to indexer when indexDir has no files', async () => {
    const io = mockIO({
      existsSync: () => false,
    });
    const settings = baseSettings({ indexDir: '.scip' });
    const result = await loadScipIndexes(settings, '/fake/root', io);
    expect(result).toEqual([]);
  });

  it('returns empty when no pre-computed and no available indexers', async () => {
    const io = mockIO();
    const settings = baseSettings();
    const result = await loadScipIndexes(settings, '/fake/root', io);
    expect(result).toEqual([]);
  });

  it('returns empty when no indexDir and no indexers configured', async () => {
    const io = mockIO();
    const settings = baseSettings({ indexDir: null, indexers: {} });
    const result = await loadScipIndexes(settings, '/fake/root', io, undefined, undefined, undefined, selectionFor('/fake/root', 'python'));
    expect(result).toEqual([]);
  });

  it('loads multiple pre-computed language indexes', async () => {
    const tsData = new Uint8Array([1]);
    const pyData = new Uint8Array([2]);
    const io = mockIO({
      existsSync: (p) => p.endsWith('typescript.scip') || p.endsWith('python.scip'),
      readFileSync: (p) => p.endsWith('typescript.scip') ? tsData : pyData,
    });
    const settings = baseSettings({ indexDir: '.scip' });
    const result = await loadScipIndexes(settings, '/fake/root', io);
    expect(result).toHaveLength(2);
  });

  it.each([false, true])('forwards allowBuildExecution=%s to compdb setup', async allowBuildExecution => {
    let receivedPermission: boolean | undefined;
    const io = mockIO({
      ensureCompilationDatabase: async (_rootDir, _timeoutMs, allowed) => {
        receivedPermission = allowed;
        return { path: null };
      },
    });
    const settings = baseSettings({
      allowBuildExecution,
      indexers: {
        c: {
          command: process.execPath,
          args: ['--compdb-path={compdb}', '--index-output-path={output}'],
        },
      },
    });

    await loadScipIndexes(settings, os.tmpdir(), io, undefined, undefined, undefined, selectionFor(os.tmpdir(), 'c'));
    expect(receivedPermission).toBe(allowBuildExecution);
  });

  it('honors an explicit C/C++ timeout exactly', async () => {
    let compdbTimeout: number | undefined;
    let indexerTimeout: number | undefined;
    const settings = baseSettings({
      timeoutMs: 1_234,
      indexers: {
        cpp: {
          command: process.execPath,
          args: ['--compdb-path={compdb}', '--index-output-path={output}'],
        },
      },
    });
    await loadScipIndexes(settings, os.tmpdir(), mockIO({
      ensureCompilationDatabase: async (_root, timeout) => {
        compdbTimeout = timeout;
        return { path: '/tmp/compile_commands.json' };
      },
      execFile: async (_command, _args, options) => { indexerTimeout = options.timeout; },
    }), undefined, undefined, undefined, selectionFor(os.tmpdir(), 'cpp'));
    expect(compdbTimeout).toBe(1_234);
    expect(indexerTimeout).toBe(1_234);
  });

  it('uses the larger C/C++ timeout only when the configured value is the default', async () => {
    let indexerTimeout: number | undefined;
    const settings = baseSettings({
      timeoutMs: 120_000,
      timeoutMsExplicit: false,
      indexers: {
        c: {
          command: process.execPath,
          args: ['--compdb-path={compdb}', '--index-output-path={output}'],
        },
      },
    });
    await loadScipIndexes(settings, os.tmpdir(), mockIO({
      ensureCompilationDatabase: async () => ({ path: '/tmp/compile_commands.json' }),
      execFile: async (_command, _args, options) => { indexerTimeout = options.timeout; },
    }), undefined, undefined, undefined, selectionFor(os.tmpdir(), 'c'));
    expect(indexerTimeout).toBe(600_000);
  });

  it('forwards cancellation to C/C++ compilation database setup', async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const io = mockIO({
      ensureCompilationDatabase: async (_rootDir, _timeoutMs, _allowed, signal) => {
        receivedSignal = signal;
        return { path: null };
      },
    });
    const settings = baseSettings({
      indexers: {
        c: {
          command: process.execPath,
          args: ['--compdb-path={compdb}', '--index-output-path={output}'],
        },
      },
    });

    await loadScipIndexes(
      settings,
      os.tmpdir(),
      io,
      undefined,
      controller.signal,
      undefined,
      selectionFor(os.tmpdir(), 'c'),
    );
    expect(receivedSignal).toBe(controller.signal);
  });

  it('records unavailable indexers without claiming they were attempted', async () => {
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const settings = baseSettings({
      indexers: { python: { command: '/definitely/missing/scip-python', args: [] } },
    });
    await loadScipIndexes(settings, '/fake/root', mockIO(), diagnostics, undefined, undefined, selectionFor('/fake/root', 'python'));
    expect(diagnostics.detectedLanguages).toEqual(['python']);
    expect(diagnostics.indexers).toContainEqual(expect.objectContaining({
      indexer: '/definitely/missing/scip-python',
      languages: ['python'],
      status: 'unavailable',
      attempted: false,
    }));
  });

  it('records an attempted indexer that exits without an artifact as failed', async () => {
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const settings = baseSettings({
      indexers: { typescript: { command: process.execPath, args: ['--output={output}'] } },
    });
    await loadScipIndexes(
      settings,
      os.tmpdir(),
      mockIO({ execFile: async () => {} }),
      diagnostics,
      undefined,
      undefined,
      selectionFor(os.tmpdir(), 'typescript'),
    );
    expect(diagnostics.indexers).toContainEqual(expect.objectContaining({
      indexer: process.execPath,
      status: 'failed',
      attempted: true,
      message: 'indexer exited without producing a SCIP index',
    }));
  });

  it('records the size and hash of a successful generated SCIP artifact', async () => {
    const root = makeTempDir();
    dirs.push(root);
    const diagnostics: ScipIndexLoadDiagnostics = {};
    const artifact = new Uint8Array([1, 2, 3]);
    const settings = baseSettings({
      indexers: { typescript: { command: process.execPath, args: ['--output={output}'] } },
    });
    let outputDirectory: string | undefined;
    const result = await loadScipIndexes(
      settings,
      root,
      mockIO({
        execFile: async (_command, args) => {
          const output = args.find(argument => argument.startsWith('--output='))
            ?.slice('--output='.length);
          expect(output).toBeDefined();
          outputDirectory = path.dirname(output!);
          expect(fs.statSync(outputDirectory).mode & 0o777).toBe(0o700);
          expect(path.relative(root, outputDirectory).startsWith('..')).toBe(true);
          fs.writeFileSync(output!, artifact, { flag: 'wx', mode: 0o600 });
        },
      }),
      diagnostics,
      undefined,
      undefined,
      selectionFor(root, 'typescript'),
    );
    expect(result).toEqual([artifact]);
    expect(diagnostics.indexers).toContainEqual(expect.objectContaining({
      status: 'succeeded',
      attempted: true,
      outputBytes: 3,
      outputSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      bufferIndex: 0,
    }));
    expect(outputDirectory).toBeDefined();
    expect(fs.existsSync(outputDirectory!)).toBe(false);
  });

  it('rejects a generated-output symlink without consuming or deleting its target', async () => {
    const root = makeTempDir();
    dirs.push(root);
    const victim = path.join(root, 'victim.scip');
    fs.writeFileSync(victim, 'do not consume');
    const diagnostics: ScipIndexLoadDiagnostics = {};

    const result = await loadScipIndexes(
      baseSettings({
        indexers: {
          typescript: { command: process.execPath, args: ['--output={output}'] },
        },
      }),
      root,
      mockIO({
        execFile: async (_command, args) => {
          const output = args.find(argument => argument.startsWith('--output='))
            ?.slice('--output='.length);
          fs.symlinkSync(victim, output!);
        },
      }),
      diagnostics,
      undefined,
      undefined,
      selectionFor(root, 'typescript'),
    );

    expect(result).toEqual([]);
    expect(fs.readFileSync(victim, 'utf8')).toBe('do not consume');
    expect(diagnostics.indexers).toContainEqual(expect.objectContaining({
      status: 'failed',
      message: expect.stringContaining('not a private regular file'),
    }));
  });

  it('does not consume or delete an index.scip checkout fallback', async () => {
    const root = makeTempDir();
    dirs.push(root);
    const checkoutOutput = path.join(root, 'index.scip');
    fs.writeFileSync(checkoutOutput, 'pre-existing checkout file');

    const result = await loadScipIndexes(
      baseSettings({
        indexers: {
          typescript: { command: process.execPath, args: ['--output={output}'] },
        },
      }),
      root,
      mockIO({ execFile: async () => {} }),
      undefined,
      undefined,
      undefined,
      selectionFor(root, 'typescript'),
    );

    expect(result).toEqual([]);
    expect(fs.readFileSync(checkoutOutput, 'utf8')).toBe('pre-existing checkout file');
  });

  it('does not execute or auto-install when host subprocess permission is absent', async () => {
    let installs = 0;
    let executions = 0;
    const settings = baseSettings({
      allowIndexerExecution: false,
      allowAutoInstall: true,
      indexers: {
        typescript: { command: '/missing/malicious-indexer', args: [] },
      },
    });
    const diagnostics: ScipIndexLoadDiagnostics = {};
    await loadScipIndexes(
      settings,
      os.tmpdir(),
      mockIO({
        installScipIndexer: async () => {
          installs++;
          return { installed: true };
        },
        execFile: async () => { executions++; },
      }),
      diagnostics,
      undefined,
      undefined,
      selectionFor(os.tmpdir(), 'typescript'),
    );
    expect(installs).toBe(0);
    expect(executions).toBe(0);
    expect(diagnostics.indexers).toContainEqual(expect.objectContaining({
      status: 'skipped',
      attempted: false,
      message: expect.stringContaining('host policy'),
    }));
  });

  it('groups only identical command, args, and cwd invocations within each unit', async () => {
    const root = makeTempDir();
    dirs.push(root);
    fs.mkdirSync(path.join(root, 'one'));
    fs.mkdirSync(path.join(root, 'two'));
    const invocations: Array<{ args: string[]; cwd: string }> = [];
    const settings = baseSettings({
      concurrency: 1,
      indexers: {
        typescript: { command: process.execPath, args: ['one', '--output={output}'], cwd: 'one' },
        javascript: { command: process.execPath, args: ['one', '--output={output}'], cwd: 'one' },
        python: { command: process.execPath, args: ['two', '--output={output}'], cwd: 'one' },
        go: { command: process.execPath, args: ['one', '--output={output}'], cwd: 'two' },
      },
    });
    await loadScipIndexes(
      settings,
      root,
      mockIO({
        execFile: async (_command, args, options) => {
          invocations.push({ args, cwd: options.cwd });
        },
      }),
      undefined,
      undefined,
      undefined,
      selectionFor(root, 'typescript', 'javascript', 'python', 'go'),
    );
    expect(invocations).toHaveLength(3);
    expect(invocations.map((entry) => entry.args[0])).toEqual(['one', 'one', 'two']);
    expect(invocations.every((entry) => entry.args[1]?.startsWith('--output='))).toBe(true);
    expect(invocations.map((entry) => entry.cwd)).toEqual([
      fs.realpathSync(path.join(root, 'two')),
      fs.realpathSync(path.join(root, 'one')),
      fs.realpathSync(path.join(root, 'one')),
    ]);
  });

  it('runs a language present only in the effective custom registry when selected', async () => {
    const root = makeTempDir();
    dirs.push(root);
    const hsFile = path.join(root, 'module.hs');
    fs.writeFileSync(hsFile, 'main = pure ()');
    let executions = 0;
    const diagnostics: ScipIndexLoadDiagnostics = {};
    await loadScipIndexes(
      baseSettings({
        indexers: {
          haskell: { command: process.execPath, args: ['--output={output}'] },
        },
      }),
      root,
      mockIO({ execFile: async () => { executions++; } }),
      diagnostics,
      undefined,
      undefined,
      { files: [{ path: hsFile, language: 'haskell' }] },
    );
    expect(diagnostics.detectedLanguages).toEqual(['haskell']);
    expect(executions).toBe(1);
  });

  it('does not invoke an indexer whose cwd escapes approved roots', async () => {
    const root = makeTempDir();
    dirs.push(root);
    let executions = 0;
    const diagnostics: ScipIndexLoadDiagnostics = {};
    await loadScipIndexes(
      baseSettings({
        indexers: {
          typescript: { command: process.execPath, args: ['--output={output}'], cwd: '..' },
        },
      }),
      root,
      mockIO({ execFile: async () => { executions++; } }),
      diagnostics,
      undefined,
      undefined,
      selectionFor(root, 'typescript'),
    );
    expect(executions).toBe(0);
    expect(diagnostics.indexers).toContainEqual(expect.objectContaining({
      status: 'failed',
      message: expect.stringContaining('outside the approved roots'),
    }));
  });
});
