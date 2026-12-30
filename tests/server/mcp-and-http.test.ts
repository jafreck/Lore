import * as fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFreshDb, setMeta } from '../../src/db/schema.js';
import { LoreIndex, indexCodebase, openLore } from '../../src/index.js';
import { LoreHttpServer, createLoreMcpServer, startLoreHttpServer } from '../../src/mcp.js';
import { SymbolRole, buildScipBuffer } from '../helpers/scip-fixture.js';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(join(tmpdir(), 'lore-mcp-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function buildSampleDb(): Promise<{ dbPath: string; root: string }> {
  const root = fs.realpathSync(makeTmpDir());
  fs.mkdirSync(join(root, 'src'), { recursive: true });
  fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
  fs.writeFileSync(join(root, 'src/a.ts'), 'export function run() {\n  return helper();\n}\nexport function helper() {\n  return 42;\n}\n');
  fs.writeFileSync(join(root, 'src/b.ts'), 'export function helper() {\n  return 0;\n}\n');

  const P = 'scip-typescript npm demo 1.0.0';
  const scipPath = join(root, 'index.scip');
  fs.writeFileSync(scipPath, buildScipBuffer([
    {
      relativePath: 'src/a.ts',
      language: 'typescript',
      symbols: [
        { symbol: `${P} src/\`a.ts\`/run().`, displayName: 'run', kind: 17, documentation: ['```ts\nfunction run(): number\n```'] },
        { symbol: `${P} src/\`a.ts\`/helper().`, displayName: 'helper', kind: 17, documentation: ['```ts\nfunction helper(): number\n```'] },
      ],
      occurrences: [
        { range: [0, 16, 19], enclosingRange: [0, 0, 2, 1], symbol: `${P} src/\`a.ts\`/run().`, symbolRoles: SymbolRole.Definition },
        { range: [1, 9, 15], symbol: `${P} src/\`a.ts\`/helper().`, symbolRoles: 0 },
        { range: [3, 16, 22], enclosingRange: [3, 0, 5, 1], symbol: `${P} src/\`a.ts\`/helper().`, symbolRoles: SymbolRole.Definition },
      ],
    },
    {
      relativePath: 'src/b.ts',
      language: 'typescript',
      symbols: [
        { symbol: `${P} src/\`b.ts\`/helper().`, displayName: 'helper', kind: 17 },
      ],
      occurrences: [
        { range: [0, 16, 22], enclosingRange: [0, 0, 2, 1], symbol: `${P} src/\`b.ts\`/helper().`, symbolRoles: SymbolRole.Definition },
      ],
    },
  ], { projectRoot: pathToFileURL(root).toString() }));

  const dbPath = join(root, '.lore', 'lore.db');
  await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });
  return { dbPath, root };
}

function parseTextJson(res: unknown): Record<string, unknown> {
  const items = (res as { content: Array<{ type: string; text: string }> }).content;
  return JSON.parse(items[0]!.text) as Record<string, unknown>;
}

const MCP_JSON_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

function postInitialize(url: string, clientName = 'http-test'): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: MCP_JSON_HEADERS,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: clientName, version: '1.0.0' },
      },
    }),
  });
}

