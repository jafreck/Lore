import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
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

    const root = fs.realpathSync(makeTmpDir());
    fs.writeFileSync(join(root, 'index.ts'), 'export function greet() { return 1; }\n');
    const scipPath = join(root, 'pre.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([{
      relativePath: 'index.ts',
      language: 'typescript',
      symbols: [{ symbol: 'scip-typescript npm p 1 index/greet().', displayName: 'greet', kind: 17 }],
      occurrences: [{ range: [0, 16, 21], enclosingRange: [0, 0, 0, 37], symbol: 'scip-typescript npm p 1 index/greet().', symbolRoles: SymbolRole.Definition }],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, 'out.db');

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
    const sigintBeforeMcp = process.listenerCount('SIGINT');
    const sigtermBeforeMcp = process.listenerCount('SIGTERM');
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
    expect(process.listenerCount('SIGINT')).toBe(sigintBeforeMcp);
    expect(process.listenerCount('SIGTERM')).toBe(sigtermBeforeMcp);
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

  it('aborts in-flight indexing on SIGINT/SIGTERM, removes signal listeners, and leaves no staging DB', async () => {
    if (process.platform === 'win32') return;

    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });

    const root = fs.realpathSync(makeTmpDir());
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'index.ts'), 'export const value = 42;\n');

    const outDir = join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });

    const fakeHome = fs.realpathSync(makeTmpDir());
    const binDir = join(fakeHome, '.lore', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const readyFile = join(fakeHome, 'indexer.pid');
    const fakeIndexer = join(binDir, 'scip-typescript');
    const escapedReady = readyFile.replaceAll("'", "'\\''");
    fs.writeFileSync(fakeIndexer, `#!/bin/sh\necho "$$" > '${escapedReady}'\nexec sleep 30\n`, { mode: 0o755 });

    const killFakeIndexer = (): void => {
      if (!fs.existsSync(readyFile)) return;
      const pid = Number(fs.readFileSync(readyFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
      }
    };

    const waitForReady = async (): Promise<void> => {
      for (let i = 0; i < 200 && !fs.existsSync(readyFile); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fs.existsSync(readyFile)).toBe(true);
    };

    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    try {
      const sigintBefore = process.listenerCount('SIGINT');
      const sigtermBefore = process.listenerCount('SIGTERM');

      // SIGINT during `lore index`
      const indexDb = join(outDir, 'index-abort.db');
      const indexPromise = runCli(['index', root, '--db', indexDb]);
      await waitForReady();
      process.emit('SIGINT');
      expect(await indexPromise).toBe(130);
      expect(errs.join('\n')).toContain('Cancelled by SIGINT');
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
      expect(fs.existsSync(indexDb)).toBe(false);
      expect(fs.readdirSync(outDir).filter((f) => f.startsWith('.lore-staging-'))).toEqual([]);

      // SIGTERM during `lore mcp` auto-indexing
      killFakeIndexer();
      fs.rmSync(readyFile, { force: true });
      errs.length = 0;
      const mcpDb = join(outDir, 'mcp-abort.db');
      const mcpPromise = runCli(['mcp', '--root', root, '--db', mcpDb]);
      await waitForReady();
      process.emit('SIGTERM');
      expect(await mcpPromise).toBe(143);
      expect(errs.join('\n')).toContain('Cancelled by SIGTERM');
      expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
      expect(process.listenerCount('SIGTERM')).toBe(sigtermBefore);
      expect(fs.existsSync(mcpDb)).toBe(false);
      expect(fs.readdirSync(outDir).filter((f) => f.startsWith('.lore-staging-'))).toEqual([]);
    } finally {
      killFakeIndexer();
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  }, 15_000);
});
