import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type CancellationSignal,
  runCli,
  SignalAbortError,
  type SignalSource,
  withSignalAbort,
} from '../src/cli.js';
import { LoreIndexingError } from '../src/index.js';
import { openLore } from '../src/query/lore-index.js';
import { LORE_VERSION } from '../src/version.js';
import { createHangingScipIndexer } from './helpers/hanging-indexer.js';
import { SymbolRole, buildScipBuffer } from './helpers/scip-fixture.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createSampleRepo(): { root: string; scipPath: string; dbPath: string } {
  const root = fs.realpathSync(makeTmpDir());
  fs.writeFileSync(join(root, 'index.ts'), 'export function greet() { return 1; }\n');
  const scipPath = join(root, 'pre.scip');
  fs.writeFileSync(scipPath, buildScipBuffer([{
    relativePath: 'index.ts',
    language: 'typescript',
    symbols: [{ symbol: 'scip-typescript npm p 1 index/greet().', displayName: 'greet', kind: 17 }],
    occurrences: [{ range: [0, 16, 21], enclosingRange: [0, 0, 0, 37], symbol: 'scip-typescript npm p 1 index/greet().', symbolRoles: SymbolRole.Definition }],
  }], { projectRoot: pathToFileURL(root).toString() }));
  return { root, scipPath, dbPath: join(root, 'out.db') };
}