describe('MCP server (stdio / in-memory)', () => {
  async function withSampleMcpClient(fn: (client: Client) => Promise<void>): Promise<void> {
    const { dbPath } = await buildSampleDb();
    const lore = openLore(dbPath);
    const server = createLoreMcpServer(lore);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await fn(client);
    } finally {
      await client.close();
      await server.close();
      lore.close();
    }
  }

  it('registers all 6 orthogonal tools and executes every workflow cleanly', async () => {
    await withSampleMcpClient(async (client) => {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'lore_communities',
        'lore_community_members',
        'lore_inspect',
        'lore_overview',
        'lore_relations',
        'lore_search',
        'lore_source',
        'lore_trace',
      ]);

      // 1. lore_overview
      const ov = parseTextJson(await client.callTool({ name: 'lore_overview', arguments: {} }));
      expect(ov.files).toBe(2);
      expect(ov.symbols).toBe(3);
      const ovDepth1 = parseTextJson(await client.callTool({
        name: 'lore_overview',
        arguments: { directory_depth: 1 },
      }));
      expect(ovDepth1.directories).toEqual([{ directory: 'src', files: 2, symbols: 3 }]);

      // 2. lore_search
      const search = parseTextJson(await client.callTool({
        name: 'lore_search',
        arguments: { query: 'run', target: 'both' },
      }));
      const syms = search.symbols as Array<{ id: string; name: string }>;
      expect(syms[0]?.name).toBe('run');

      // 3. lore_inspect (symbol, file, ambiguous, not-found, by id)
      const inspected = parseTextJson(await client.callTool({
        name: 'lore_inspect',
        arguments: { name: 'run', include_source: true },
      }));
      expect((inspected.symbol as { name: string }).name).toBe('run');
      expect((inspected.source as { content: string }).content).toContain('return helper()');

      const fileInspected = parseTextJson(await client.callTool({
        name: 'lore_inspect',
        arguments: { path: 'src/a.ts' },
      }));
      expect((fileInspected.file as { path: string }).path).toBe('src/a.ts');

      const ambiguous = parseTextJson(await client.callTool({
        name: 'lore_inspect',
        arguments: { name: 'helper' },
      }));
      expect(ambiguous.ambiguous).toBe(true);
      expect((ambiguous.candidates as unknown[]).length).toBe(2);

      const notFound = await client.callTool({
        name: 'lore_inspect',
        arguments: { name: 'nope' },
      });
      expect(notFound.isError).toBe(true);

      const missingInspectArgs = await client.callTool({
        name: 'lore_inspect',
        arguments: {},
      });
      expect(missingInspectArgs.isError).toBe(true);

      const missingTraceFrom = await client.callTool({
        name: 'lore_trace',
        arguments: {},
      });
      expect(missingTraceFrom.isError).toBe(true);

      const fileRels = parseTextJson(await client.callTool({
        name: 'lore_relations',
        arguments: { path: 'src/a.ts', direction: 'outgoing', kinds: ['call'] },
      }));
      expect((fileRels.edges as unknown[]).length).toBe(1);

      const byIdInspect = parseTextJson(await client.callTool({
        name: 'lore_inspect',
        arguments: { symbol_id: syms[0]!.id },
      }));
      expect((byIdInspect.symbol as { name: string }).name).toBe('run');

      // 4. lore_relations
      const rels = parseTextJson(await client.callTool({
        name: 'lore_relations',
        arguments: { name: 'helper', path: 'src/a.ts', direction: 'incoming', kinds: ['call'] },
      }));
      expect((rels.edges as Array<{ sourceName: string }>)[0]?.sourceName).toBe('run');

      // 5. lore_trace
      const trace = parseTextJson(await client.callTool({
        name: 'lore_trace',
        arguments: { from_name: 'run', to_name: 'helper', to_path: 'src/a.ts', include_source: true },
      }));
      expect(trace.found).toBe(true);
      expect((trace.steps as unknown[]).length).toBe(2);

      // 6. lore_source
      const src = parseTextJson(await client.callTool({
        name: 'lore_source',
        arguments: { symbol_id: syms[0]!.id },
      }));
      expect(src.path).toBe('src/a.ts');
      expect(src.startLine).toBe(1);
    });
  });

  it('annotates all 8 tools as read-only, idempotent, and closed-world', async () => {
    await withSampleMcpClient(async (client) => {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(8);
      for (const tool of listed.tools) {
        expect(tool.annotations).toEqual({
          readOnlyHint: true,
          idempotentHint: true,
          openWorldHint: false,
        });
      }
    });
  });

  it('returns compact lore_search payloads by default and supports include_docs and unit filtering', async () => {
    await withSampleMcpClient(async (client) => {
      const compact = parseTextJson(await client.callTool({
        name: 'lore_search',
        arguments: { query: 'run', target: 'both' },
      }));
      const syms = compact.symbols as Array<Record<string, unknown>>;
      expect(syms).toHaveLength(1);
      expect(Object.keys(syms[0]!).sort()).toEqual([
        'endLine',
        'filePath',
        'id',
        'isExported',
        'kind',
        'name',
        'parentId',
        'qualifiedName',
        'score',
        'selectionLine',
        'signature',
        'startLine',
      ]);
      expect(syms[0]).toMatchObject({
        name: 'run',
        qualifiedName: 'run',
        kind: 'function',
        filePath: 'src/a.ts',
        startLine: 1,
        endLine: 3,
        selectionLine: 1,
        isExported: true,
        parentId: null,
        score: 100,
      });
      expect(typeof syms[0]!.id).toBe('string');
      expect(syms[0]!.signature).toBe('function run(): number');

      const full = parseTextJson(await client.callTool({
        name: 'lore_search',
        arguments: { query: 'run', include_docs: true },
      }));
      const fullSyms = full.symbols as Array<Record<string, unknown>>;
      expect(fullSyms).toHaveLength(1);
      expect(Object.keys(fullSyms[0]!).sort()).toEqual([
        'documentation',
        'endCol',
        'endLine',
        'filePath',
        'id',
        'isExported',
        'kind',
        'name',
        'parentId',
        'qualifiedName',
        'scipId',
        'score',
        'selectionCol',
        'selectionLine',
        'signature',
        'startCol',
        'startLine',
      ]);
      expect(typeof fullSyms[0]!.scipId).toBe('string');

      const unitHit = parseTextJson(await client.callTool({
        name: 'lore_search',
        arguments: { query: 'run', target: 'both', unit: 'js-ts:.' },
      }));
      expect((unitHit.symbols as Array<{ name: string }>).map((s) => s.name)).toEqual(['run']);
      expect(unitHit.files).toEqual([]);

      const unitMiss = parseTextJson(await client.callTool({
        name: 'lore_search',
        arguments: { query: 'a', target: 'both', unit: 'other:.' },
      }));
      expect(unitMiss.symbols).toEqual([]);
      expect(unitMiss.files).toEqual([]);
    });
  });

  it('resolves lore_source by name, disambiguated path/kind, ambiguity, and path+line range', async () => {
    await withSampleMcpClient(async (client) => {
      const byName = parseTextJson(await client.callTool({
        name: 'lore_source',
        arguments: { name: 'run' },
      }));
      expect(byName.path).toBe('src/a.ts');
      expect(byName.startLine).toBe(1);
      expect(byName.endLine).toBe(3);
      expect(String(byName.content)).toContain('return helper()');

      const disambig = parseTextJson(await client.callTool({
        name: 'lore_source',
        arguments: { name: 'helper', path: 'src/b.ts', kind: 'function' },
      }));
      expect(disambig.path).toBe('src/b.ts');
      expect(String(disambig.content)).toContain('return 0;');

      const ambiguous = parseTextJson(await client.callTool({
        name: 'lore_source',
        arguments: { name: 'helper' },
      }));
      expect(ambiguous.ambiguous).toBe(true);
      expect((ambiguous.candidates as Array<{ filePath: string }>).map((c) => c.filePath).sort()).toEqual([
        'src/a.ts',
        'src/b.ts',
      ]);

      const byPath = parseTextJson(await client.callTool({
        name: 'lore_source',
        arguments: { path: 'src/a.ts', start_line: 4, end_line: 6 },
      }));
      expect(byPath.path).toBe('src/a.ts');
      expect(String(byPath.content)).toContain('return 42;');
    });
  });

  it('strips roles and null targetScipId from lore_inspect preview and lore_relations edges', async () => {
    await withSampleMcpClient(async (client) => {
      const inspected = parseTextJson(await client.callTool({
        name: 'lore_inspect',
        arguments: { name: 'run' },
      }));
      const previewCallees = (inspected.preview as { callees: Array<Record<string, unknown>> }).callees;
      expect(previewCallees).toHaveLength(1);
      expect('roles' in previewCallees[0]!).toBe(false);
      expect('targetScipId' in previewCallees[0]!).toBe(false);

      const fileRels = parseTextJson(await client.callTool({
        name: 'lore_relations',
        arguments: { path: 'src/a.ts', direction: 'outgoing', kinds: ['call'] },
      }));
      const fileRelEdges = fileRels.edges as Array<Record<string, unknown>>;
      expect(fileRelEdges).toHaveLength(1);
      expect('roles' in fileRelEdges[0]!).toBe(false);
      expect('targetScipId' in fileRelEdges[0]!).toBe(false);

      const symRels = parseTextJson(await client.callTool({
        name: 'lore_relations',
        arguments: { name: 'helper', path: 'src/a.ts', direction: 'incoming', kinds: ['call'] },
      }));
      const symRelEdges = symRels.edges as Array<Record<string, unknown>>;
      expect(symRelEdges).toHaveLength(1);
      expect(symRelEdges[0]?.sourceName).toBe('run');
      expect('roles' in symRelEdges[0]!).toBe(false);
      expect('targetScipId' in symRelEdges[0]!).toBe(false);
    });
  });

  it('retains non-null targetScipId on external edges while stripping roles in lore_relations', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'src/ext.ts'), 'export function run() {\n  return extFn();\n}\n');
    const P = 'scip-typescript npm demo 1.0.0';
    const extScipId = 'scip-typescript npm extlib 1.0.0 index/extFn().';
    const scipPath = join(root, 'ext.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([{
      relativePath: 'src/ext.ts',
      language: 'typescript',
      symbols: [
        { symbol: `${P} src/\`ext.ts\`/run().`, displayName: 'run', kind: 17 },
      ],
      occurrences: [
        { range: [0, 16, 19], enclosingRange: [0, 0, 2, 1], symbol: `${P} src/\`ext.ts\`/run().`, symbolRoles: SymbolRole.Definition },
        { range: [1, 9, 14], symbol: extScipId, symbolRoles: 0 },
      ],
    }], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, '.lore', 'lore.db');
    await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });
    const lore = openLore(dbPath);
    const server = createLoreMcpServer(lore);
    const client = new Client({ name: 'ext-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const rels = parseTextJson(await client.callTool({
        name: 'lore_relations',
        arguments: { name: 'run', direction: 'outgoing', include_external: true },
      }));
      const edges = rels.edges as Array<Record<string, unknown>>;
      expect(edges).toHaveLength(1);
      expect(edges[0]?.targetIsExternal).toBe(true);
      expect(edges[0]?.targetScipId).toBe(extScipId);
      expect('roles' in edges[0]!).toBe(false);
    } finally {
      await client.close();
      await server.close();
      lore.close();
    }
  });

  it.skipIf(process.platform === 'win32')('observes atomically re-indexed DB updates on a long-lived MCP server handle (POSIX)', async () => {
    const { dbPath, root } = await buildSampleDb();
    const lore = openLore(dbPath);
    const server = createLoreMcpServer(lore);
    const client = new Client({ name: 'reopen-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const before = parseTextJson(await client.callTool({ name: 'lore_overview', arguments: {} }));
      expect(before.files).toBe(2);
      expect(before.symbols).toBe(3);

      fs.writeFileSync(join(root, 'src/c.ts'), 'export function addedAfterStart() {\n  return 7;\n}\n');
      const P = 'scip-typescript npm demo 1.0.0';
      const updatedScip = join(root, 'updated.scip');
      fs.writeFileSync(updatedScip, buildScipBuffer([
        {
          relativePath: 'src/c.ts',
          language: 'typescript',
          symbols: [{ symbol: `${P} src/\`c.ts\`/addedAfterStart().`, displayName: 'addedAfterStart', kind: 17 }],
          occurrences: [
            { range: [0, 16, 31], enclosingRange: [0, 0, 2, 1], symbol: `${P} src/\`c.ts\`/addedAfterStart().`, symbolRoles: SymbolRole.Definition },
          ],
        },
      ], { projectRoot: pathToFileURL(root).toString() }));

      await indexCodebase({ rootDir: root, dbPath, scipFiles: [updatedScip], runIndexers: false });

      const after = parseTextJson(await client.callTool({ name: 'lore_overview', arguments: {} }));
      expect(after.files).toBe(3);
      expect(after.symbols).toBe(1);
      const search = parseTextJson(await client.callTool({ name: 'lore_search', arguments: { query: 'addedAfterStart' } }));
      expect((search.symbols as Array<{ name: string }>)[0]?.name).toBe('addedAfterStart');
    } finally {
      await client.close();
      await server.close();
      lore.close();
    }
  });

  it('observes a newly indexed DB via ensureFreshDb on a long-lived MCP server handle cross-platform', async () => {
    const root = fs.realpathSync(makeTmpDir());
    fs.mkdirSync(join(root, 'src'), { recursive: true });
    fs.writeFileSync(join(root, 'tsconfig.json'), '{}');
    fs.writeFileSync(join(root, 'src/c.ts'), 'export function createdAfterStart() {\n  return 7;\n}\n');
    const P = 'scip-typescript npm demo 1.0.0';
    const scipPath = join(root, 'created.scip');
    fs.writeFileSync(scipPath, buildScipBuffer([
      {
        relativePath: 'src/c.ts',
        language: 'typescript',
        symbols: [{ symbol: `${P} src/\`c.ts\`/createdAfterStart().`, displayName: 'createdAfterStart', kind: 17 }],
        occurrences: [
          { range: [0, 16, 33], enclosingRange: [0, 0, 2, 1], symbol: `${P} src/\`c.ts\`/createdAfterStart().`, symbolRoles: SymbolRole.Definition },
        ],
      },
    ], { projectRoot: pathToFileURL(root).toString() }));

    const dbPath = join(root, '.lore', 'lore.db');
    const memDb = createFreshDb(':memory:');
    setMeta(memDb, 'root_dir', root);
    setMeta(memDb, 'indexed_at', '2026-01-01T00:00:00.000Z');
    const lore = new LoreIndex(memDb, dbPath);
    const server = createLoreMcpServer(lore);
    const client = new Client({ name: 'cross-platform-reopen-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const before = parseTextJson(await client.callTool({ name: 'lore_overview', arguments: {} }));
      expect(before.files).toBe(0);
      expect(before.symbols).toBe(0);

      await indexCodebase({ rootDir: root, dbPath, scipFiles: [scipPath], runIndexers: false });

      const after = parseTextJson(await client.callTool({ name: 'lore_overview', arguments: {} }));
      expect(after.files).toBe(1);
      expect(after.symbols).toBe(1);
      const search = parseTextJson(await client.callTool({ name: 'lore_search', arguments: { query: 'createdAfterStart' } }));
      expect((search.symbols as Array<{ name: string }>)[0]?.name).toBe('createdAfterStart');
    } finally {
      await client.close();
      await server.close();
      lore.close();
    }
  });
});

