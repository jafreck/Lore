import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GOLDEN_TS_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'golden', 'ts-demo');
const GOLDEN_TS_SCIP = join(GOLDEN_TS_DIR, 'index.scip');

const tempDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function runNpm(args: string[], cwd: string): Promise<string> {
  if (process.platform === 'win32') {
    const quoted = args.map((a) => (/[\s&()<>^|"%!]/u.test(a) ? `"${a.replaceAll('"', '""')}"` : a)).join(' ');
    const { stdout } = await execFileAsync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"npm ${quoted}"`], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      windowsVerbatimArguments: true,
    });
    return stdout;
  }
  const { stdout } = await execFileAsync('npm', args, { cwd, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

describe('packaged npm tarball smoke test', () => {
  it('packs a clean tarball and verifies @jafreck/lore, @jafreck/lore/mcp, and the lore bin in an external consumer', async () => {
    const packDir = makeTmpDir('lore-pack-');
    const packJsonRaw = await runNpm(['pack', '--json', '--pack-destination', packDir], REPO_ROOT);
    const packParsed = JSON.parse(packJsonRaw) as
      | Array<{ filename: string; files: Array<{ path: string }> }>
      | Record<string, { filename: string; files: Array<{ path: string }> }>;
    const packEntry = Array.isArray(packParsed) ? packParsed[0]! : Object.values(packParsed)[0]!;
    const tarballName = packEntry.filename;
    const packedFiles = new Set(packEntry.files.map((f) => f.path));

    // Verify public build artifacts are included and dev/test files do not leak
    expect(packedFiles.has('dist/index.js')).toBe(true);
    expect(packedFiles.has('dist/index.d.ts')).toBe(true);
    expect(packedFiles.has('dist/mcp.js')).toBe(true);
    expect(packedFiles.has('dist/mcp.d.ts')).toBe(true);
    expect(packedFiles.has('dist/cli.js')).toBe(true);
    expect([...packedFiles].some((p) => p.startsWith('src/') || p.startsWith('tests/'))).toBe(false);

    const tarballPath = join(packDir, tarballName);
    const consumerDir = makeTmpDir('lore-consumer-');
    fs.writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'lore-smoke-consumer', type: 'module', private: true }, null, 2),
    );

    await runNpm(['install', '--no-audit', '--no-fund', tarballPath], consumerDir);

    // 1. Verify library entrypoints (`@jafreck/lore` and `@jafreck/lore/mcp`)
    const dbPath = join(consumerDir, 'smoke.db');
    const scriptPath = join(consumerDir, 'verify.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        "import assert from 'node:assert/strict';",
        "import { indexCodebase, openLore, LORE_VERSION } from '@jafreck/lore';",
        "import { createLoreMcpServer, LoreHttpServer } from '@jafreck/lore/mcp';",
        '',
        "assert.notEqual(LORE_VERSION, '0.0.0');",
        `const summary = await indexCodebase({ rootDir: ${JSON.stringify(GOLDEN_TS_DIR)}, dbPath: ${JSON.stringify(dbPath)}, scipFiles: [${JSON.stringify(GOLDEN_TS_SCIP)}], runIndexers: false });`,
        'assert.equal(summary.files, 2);',
        'assert.equal(summary.scipIndexedFiles, 2);',
        'const lore = openLore(summary.dbPath);',
        'try {',
        "  const trace = lore.trace({ from: { name: 'run' }, to: { name: 'validateFormat' } });",
        '  assert.equal(trace.found, true);',
        '  const mcp = createLoreMcpServer(lore);',
        '  assert.ok(mcp);',
        '  const http = new LoreHttpServer(lore);',
        '  assert.ok(http);',
        '} finally {',
        '  lore.close();',
        '}',
        "console.log('LIBRARY_EXPORTS_OK');",
      ].join('\n'),
    );

    const { stdout: libOut } = await execFileAsync(process.execPath, [scriptPath], { cwd: consumerDir });
    expect(libOut.trim()).toBe('LIBRARY_EXPORTS_OK');

    // 2. Verify installed CLI bin (`node_modules/.bin/lore`)
    const binName = process.platform === 'win32' ? 'lore.cmd' : 'lore';
    const loreBin = join(consumerDir, 'node_modules', '.bin', binName);
    expect(fs.existsSync(loreBin)).toBe(true);
    const statusJsonRaw =
      process.platform === 'win32'
        ? (
            await execFileAsync(
              process.env.ComSpec || 'cmd.exe',
              ['/d', '/s', '/c', `""${loreBin}" status --db "${dbPath}" --json"`],
              { cwd: consumerDir, windowsVerbatimArguments: true },
            )
          ).stdout
        : (await execFileAsync(loreBin, ['status', '--db', dbPath, '--json'], { cwd: consumerDir })).stdout;
    const statusJson = JSON.parse(statusJsonRaw) as { files: number; coveragePercent: number; loreVersion: string };
    expect(statusJson.files).toBe(2);
    expect(statusJson.coveragePercent).toBe(100);
    expect(statusJson.loreVersion).not.toBe('0.0.0');

    // 3. Verify installed `lore mcp` bin over real stdio JSON-RPC
    //    On POSIX, spawn `node_modules/.bin/lore` directly to verify the shebang & executable mode.
    const cliEntry = join(consumerDir, 'node_modules', '@jafreck', 'lore', 'dist', 'cli.js');
    const transport = new StdioClientTransport(
      process.platform === 'win32'
        ? {
            command: process.execPath,
            args: [cliEntry, 'mcp', '--db', dbPath],
            cwd: consumerDir,
            stderr: 'pipe',
          }
        : {
            command: loreBin,
            args: ['mcp', '--db', dbPath],
            cwd: consumerDir,
            stderr: 'pipe',
          },
    );
    const client = new Client({ name: 'pack-smoke-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(6);
    } finally {
      await client.close();
    }
  });
});