describe('CLI commands', () => {
  it('prints help, rejects unknown commands and bad args, indexes, inspects status, and lists SCIP indexers', async () => {
    const logs: string[] = [];
    const errs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });

    expect(await runCli([])).toBe(0);
    expect(await runCli(['--help'])).toBe(0);
    expect(await runCli(['index', '--help'])).toBe(0);
    expect(await runCli(['mcp', '--help'])).toBe(0);
    expect(await runCli(['status', '--help'])).toBe(0);
    expect(await runCli(['install-scip', '--help'])).toBe(0);
    expect(logs.join('\n')).toContain('lore index');

    expect(await runCli(['bogus'])).toBe(1);
    expect(errs.join('\n')).toContain("unknown command 'bogus'");

    const { root, scipPath, dbPath } = createSampleRepo();

    // Invalid numeric flags
    await expect(runCli(['index', root, '--concurrency', '0'])).rejects.toThrow('--concurrency');
    await expect(runCli(['index', root, '--timeout', 'abc'])).rejects.toThrow('--timeout');
    await expect(runCli(['mcp', '--root', root, '--db', dbPath, '--http', '--port', '99999', '--no-run-indexers'])).rejects.toThrow('--port');

    // lore index --json
    const sigintBeforeIndex = process.listenerCount('SIGINT');
    const sigtermBeforeIndex = process.listenerCount('SIGTERM');
    logs.length = 0;
    expect(await runCli(['index', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers', '--concurrency', '2', '--timeout', '5000', '--json'])).toBe(0);
    expect(process.listenerCount('SIGINT')).toBe(sigintBeforeIndex);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBeforeIndex);
    const idxOut = JSON.parse(logs.join('\n')) as { files: number; symbols: number };
    expect(idxOut.files).toBe(1);
    expect(idxOut.symbols).toBe(1);

    // lore index (human summary)
    logs.length = 0;
    expect(await runCli(['index', '--root', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers'])).toBe(0);
    expect(logs.join('\n')).toContain('Symbols: 1');

    // lore status (human & json)
    logs.length = 0;
    expect(await runCli(['status', '--db', dbPath])).toBe(0);
    expect(logs.join('\n')).toContain('Symbols:    1');

    logs.length = 0;
    expect(await runCli(['status', '--db', dbPath, '--json'])).toBe(0);
    const statusJson = JSON.parse(logs.join('\n')) as { symbols: number; coveragePercent: number };
    expect(statusJson.symbols).toBe(1);
    expect(statusJson.coveragePercent).toBe(100);

    // lore mcp without DB or --root -> error exit 1
    errs.length = 0;
    expect(await runCli(['mcp', '--db', join(root, 'missing.db')])).toBe(1);
    expect(errs.join('\n')).toContain('Lore database not found');

    // lore mcp --http auto-indexes when DB does not exist yet and shuts down cleanly on SIGINT
    const autoDb = join(root, 'auto.db');
    const mcpSignals = new EventEmitter();
    logs.length = 0;
    const mcpPromise = runCli(
      ['mcp', '--root', root, '--db', autoDb, '--scip', scipPath, '--no-run-indexers', '--http', '--port', '0'],
      { signalSource: mcpSignals },
    );
    // Wait until URL is logged then emit SIGINT on the isolated signal source
    for (let i = 0; i < 50 && !logs.some((l) => l.includes('http://127.0.0.1:')); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const urlLine = logs.find((l) => l.includes('http://127.0.0.1:'));
    expect(urlLine).toBeDefined();
    mcpSignals.emit('SIGINT');
    expect(await mcpPromise).toBe(0);
    expect(mcpSignals.listenerCount('SIGINT')).toBe(0);
    expect(mcpSignals.listenerCount('SIGTERM')).toBe(0);
    expect(fs.existsSync(autoDb)).toBe(true);

    // lore install-scip --list & manual-only language install
    logs.length = 0;
    expect(await runCli(['install-scip', '--list'])).toBe(0);
    expect(logs.join('\n')).toContain('scip-typescript');
    expect(logs.join('\n')).toContain('scip-go');

    logs.length = 0;
    const phpCode = await runCli(['install-scip', 'php']);
    expect([0, 1]).toContain(phpCode);
    expect(logs.join('\n')).toContain('scip-php');
  });

  it('prints version via --version/-v and enforces strict flag and positional validation', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });

    expect(await runCli(['--help'])).toBe(0);
    expect(logs.join('\n')).toContain('--version');

    logs.length = 0;
    expect(await runCli(['--version'])).toBe(0);
    expect(await runCli(['-v'])).toBe(0);
    expect(logs).toEqual([LORE_VERSION, LORE_VERSION]);

    const root = fs.realpathSync(makeTmpDir());
    const dbPath = join(root, 'out.db');

    await expect(runCli(['index', root, 'extra-dir'])).rejects.toThrow('too many arguments');
    await expect(runCli(['index', root, '--root', root])).rejects.toThrow('both --root and a positional');
    await expect(runCli(['mcp', '--db', dbPath, '--port', '4321'])).rejects.toThrow('--port requires --http');
    await expect(runCli(['mcp', '--root', root, '--db', dbPath, '--concurrency', '0'])).rejects.toThrow('--concurrency');
    await expect(runCli(['mcp', '--root', root, '--db', dbPath, '--timeout', 'abc'])).rejects.toThrow('--timeout');
  });

  it('emits index progress to stderr in human mode and keeps stderr empty with --json', async () => {
    const logs: string[] = [];
    const stderrWrites: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: Uint8Array | string): boolean => {
      stderrWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });

    const { root, scipPath, dbPath } = createSampleRepo();

    // --json mode emits JSON to stdout and keeps stderr empty
    expect(await runCli(['index', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers', '--json'])).toBe(0);
    const idxOut = JSON.parse(logs.join('\n')) as { files: number; symbols: number };
    expect(idxOut.files).toBe(1);
    expect(idxOut.symbols).toBe(1);
    expect(stderrWrites).toEqual([]);

    // Human mode emits summary to stdout and progress lines only to stderr
    logs.length = 0;
    stderrWrites.length = 0;
    expect(await runCli(['index', '--root', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers'])).toBe(0);
    expect(logs.join('\n')).toContain('Symbols: 1');
    expect(logs.join('\n')).not.toContain('Discovered');
    const indexStderr = stderrWrites.join('');
    expect(indexStderr).toContain('lore: Discovered 1 file');
    expect(indexStderr).toContain('lore: Finalizing database');
    expect(indexStderr).toContain('lore: Indexed 1 file');
  });

  it('forwards --exclude, --concurrency, and --timeout on mcp --http auto-index while keeping stdout clean', async () => {
    const logs: string[] = [];
    const stderrWrites: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: Uint8Array | string): boolean => {
      stderrWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });

    const { root, scipPath } = createSampleRepo();
    fs.writeFileSync(join(root, 'ignored.ts'), 'export function skipMe() { return 2; }\n');
    const autoDb = join(root, 'auto.db');
    const mcpSignals = new EventEmitter();

    const mcpPromise = runCli(
      [
        'mcp',
        '--root',
        root,
        '--db',
        autoDb,
        '--scip',
        scipPath,
        '--no-run-indexers',
        '--exclude',
        'ignored.ts',
        '--concurrency',
        '2',
        '--timeout',
        '5000',
        '--http',
        '--port',
        '0',
      ],
      { signalSource: mcpSignals },
    );

    for (let i = 0; i < 50 && !logs.some((l) => l.includes('http://127.0.0.1:')); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const urlLine = logs.find((l) => l.includes('http://127.0.0.1:'));
    expect(urlLine).toBeDefined();
    expect(logs).toHaveLength(1);
    expect((JSON.parse(urlLine!) as { url: string }).url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);

    mcpSignals.emit('SIGINT');
    expect(await mcpPromise).toBe(0);
    expect(mcpSignals.listenerCount('SIGINT')).toBe(0);
    expect(mcpSignals.listenerCount('SIGTERM')).toBe(0);
    expect(fs.existsSync(autoDb)).toBe(true);
    expect(stderrWrites.join('')).toContain('lore: Discovered 1 file');

    const autoLore = openLore(autoDb);
    try {
      expect(autoLore.status().files).toBe(1);
    } finally {
      autoLore.close();
    }
  });

  it('supports --include and --language flags on lore index and lore mcp auto-index', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });

    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.mkdirSync(join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(join(root, 'src', 'app.ts'), 'export const a = 1;\n');
    fs.writeFileSync(join(root, 'src', 'util.py'), 'def u(): pass\n');
    fs.writeFileSync(join(root, 'scripts', 'deploy.ts'), 'export const d = 2;\n');

    const dbPath = join(root, 'filtered.db');
    expect(await runCli([
      'index',
      root,
      '--db',
      dbPath,
      '--include',
      'src/**',
      '--language',
      'typescript,python',
      '--no-run-indexers',
      '--json',
    ])).toBe(0);
    const out = JSON.parse(logs.join('\n')) as { files: number };
    expect(out.files).toBe(2);

    // Repeatable --language flag
    logs.length = 0;
    const tsOnlyDb = join(root, 'ts-only.db');
    expect(await runCli([
      'index',
      root,
      '--db',
      tsOnlyDb,
      '--include',
      'src/**',
      '--language',
      'typescript',
      '--no-run-indexers',
      '--json',
    ])).toBe(0);
    expect((JSON.parse(logs.join('\n')) as { files: number }).files).toBe(1);

    // Forwarded on lore mcp auto-index
    logs.length = 0;
    const mcpDb = join(root, 'mcp-filtered.db');
    const mcpSignals = new EventEmitter();
    const mcpPromise = runCli(
      [
        'mcp',
        '--root',
        root,
        '--db',
        mcpDb,
        '--include',
        'src/**',
        '--language',
        'python',
        '--no-run-indexers',
        '--http',
        '--port',
        '0',
      ],
      { signalSource: mcpSignals },
    );
    for (let i = 0; i < 50 && !logs.some((l) => l.includes('http://127.0.0.1:')); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    mcpSignals.emit('SIGINT');
    expect(await mcpPromise).toBe(0);

    const lore = openLore(mcpDb);
    try {
      expect(lore.search({ query: '', target: 'files' }).files.map((f) => f.path)).toEqual(['src/util.py']);
    } finally {
      lore.close();
    }
  });

  it('supports --strict on lore index', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });

    const { root, scipPath, dbPath } = createSampleRepo();

    // Fails when --no-run-indexers leaves the unit skipped without a precomputed SCIP file
    await expect(
      runCli(['index', root, '--db', dbPath, '--no-run-indexers', '--strict']),
    ).rejects.toBeInstanceOf(LoreIndexingError);
    expect(fs.existsSync(dbPath)).toBe(false);

    // Succeeds when precomputed --scip covers the discovered unit
    expect(
      await runCli(['index', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers', '--strict', '--json']),
    ).toBe(0);
    expect(fs.existsSync(dbPath)).toBe(true);
  });

  it('aborts in-flight indexing on SIGINT/SIGTERM via isolated signal source and leaves no staging DB', async () => {
    if (process.platform === 'win32') return;

    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });

    const root = fs.realpathSync(makeTmpDir());
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'index.ts'), 'export const value = 42;\n');

    const outDir = join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });

    const indexer = createHangingScipIndexer(makeTmpDir());
    const prevHome = process.env.HOME;
    process.env.HOME = indexer.fakeHome;
    try {
      // SIGINT during `lore index`
      const indexSignals = new EventEmitter();
      const indexDb = join(outDir, 'index-abort.db');
      const indexPromise = runCli(['index', root, '--db', indexDb], { signalSource: indexSignals });
      await indexer.waitForReady();
      indexSignals.emit('SIGINT');
      expect(await indexPromise).toBe(130);
      expect(errs.join('\n')).toContain('Cancelled by SIGINT');
      expect(indexSignals.listenerCount('SIGINT')).toBe(0);
      expect(indexSignals.listenerCount('SIGTERM')).toBe(0);
      expect(fs.existsSync(indexDb)).toBe(false);
      expect(fs.readdirSync(outDir).filter((f) => f.startsWith('.lore-staging-'))).toEqual([]);

      // SIGTERM during `lore mcp` auto-indexing
      indexer.kill();
      indexer.resetReady();
      errs.length = 0;
      const mcpSignals = new EventEmitter();
      const mcpDb = join(outDir, 'mcp-abort.db');
      const mcpPromise = runCli(['mcp', '--root', root, '--db', mcpDb], { signalSource: mcpSignals });
      await indexer.waitForReady();
      mcpSignals.emit('SIGTERM');
      expect(await mcpPromise).toBe(143);
      expect(errs.join('\n')).toContain('Cancelled by SIGTERM');
      expect(mcpSignals.listenerCount('SIGINT')).toBe(0);
      expect(mcpSignals.listenerCount('SIGTERM')).toBe(0);
      expect(fs.existsSync(mcpDb)).toBe(false);
      expect(fs.readdirSync(outDir).filter((f) => f.startsWith('.lore-staging-'))).toEqual([]);
    } finally {
      indexer.kill();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  }, 15_000);

  it('maps SignalAbortError from handleIndex and handleMcp to exit codes 130/143 on all platforms', async () => {
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });

    const root = fs.realpathSync(makeTmpDir());
    fs.writeFileSync(join(root, 'index.ts'), 'export const value = 42;\n');
    const outDir = join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });

    const makeImmediateSignalSource = (target: CancellationSignal): SignalSource => ({
      once(event, listener) {
        if (event === target) listener();
      },
      off() {},
    });

    const indexDb = join(outDir, 'immediate-sigint.db');
    expect(
      await runCli(['index', root, '--db', indexDb, '--no-run-indexers'], {
        signalSource: makeImmediateSignalSource('SIGINT'),
      }),
    ).toBe(130);
    expect(errs.join('\n')).toContain('Cancelled by SIGINT');
    expect(fs.existsSync(indexDb)).toBe(false);

    errs.length = 0;
    const mcpDb = join(outDir, 'immediate-sigterm.db');
    expect(
      await runCli(['mcp', '--root', root, '--db', mcpDb, '--no-run-indexers'], {
        signalSource: makeImmediateSignalSource('SIGTERM'),
      }),
    ).toBe(143);
    expect(errs.join('\n')).toContain('Cancelled by SIGTERM');
    expect(fs.existsSync(mcpDb)).toBe(false);
  });
});

