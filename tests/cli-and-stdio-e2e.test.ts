import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHangingScipIndexer } from './helpers/hanging-indexer.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_CLI = join(REPO_ROOT, 'dist', 'cli.js');
const GOLDEN_TS_DIR = join(REPO_ROOT, 'tests', 'fixtures', 'golden', 'ts-demo');
const GOLDEN_TS_SCIP = join(GOLDEN_TS_DIR, 'index.scip');

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-cli-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

beforeAll(() => {
  if (!fs.existsSync(DIST_CLI)) {
    throw new Error(`Compiled CLI not found at ${DIST_CLI}. Run \`npm run build\` before running tests.`);
  }
});

function parseToolJson(res: unknown): Record<string, unknown> {
  const items = (res as { content: Array<{ type: string; text: string }> }).content;
  return JSON.parse(items[0]!.text) as Record<string, unknown>;
}

describe('compiled CLI binary & real stdio MCP server', () => {
  it('executes dist/cli.js as a child process for help, index, status, and error exit codes', async () => {
    const { stdout: helpOut } = await execFileAsync(process.execPath, [DIST_CLI, '--help']);
    expect(helpOut).toContain('Usage: lore');
    expect(helpOut).toContain('index [options] [root]');
    expect(helpOut).toContain('mcp [options]');

    const { stdout: searchHelpOut } = await execFileAsync(process.execPath, [DIST_CLI, 'search', '--help']);
    expect(searchHelpOut).toContain('Usage: lore search');
    expect(searchHelpOut).toContain('--exported-only');
    expect(searchHelpOut).not.toContain('--directory-depth');

    // Unknown command exits non-zero
    let failedCode: number | string | undefined;
    try {
      await execFileAsync(process.execPath, [DIST_CLI, 'not-a-command']);
    } catch (err) {
      failedCode = (err as { code?: number | string }).code;
    }
    expect(failedCode).toBe(1);

    // Index golden TS fixture via compiled CLI
    const dbPath = join(makeTmpDir(), 'cli-e2e.db');
    const { stdout: indexOut } = await execFileAsync(process.execPath, [
      DIST_CLI,
      'index',
      GOLDEN_TS_DIR,
      '--db',
      dbPath,
      '--scip',
      GOLDEN_TS_SCIP,
      '--no-run-indexers',
      '--json',
    ]);
    const indexed = JSON.parse(indexOut) as { files: number; scipIndexedFiles: number; symbols: number };
    expect(indexed.files).toBe(2);
    expect(indexed.scipIndexedFiles).toBe(2);
    expect(indexed.symbols).toBeGreaterThanOrEqual(7);

    // Inspect status via compiled CLI
    const { stdout: statusOut } = await execFileAsync(process.execPath, [
      DIST_CLI,
      'status',
      '--db',
      dbPath,
      '--json',
    ]);
    const status = JSON.parse(statusOut) as { files: number; coveragePercent: number; loreVersion: string };
    expect(status.files).toBe(2);
    expect(status.coveragePercent).toBe(100);
    expect(status.loreVersion).not.toBe('0.0.0');
  });

  it('supports --version/-v, rejects --port without --http, and separates human vs --json stderr progress', async () => {
    const { stdout: helpOut } = await execFileAsync(process.execPath, [DIST_CLI, '--help']);
    expect(helpOut).toContain('--version');

    const { stdout: verOut } = await execFileAsync(process.execPath, [DIST_CLI, '--version']);
    const { stdout: shortVerOut } = await execFileAsync(process.execPath, [DIST_CLI, '-v']);
    expect(verOut.trim()).toMatch(/^\d+\.\d+\.\d+/u);
    expect(shortVerOut.trim()).toBe(verOut.trim());

    // --port without --http exits non-zero with clear error
    let portErr: { code?: number | string; stderr?: string } | undefined;
    try {
      await execFileAsync(process.execPath, [DIST_CLI, 'mcp', '--port', '4321']);
    } catch (err) {
      portErr = err as { code?: number | string; stderr?: string };
    }
    expect(portErr?.code).toBe(1);
    expect(portErr?.stderr).toContain('--port requires --http');

    // --json index keeps stderr completely empty
    const dbPath = join(makeTmpDir(), 'cli-polish-e2e.db');
    const { stdout: indexOut, stderr: indexErr } = await execFileAsync(process.execPath, [
      DIST_CLI,
      'index',
      GOLDEN_TS_DIR,
      '--db',
      dbPath,
      '--scip',
      GOLDEN_TS_SCIP,
      '--no-run-indexers',
      '--json',
    ]);
    expect(indexErr).toBe('');
    const indexed = JSON.parse(indexOut) as { files: number; scipIndexedFiles: number; symbols: number };
    expect(indexed.files).toBe(2);
    expect(indexed.scipIndexedFiles).toBe(2);
    expect(indexed.symbols).toBeGreaterThanOrEqual(7);

    // Human-readable index emits progress to stderr, not stdout
    const { stdout: humanOut, stderr: humanErr } = await execFileAsync(process.execPath, [
      DIST_CLI,
      'index',
      GOLDEN_TS_DIR,
      '--db',
      dbPath,
      '--scip',
      GOLDEN_TS_SCIP,
      '--no-run-indexers',
    ]);
    expect(humanOut).toContain('Indexed ');
    expect(humanOut).not.toContain('Discovered');
    expect(humanErr).toContain('lore: Discovered 2 files');
  });

  it('serves all 6 MCP tools cleanly over real stdin/stdout JSON-RPC with auto-indexing and clean EOF exit', async () => {
    const dbPath = join(makeTmpDir(), 'stdio-auto.db');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        DIST_CLI,
        'mcp',
        '--root',
        GOLDEN_TS_DIR,
        '--db',
        dbPath,
        '--scip',
        GOLDEN_TS_SCIP,
        '--no-run-indexers',
      ],
      stderr: 'pipe',
    });
    const client = new Client({ name: 'stdio-e2e-client', version: '1.0.0' });

    await client.connect(transport);
    try {
      expect(fs.existsSync(dbPath)).toBe(true);

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        'lore_communities',
        'lore_community_members',
        'lore_inspect',
        'lore_overview',
        'lore_relations',
        'lore_search',
        'lore_source',
        'lore_trace',
      ]);

      const ov = parseToolJson(await client.callTool({ name: 'lore_overview', arguments: {} }));
      expect(ov.files).toBe(2);
      expect(ov.coveragePercent).toBe(100);

      const search = parseToolJson(await client.callTool({
        name: 'lore_search',
        arguments: { query: 'validateFormat' },
      }));
      const hits = search.symbols as Array<{ id: string; name: string }>;
      expect(hits[0]?.name).toBe('validateFormat');

      const inspect = parseToolJson(await client.callTool({
        name: 'lore_inspect',
        arguments: { name: 'JwtAuth.verify', include_source: true },
      }));
      expect((inspect.symbol as { qualifiedName: string }).qualifiedName).toBe('JwtAuth.verify');
      expect((inspect.source as { content: string }).content).toContain('validateFormat(token)');

      const rels = parseToolJson(await client.callTool({
        name: 'lore_relations',
        arguments: { name: 'validateFormat', direction: 'incoming', kinds: ['call'], depth: 3 },
      }));
      expect((rels.edges as Array<{ sourceName: string }>).map((e) => e.sourceName)).toContain('run');

      const trace = parseToolJson(await client.callTool({
        name: 'lore_trace',
        arguments: { from_name: 'run', to_name: 'validateFormat' },
      }));
      expect(trace.found).toBe(true);
      expect((trace.steps as unknown[]).length).toBe(4);

      const src = parseToolJson(await client.callTool({
        name: 'lore_source',
        arguments: { symbol_id: hits[0]!.id },
      }));
      expect(src.path).toBe('src/auth.ts');
      expect(src.content).toContain('function validateFormat');
    } finally {
      await client.close();
    }

    // Verify clean exit code 0 (no signal kill) when stdin hits EOF
    const child = spawn(process.execPath, [DIST_CLI, 'mcp', '--db', dbPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const initResp = await new Promise<string>((resolveLine, rejectLine) => {
      let buf = '';
      const timer = setTimeout(() => rejectLine(new Error('Timed out waiting for stdio initialize response')), 10_000);
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          clearTimeout(timer);
          resolveLine(buf.slice(0, nl));
        }
      });
      child.once('error', (err) => { clearTimeout(timer); rejectLine(err); });
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'eof-test', version: '1.0.0' },
        },
      })}\n`);
    });
    expect(JSON.parse(initResp)).toHaveProperty('result.serverInfo.name', 'lore');

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
      child.once('exit', (code, signal) => resolveExit({ code, signal }));
    });
    child.stdin.end();
    const eofExit = await exitPromise;
    expect(eofExit.code).toBe(0);
    expect(eofExit.signal).toBeNull();
  }, 20_000);

  it('serves MCP over HTTP via spawned `lore mcp --http` and shuts down cleanly', async () => {
    const dbPath = join(makeTmpDir(), 'http-e2e.db');
    await execFileAsync(process.execPath, [
      DIST_CLI,
      'index',
      GOLDEN_TS_DIR,
      '--db',
      dbPath,
      '--scip',
      GOLDEN_TS_SCIP,
      '--no-run-indexers',
    ]);

    const child = spawn(process.execPath, [DIST_CLI, 'mcp', '--db', dbPath, '--http', '--port', '0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const url = await new Promise<string>((resolveUrl, rejectUrl) => {
        let buf = '';
        const timer = setTimeout(() => rejectUrl(new Error('Timed out waiting for HTTP server URL')), 10_000);
        child.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl >= 0) {
            clearTimeout(timer);
            try {
              const parsed = JSON.parse(buf.slice(0, nl)) as { url?: string };
              if (parsed.url) resolveUrl(parsed.url);
              else rejectUrl(new Error(`Missing url in stdout: ${buf}`));
            } catch (err) {
              rejectUrl(err);
            }
          }
        });
        child.once('error', (err) => { clearTimeout(timer); rejectUrl(err); });
        child.once('exit', (code) => {
          clearTimeout(timer);
          rejectUrl(new Error(`HTTP server exited prematurely with code ${code}`));
        });
      });

      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);

      const initRes = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'cli-http-e2e', version: '1.0.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();

      const ovRes = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'lore_overview', arguments: {} },
        }),
      });
      expect(ovRes.status).toBe(200);
      const ovBody = await ovRes.text();
      const dataLine = ovBody.split(/\r?\n/u).find((line) => line.startsWith('data:'));
      expect(dataLine).toBeTruthy();
      const rpc = JSON.parse(dataLine!.slice('data:'.length).trim()) as {
        result: { content: Array<{ text: string }> };
      };
      const ovData = JSON.parse(rpc.result.content[0]!.text) as { files: number; coveragePercent: number };
      expect(ovData.files).toBe(2);
      expect(ovData.coveragePercent).toBe(100);

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
      });
      child.kill('SIGTERM');
      const exit = await exitPromise;
      if (process.platform !== 'win32') {
        expect(exit.code).toBe(0);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  }, 15_000);

  it('aborts compiled `lore index` cleanly on SIGINT without leaving staging DBs behind', async () => {
    if (process.platform === 'win32') return;

    const root = fs.realpathSync(makeTmpDir());
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'index.ts'), 'export const value = 42;\n');

    const outDir = join(root, 'out');
    fs.mkdirSync(outDir, { recursive: true });
    const dbPath = join(outDir, 'abort-e2e.db');

    const indexer = createHangingScipIndexer(makeTmpDir());
    const child = spawn(process.execPath, [DIST_CLI, 'index', root, '--db', dbPath], {
      env: { ...process.env, HOME: indexer.fakeHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

    try {
      await indexer.waitForReady();

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
      });
      child.kill('SIGINT');
      const exit = await exitPromise;
      expect(exit.code).toBe(130);
      expect(exit.signal).toBeNull();
      expect(stderr).toContain('Cancelled by SIGINT');
      expect(fs.existsSync(dbPath)).toBe(false);
      expect(fs.readdirSync(outDir).filter((f) => f.startsWith('.lore-staging-'))).toEqual([]);
    } finally {
      indexer.kill();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  }, 15_000);
});
