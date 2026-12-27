import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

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
    expect(helpOut).toContain('lore index');
    expect(helpOut).toContain('lore mcp');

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
  }, 15_000);
});