describe('withSignalAbort', () => {
  it('resolves normally and removes SIGINT/SIGTERM listeners on completion', async () => {
    const signalSource = new EventEmitter();
    let seenAborted = true;
    const result = await withSignalAbort(async (signal) => {
      seenAborted = signal.aborted;
      expect(signalSource.listenerCount('SIGINT')).toBe(1);
      expect(signalSource.listenerCount('SIGTERM')).toBe(1);
      return 'done';
    }, signalSource);

    expect(result).toBe('done');
    expect(seenAborted).toBe(false);
    expect(signalSource.listenerCount('SIGINT')).toBe(0);
    expect(signalSource.listenerCount('SIGTERM')).toBe(0);
  });

  it('passes through non-signal errors unchanged and removes listeners', async () => {
    const signalSource = new EventEmitter();
    const boom = new Error('boom');

    await expect(
      withSignalAbort(async () => {
        throw boom;
      }, signalSource),
    ).rejects.toBe(boom);

    expect(signalSource.listenerCount('SIGINT')).toBe(0);
    expect(signalSource.listenerCount('SIGTERM')).toBe(0);
  });

  it('aborts with SignalAbortError (exitCode 130) on SIGINT and removes listeners', async () => {
    const signalSource = new EventEmitter();
    let capturedSignal: AbortSignal | undefined;

    const promise = withSignalAbort(
      (signal) =>
        new Promise<never>((_resolve, reject) => {
          capturedSignal = signal;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      signalSource,
    );

    expect(signalSource.listenerCount('SIGINT')).toBe(1);
    expect(signalSource.listenerCount('SIGTERM')).toBe(1);
    signalSource.emit('SIGINT');

    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SignalAbortError);
    expect(caught).toMatchObject({ signal: 'SIGINT', exitCode: 130, message: 'Cancelled by SIGINT' });
    expect(capturedSignal?.aborted).toBe(true);
    expect(capturedSignal?.reason).toBe(caught);
    expect(signalSource.listenerCount('SIGINT')).toBe(0);
    expect(signalSource.listenerCount('SIGTERM')).toBe(0);
  });

  it('aborts with SignalAbortError (exitCode 143) on SIGTERM, normalizes inner errors, and ignores subsequent signals', async () => {
    const signalSource = new EventEmitter();

    const promise = withSignalAbort(
      (signal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              // Emit a second signal before settling; first signal must win.
              signalSource.emit('SIGINT');
              reject(new Error('subprocess killed'));
            },
            { once: true },
          );
        }),
      signalSource,
    );

    signalSource.emit('SIGTERM');

    let caught: unknown;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SignalAbortError);
    expect(caught).toMatchObject({ signal: 'SIGTERM', exitCode: 143, message: 'Cancelled by SIGTERM' });
    expect(signalSource.listenerCount('SIGINT')).toBe(0);
    expect(signalSource.listenerCount('SIGTERM')).toBe(0);
  });
});