describe('LoreHttpServer (minimal loopback Streamable HTTP)', () => {
  it('serves MCP sessions over 127.0.0.1 and enforces Host, path, method, and session checks', async () => {
    const { dbPath } = await buildSampleDb();
    const lore = openLore(dbPath);
    const unstarted = new LoreHttpServer(lore);
    expect(() => unstarted.url).toThrow();

    const httpServer = await startLoreHttpServer(lore, { port: 0 });
    try {
      expect(httpServer.port).toBeGreaterThan(0);
      expect(httpServer.url).toBe(`http://127.0.0.1:${httpServer.port}/mcp`);

      // Wrong path -> 404
      const notFound = await fetch(`http://127.0.0.1:${httpServer.port}/other`);
      expect(notFound.status).toBe(404);

      // Idempotent start()
      await httpServer.start();

      // Missing session on GET -> 400; DELETE -> 404; PUT -> 405
      expect((await fetch(httpServer.url, { method: 'GET' })).status).toBe(400);
      expect((await fetch(httpServer.url, { method: 'DELETE' })).status).toBe(404);
      expect((await fetch(httpServer.url, { method: 'PUT' })).status).toBe(405);

      // Non-initialize POST without session -> 400
      const badPost = await fetch(httpServer.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(badPost.status).toBe(400);

      // Invalid JSON POST -> 400
      const invalidJson = await fetch(httpServer.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not valid json',
      });
      expect(invalidJson.status).toBe(400);

      // Bad Host header -> 403 (via raw node:http so Host isn't overwritten by fetch)
      const forbiddenStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = http.request({
          host: '127.0.0.1',
          port: httpServer.port!,
          path: '/mcp',
          method: 'POST',
          headers: { Host: 'evil.example:9999' },
        }, (res) => {
          res.resume();
          resolveStatus(res.statusCode ?? 0);
        });
        req.on('error', rejectStatus);
        req.end('{}');
      });
      expect(forbiddenStatus).toBe(403);

      // Initialize MCP session
      const initRes = await postInitialize(httpServer.url, 'http-test');
      expect(initRes.status).toBe(200);
      const sessionId = initRes.headers.get('mcp-session-id');
      expect(sessionId).toBeTruthy();
      expect(httpServer.sessionCount).toBe(1);

      // Send initialized notification + call lore_overview
      await fetch(httpServer.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });

      const callRes = await fetch(httpServer.url, {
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
      expect(callRes.status).toBe(200);
      const bodyText = await callRes.text();
      const dataLine = bodyText.split('\n').find((l) => l.startsWith('data: '))!;
      const rpc = JSON.parse(dataLine.slice('data: '.length)) as { result: { content: Array<{ text: string }> } };
      const ovData = JSON.parse(rpc.result.content[0]!.text) as { files: number; symbols: number };
      expect(ovData.files).toBe(2);
      expect(ovData.symbols).toBe(3);

      // Delete session & verify idempotent 404 on repeat DELETE
      const delRes = await fetch(httpServer.url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': sessionId! },
      });
      expect([200, 204]).toContain(delRes.status);
      expect(httpServer.sessionCount).toBe(0);

      const repeatDel = await fetch(httpServer.url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': sessionId! },
      });
      expect(repeatDel.status).toBe(404);

      // Concurrent multi-session isolation + localhost Host header + graceful stop() cleanup
      const localhostUrl = `http://localhost:${httpServer.port}/mcp`;
      const [s1Res, s2Res] = await Promise.all([
        postInitialize(httpServer.url, 'multi-client'),
        postInitialize(localhostUrl, 'multi-client'),
      ]);
      expect(s1Res.status).toBe(200);
      expect(s2Res.status).toBe(200);
      const sid1 = s1Res.headers.get('mcp-session-id')!;
      const sid2 = s2Res.headers.get('mcp-session-id')!;
      expect(sid1).not.toBe(sid2);
      expect(httpServer.sessionCount).toBe(2);

      // Closing session 1 leaves session 2 active
      await fetch(httpServer.url, { method: 'DELETE', headers: { 'mcp-session-id': sid1 } });
      expect(httpServer.sessionCount).toBe(1);
    } finally {
      await httpServer.stop();
      expect(httpServer.sessionCount).toBe(0);
    }

    // Payload too large (413) & maxSessions (503)
    const tightServer = await startLoreHttpServer(lore, { port: 0, maxRequestBytes: 32, maxSessions: 0 });
    try {
      const tooBig = await fetch(tightServer.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'x'.repeat(128),
      });
      expect(tooBig.status).toBe(413);

      const capServer = await startLoreHttpServer(lore, { port: 0, maxSessions: 0 });
      try {
        const capped = await postInitialize(capServer.url, 'cap');
        expect(capped.status).toBe(503);
      } finally {
        await capServer.stop();
      }
    } finally {
      await tightServer.stop();
      lore.close();
    }
  });

  it('rejects non-positive or non-finite idleTimeoutMs values', async () => {
    const { dbPath } = await buildSampleDb();
    const lore = openLore(dbPath);
    try {
      expect(() => new LoreHttpServer(lore, { idleTimeoutMs: 0 })).toThrow(RangeError);
      expect(() => new LoreHttpServer(lore, { idleTimeoutMs: -100 })).toThrow(RangeError);
      expect(() => new LoreHttpServer(lore, { idleTimeoutMs: Number.NaN })).toThrow(RangeError);
      expect(() => new LoreHttpServer(lore, { idleTimeoutMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    } finally {
      lore.close();
    }
  });

  it('evicts idle sessions on initialize at maxSessions capacity instead of returning 503', async () => {
    const { dbPath } = await buildSampleDb();
    const lore = openLore(dbPath);
    let now = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const httpServer = await startLoreHttpServer(lore, { port: 0, maxSessions: 1, idleTimeoutMs: 5_000 });

    try {
      const first = await postInitialize(httpServer.url, 'evict-test');
      expect(first.status).toBe(200);
      const firstSessionId = first.headers.get('mcp-session-id')!;
      expect(httpServer.sessionCount).toBe(1);

      // Still before idleTimeoutMs -> rejected with 503
      now += 4_999;
      const beforeTimeout = await postInitialize(httpServer.url, 'evict-test');
      expect(beforeTimeout.status).toBe(503);
      expect(httpServer.sessionCount).toBe(1);

      // At idleTimeoutMs -> expired session is evicted and new initialize succeeds
      now += 1;
      const afterTimeout = await postInitialize(httpServer.url, 'evict-test');
      expect(afterTimeout.status).toBe(200);
      const secondSessionId = afterTimeout.headers.get('mcp-session-id')!;
      expect(secondSessionId).not.toBe(firstSessionId);
      expect(httpServer.sessionCount).toBe(1);

      // Old evicted session is gone
      const oldDelete = await fetch(httpServer.url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': firstSessionId },
      });
      expect(oldDelete.status).toBe(404);
    } finally {
      await httpServer.stop();
      dateNowSpy.mockRestore();
      lore.close();
    }
  });

  it('keeps active sessions refreshed by POST and GET while evicting idle sessions', async () => {
    const { dbPath } = await buildSampleDb();
    const lore = openLore(dbPath);
    let now = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const httpServer = await startLoreHttpServer(lore, { port: 0, maxSessions: 4, idleTimeoutMs: 5_000 });

    const initSession = async (): Promise<string> => {
      const res = await postInitialize(httpServer.url, 'activity-test');
      expect(res.status).toBe(200);
      return res.headers.get('mcp-session-id')!;
    };

    try {
      const idleSid = await initSession();
      const activeSid = await initSession();
      expect(httpServer.sessionCount).toBe(2);

      // Refresh active session via POST
      now += 3_000;
      const notifyRes = await fetch(httpServer.url, {
        method: 'POST',
        headers: {
          ...MCP_JSON_HEADERS,
          'mcp-session-id': activeSid,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      expect(notifyRes.status).toBe(202);

      // At +5_500ms only idleSid has expired; activeSid was refreshed at +3_000ms
      now += 2_500;
      expect(await httpServer.evictIdleSessions()).toBe(1);
      expect(httpServer.sessionCount).toBe(1);
      expect((await fetch(httpServer.url, { method: 'DELETE', headers: { 'mcp-session-id': idleSid } })).status).toBe(404);

      // Refresh active session via GET SSE stream
      now += 1_500;
      const controller = new AbortController();
      const getRes = await fetch(httpServer.url, {
        method: 'GET',
        headers: { Accept: 'text/event-stream', 'mcp-session-id': activeSid },
        signal: controller.signal,
      });
      expect(getRes.status).toBe(200);
      controller.abort();
      await getRes.body?.cancel().catch(() => undefined);

      // At +9_000ms activeSid would have expired from its POST (+3_000ms) but is alive due to GET (+7_000ms)
      now += 2_000;
      expect(await httpServer.evictIdleSessions()).toBe(0);
      expect(httpServer.sessionCount).toBe(1);

      // At +12_000ms activeSid has been idle for 5_000ms since GET (+7_000ms) and is evicted
      now += 3_000;
      expect(await httpServer.evictIdleSessions()).toBe(1);
      expect(httpServer.sessionCount).toBe(0);
    } finally {
      await httpServer.stop();
      dateNowSpy.mockRestore();
      lore.close();
    }
  });

  it('evicts idle sessions via an unref\'d timer and clears it on stop()', async () => {
    const { dbPath } = await buildSampleDb();
    const lore = openLore(dbPath);
    let now = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const expectedSweepMs = 5_000;
    const httpServer = await startLoreHttpServer(lore, { port: 0, idleTimeoutMs: 10_000 });

    try {
      const sweepEntries = setIntervalSpy.mock.calls
        .map((args, idx) => ({
          callback: args[0] as () => void,
          delay: args[1],
          timer: setIntervalSpy.mock.results[idx]?.value as ReturnType<typeof setInterval>,
        }))
        .filter((entry) => entry.delay === expectedSweepMs);
      expect(sweepEntries).toHaveLength(1);

      const { callback: sweepCallback, timer } = sweepEntries[0]!;
      expect(timer.hasRef()).toBe(false);

      const res = await postInitialize(httpServer.url, 'timer-test');
      expect(res.status).toBe(200);
      const sid = res.headers.get('mcp-session-id')!;
      expect(httpServer.sessionCount).toBe(1);

      const evictSpy = vi.spyOn(httpServer, 'evictIdleSessions');

      // Sweep before idleTimeoutMs keeps the session active
      now += 9_999;
      sweepCallback();
      expect(evictSpy).toHaveBeenCalledTimes(1);
      expect(await evictSpy.mock.results[0]!.value).toBe(0);
      expect(httpServer.sessionCount).toBe(1);

      // Sweep at idleTimeoutMs evicts the idle session
      now += 1;
      sweepCallback();
      expect(evictSpy).toHaveBeenCalledTimes(2);
      expect(await evictSpy.mock.results[1]!.value).toBe(1);
      expect(httpServer.sessionCount).toBe(0);

      const delRes = await fetch(httpServer.url, { method: 'DELETE', headers: { 'mcp-session-id': sid } });
      expect(delRes.status).toBe(404);

      await httpServer.stop();
      expect(clearIntervalSpy.mock.calls.filter(([handle]) => handle === timer)).toHaveLength(1);

      // Repeated stop() is idempotent and does not clear again
      await httpServer.stop();
      expect(clearIntervalSpy.mock.calls.filter(([handle]) => handle === timer)).toHaveLength(1);
    } finally {
      await httpServer.stop();
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
      dateNowSpy.mockRestore();
      lore.close();
    }
  });

  it('rejects a streaming POST with 400 if the session is evicted before the body completes', async () => {
    const { dbPath } = await buildSampleDb();
    const lore = openLore(dbPath);
    let now = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const createServerSpy = vi.spyOn(http, 'createServer');
    const httpServer = await startLoreHttpServer(lore, { port: 0, idleTimeoutMs: 5_000 });
    const rawServer = createServerSpy.mock.results.at(-1)?.value as http.Server;
    expect(rawServer).toBeDefined();

    let streamingReq: http.ClientRequest | undefined;
    try {
      const initRes = await postInitialize(httpServer.url, 'toctou-test');
      expect(initRes.status).toBe(200);
      const sid = initRes.headers.get('mcp-session-id')!;
      expect(httpServer.sessionCount).toBe(1);

      let resolveStarted!: () => void;
      let resolveFirstChunk!: () => void;
      const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
      const firstChunkReceived = new Promise<void>((resolve) => { resolveFirstChunk = resolve; });

      rawServer.once('request', (incomingReq) => {
        incomingReq.once('data', () => resolveFirstChunk());
        resolveStarted();
      });

      const payload = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const midpoint = Math.floor(payload.length / 2);
      const firstChunk = payload.slice(0, midpoint);
      const secondChunk = payload.slice(midpoint);

      const req = http.request({
        host: '127.0.0.1',
        port: httpServer.port!,
        path: '/mcp',
        method: 'POST',
        agent: false,
        headers: {
          ...MCP_JSON_HEADERS,
          'mcp-session-id': sid,
          'Content-Length': String(Buffer.byteLength(payload)),
        },
      });
      streamingReq = req;

      const responsePromise = new Promise<{ status: number; body: string }>((resolveResp, rejectResp) => {
        req.on('error', rejectResp);
        req.on('response', (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => resolveResp({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }));
        });
      });
      // Prevent unhandled rejection if an earlier assertion fails before awaiting responsePromise
      void responsePromise.catch(() => undefined);

      req.flushHeaders();
      await started;

      req.write(firstChunk);
      await firstChunkReceived;

      // Session expires and is evicted while the POST body is still streaming
      now += 5_000;
      expect(await httpServer.evictIdleSessions()).toBe(1);
      expect(httpServer.sessionCount).toBe(0);

      req.end(secondChunk);

      const response = await responsePromise;
      expect(response.status).toBe(400);
      const parsed = JSON.parse(response.body) as { error: { message: string } };
      expect(parsed.error.message).toContain('unknown session ID');
      expect(httpServer.sessionCount).toBe(0);
    } finally {
      streamingReq?.destroy();
      await httpServer.stop();
      createServerSpy.mockRestore();
      dateNowSpy.mockRestore();
      lore.close();
    }
  });
});
