import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { openLore } from '../src/query/lore-index.js';
import { LORE_VERSION } from '../src/version.js';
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
    expect(errs.join('\n')).toContain('Unknown command');

    const { root, scipPath, dbPath } = createSampleRepo();

    // Invalid numeric flags
    await expect(runCli(['index', root, '--concurrency', '0'])).rejects.toThrow('--concurrency');
    await expect(runCli(['index', root, '--timeout', 'abc'])).rejects.toThrow('--timeout');
    await expect(runCli(['mcp', '--root', root, '--db', dbPath, '--http', '--port', '99999', '--no-run-indexers'])).rejects.toThrow('--port');

    // lore index --json
    logs.length = 0;
    expect(await runCli(['index', root, '--db', dbPath, '--scip', scipPath, '--no-run-indexers', '--concurrency', '2', '--timeout', '5000', '--json'])).toBe(0);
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
    logs.length = 0;
    const mcpPromise = runCli(['mcp', '--root', root, '--db', autoDb, '--scip', scipPath, '--no-run-indexers', '--http', '--port', '0']);
    // Wait until URL is logged then send SIGINT
    for (let i = 0; i < 50 && !logs.some((l) => l.includes('http://127.0.0.1:')); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const urlLine = logs.find((l) => l.includes('http://127.0.0.1:'));
    expect(urlLine).toBeDefined();
    process.emit('SIGINT');
    expect(await mcpPromise).toBe(0);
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

    await expect(runCli(['index', root, 'extra-dir'])).rejects.toThrow('at most 1 positional');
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

    const mcpPromise = runCli([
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
    ]);

    for (let i = 0; i < 50 && !logs.some((l) => l.includes('http://127.0.0.1:')); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const urlLine = logs.find((l) => l.includes('http://127.0.0.1:'));
    expect(urlLine).toBeDefined();
    expect(logs).toHaveLength(1);
    expect((JSON.parse(urlLine!) as { url: string }).url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);

    process.emit('SIGINT');
    expect(await mcpPromise).toBe(0);
    expect(fs.existsSync(autoDb)).toBe(true);
    expect(stderrWrites.join('')).toContain('lore: Discovered 1 file');

    const autoLore = openLore(autoDb);
    try {
      expect(autoLore.status().files).toBe(1);
    } finally {
      autoLore.close();
    }
  });
});
