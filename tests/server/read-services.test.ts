import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { openPromotedTestDb } from '../helpers/promotedDb.js';
import { LoreLogger, LogLevel } from '../../src/logger.js';
import type { Freshness, ReadIndex } from '../../src/services/contracts.js';
import { openReadIndex } from '../../src/services/read-index.js';
import { readIndexForTest } from '../helpers/read-index.js';
import { createLoreMcpServer } from '../../src/server/server.js';
import { LoreHttpServer } from '../../src/server/http-server.js';
import { buildToolModules, registerTools, type ToolDependencies, type ToolModule } from '../../src/server/tool-registry.js';

const directories: string[] = [];

afterAll(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function freshness(branch?: string): Freshness {
  return {
    scope: branch === undefined ? { kind: 'database' } : { kind: 'branch', branch },
    source: 'empty', baselineAgeSeconds: null, latestIndexedAt: null, dirtyFiles: branch === 'feature' ? 3 : 0,
    overlayFiles: 0, overlaySymbols: 0, overlaySymbolLessFiles: 1, overlaySymbolLessPaths: ['src/a.ts'],
    oldestDirtyAt: null, pendingGeneration: null, baselineHeadSha: null, overlayHeadSha: null,
  };
}

function capturedTools(read: ReadIndex) {
  const logger = new LoreLogger({ level: LogLevel.SILENT });
  const handlers = new Map<string, (args: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>>();
  const mock = {
    tool(name: string, _description: string, _schema: unknown, handler: (args: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>) {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  registerTools(mock, buildToolModules(), { read, logger });
  return handlers;
}

describe('MCP read-service wiring', () => {
  it('rejects raw databases with actionable ReadIndex guidance', async () => {
    const db = openDb(':memory:');
    try {
      await expect(createLoreMcpServer(db as unknown as ReadIndex))
        .rejects.toThrow('ReadIndex required; use openReadIndex()');
      await expect(createLoreMcpServer(undefined as unknown as ReadIndex))
        .rejects.toThrow('ReadIndex required; use openReadIndex()');
    } finally { db.close(); }
  });

  it('rejects missing tool read dependencies before registering any modules', () => {
    const db = openDb(':memory:');
    const server = { tool: vi.fn() } as unknown as McpServer;
    const factory = vi.fn(() => () => ({}));
    const module: ToolModule = { def: { name: 'custom', description: 'custom', inputSchema: {} }, handlerFactory: factory };
    const logger = new LoreLogger({ level: LogLevel.SILENT });
    try {
      expect(() => registerTools(server, [module], { logger } as ToolDependencies))
        .toThrow('ReadIndex required; use openReadIndex()');
      expect(() => registerTools(server, [module], { db, logger } as unknown as ToolDependencies))
        .toThrow('ReadIndex required; use openReadIndex()');
      expect(() => registerTools(server, [], { logger } as ToolDependencies))
        .toThrow('ReadIndex required; use openReadIndex()');
      expect(factory).not.toHaveBeenCalled();
      expect(server.tool).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it('routes all 13 built-ins through ReadIndex and derives legacy JSON freshness from health', async () => {
    const db = openPromotedTestDb(':memory:');
    const read = readIndexForTest(db);
    const architecture = vi.spyOn(read.architecture, 'analyze').mockReturnValue({ mode: 'overview' } as never);
    const cohesion = vi.spyOn(read.architecture, 'cohesion').mockReturnValue({ directories: [] });
    const structure = vi.spyOn(read.architecture, 'structure').mockReturnValue({});
    const metrics = vi.spyOn(read.architecture, 'metrics').mockReturnValue({ symbols: [] });
    const snippet = vi.spyOn(read.catalog, 'snippet').mockReturnValue({ path: 'src/a.ts', start_line: 1, end_line: 1, text: 'a' });
    const diff = vi.spyOn(read.catalog, 'diff').mockReturnValue({
      old_branch: 'main', new_branch: 'feature', added: [], removed: [], changed: [],
      summary: { added: { total: 0, shown: 0, truncated: false }, removed: { total: 0, shown: 0, truncated: false }, changed: { total: 0, shown: 0, truncated: false } },
    });
    const edges = vi.spyOn(read.graph, 'edges').mockResolvedValue({ edges: [], mode_used: 'structural' });
    const trace = vi.spyOn(read.graph, 'trace').mockReturnValue({ entry: 'a', steps: [], truncated: false, total_nodes: 0 });
    const dependents = vi.spyOn(read.graph, 'dependents').mockReturnValue({
      target: { id: 1, name: 'a', kind: 'function' }, dependents: { callers: [], importers: [], subclasses: [], type_references: [] },
      depth_used: 1, total_count: 0, truncated: false,
    });
    const lookup = vi.spyOn(read.search, 'lookup').mockResolvedValue({ results: [] });
    const search = vi.spyOn(read.search, 'symbols').mockResolvedValue({ results: [], mode_used: 'structural' });
    const history = vi.spyOn(read.git, 'history').mockResolvedValue({ mode: 'recent', results: [], count: 0 });
    const blame = vi.spyOn(read.git, 'blame').mockResolvedValue({ path: 'src/a.ts', ref: 'HEAD', start_line: 1, end_line: 1, lines: [] });
    const health = vi.spyOn(read.health, 'freshness').mockImplementation((scope) => freshness(scope?.branch));
    const calls = capturedTools({ ...read });
    try {
      expect([...calls.keys()]).toEqual([
        'lore_architecture', 'lore_lookup', 'lore_graph', 'lore_search', 'lore_snippet', 'lore_blame',
        'lore_history', 'lore_trace', 'lore_diff', 'lore_cohesion', 'lore_structure', 'lore_dependents', 'lore_metrics',
      ]);
      await calls.get('lore_architecture')!({ branch: 'main' });
      await calls.get('lore_lookup')!({ kind: 'symbol', query: 'a' });
      await calls.get('lore_graph')!({ kind: 'call', source_id: 1 });
      await calls.get('lore_search')!({ query: 'a' });
      await calls.get('lore_snippet')!({ path: 'src/a.ts' });
      await calls.get('lore_blame')!({ path: 'src/a.ts', line: 1 });
      await calls.get('lore_history')!({ mode: 'recent' });
      await calls.get('lore_trace')!({ from: 1 });
      const diffResponse = await calls.get('lore_diff')!({ old_branch: 'main' });
      await calls.get('lore_cohesion')!({});
      await calls.get('lore_structure')!({});
      await calls.get('lore_dependents')!({ kind: 'symbol', query: 'a' });
      await calls.get('lore_metrics')!({});
      for (const spy of [architecture, cohesion, structure, metrics, snippet, diff, edges, trace, dependents, lookup, search, history, blame]) {
        expect(spy).toHaveBeenCalledOnce();
      }
      expect(health).toHaveBeenCalledTimes(13);
      expect(JSON.parse(diffResponse.content[0]!.text).freshness).toEqual({
        source: 'mixed', baseline_age_s: 0, dirty_file_count: 3, overlay_symbol_less_files: 1,
        overlay_symbol_less_paths: ['src/a.ts'],
      });
    } finally { read.close(); db.close(); }
  });

  it('uses ReadIndex health freshness for composed handles, including dirty deletions and effective baseline age', async () => {
    const db = openPromotedTestDb(':memory:');
    try {
      db.prepare("INSERT INTO files (id, path, branch, language, indexed_at) VALUES (1, '/repo/hidden.ts', 'main', 'typescript', ?)").run(Math.floor(Date.now() / 1000) - 120);
      db.prepare("INSERT INTO dirty_files (path, branch) VALUES ('/repo/hidden.ts', 'main'), ('/repo/deleted.ts', 'feature')").run();
      const read = readIndexForTest(db);
      const calls = capturedTools({ ...read });
      const parse = async (args: unknown) => JSON.parse((await calls.get('lore_lookup')!(args)).content[0]!.text);
      const mainFreshness = read.health.freshness({ branch: 'main' });
      expect(mainFreshness.baselineAgeSeconds).toBeGreaterThanOrEqual(120);
      expect((await parse({ kind: 'file', query: '', branch: 'main' })).freshness).toEqual({
        source: 'mixed', baseline_age_s: mainFreshness.baselineAgeSeconds,
        dirty_file_count: mainFreshness.dirtyFiles,
        overlay_symbol_less_files: mainFreshness.overlaySymbolLessFiles,
        overlay_symbol_less_paths: mainFreshness.overlaySymbolLessPaths,
      });
      expect((await parse({ kind: 'file', query: '', branch: 'main' })).freshness)
        .toMatchObject({ source: 'mixed', baseline_age_s: mainFreshness.baselineAgeSeconds, dirty_file_count: 1 });
      expect((await parse({ kind: 'file', query: '' })).freshness).toMatchObject({ source: 'mixed', dirty_file_count: 2 });
    } finally { db.close(); }
  });

  it('maps service freshness for independently supplied ReadIndex implementations', async () => {
    const db = openPromotedTestDb(':memory:');
    const original = readIndexForTest(db);
    const read: ReadIndex = {
      catalog: { ...original.catalog }, graph: { ...original.graph }, search: { ...original.search },
      architecture: { ...original.architecture }, git: { ...original.git },
      health: { ...original.health, freshness: (scope) => freshness(scope?.branch) },
      close: () => {},
    };
    try {
      const calls = capturedTools(read);
      const result = await calls.get('lore_lookup')!({ kind: 'file', query: '', branch: 'feature' });
      expect(JSON.parse(result.content[0]!.text).freshness).toEqual({
        source: 'mixed', baseline_age_s: 0, dirty_file_count: 3,
        overlay_symbol_less_files: 1, overlay_symbol_less_paths: ['src/a.ts'],
      });
    } finally { original.close(); db.close(); }
  });

  it('accepts ReadIndex and registers custom tools through read services', async () => {
    const db = openPromotedTestDb(':memory:');
    const read = readIndexForTest(db);
    try {
      const fromRead = await createLoreMcpServer(read);
      await fromRead.close();
      expect(db.prepare('SELECT 1 AS ok').get()).toEqual({ ok: 1 });
      const module: ToolModule = {
        def: { name: 'custom', description: 'custom', inputSchema: {} },
        handlerFactory: (deps) => () => deps.read.health.schema().status,
      };
      const logger = new LoreLogger({ level: LogLevel.SILENT });
      const mock = { tool: vi.fn() } as unknown as McpServer;
      registerTools(mock, [module], { read, logger });
      expect(mock.tool).toHaveBeenCalledOnce();
    } finally { read.close(); db.close(); }
  });

  it('supports object HTTP options and a borrowed logger across shared sessions', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.lore-read-http-'));
    directories.push(directory);
    const dbPath = join(directory, 'index.db');
    const writer = openDb(dbPath);
    writer.close();
    const logger = new LoreLogger({ level: LogLevel.SILENT });
    const close = vi.spyOn(logger, 'close');
    const server = new LoreHttpServer({ dbPath, readOptions: { logger }, port: 0 });
    await server.start();
    try {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
          protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'read-test', version: '1' },
        } }),
      });
      expect(response.status).toBe(200);
      expect(server.sessionCount).toBe(1);
    } finally { await server.stop(); }
    expect(close).not.toHaveBeenCalled();
    openReadIndex(dbPath).close();
    logger.close();
  });
});
