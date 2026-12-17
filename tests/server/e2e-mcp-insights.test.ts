/**
 * End-to-end integration test exercising the complete Lore pipeline:
 *   Real Git repo + multi-directory sources + precomputed SCIP index
 *   → IndexBuilder.build() (SCIP, FileDiscovery, ImportResolution, Git history,
 *     SymbolResolution, ReverseDeps, MetricsStage, FtsRefreshStage, Promotion)
 *   → validateIndex()
 *   → LoreHttpServer (Streamable HTTP MCP) invoking ALL 13 MCP tools with
 *     realistic repo-relative and absolute paths.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import {
  IndexBuilder,
  LORE_VERSION,
  validateIndex,
} from '../../src/index.js';
import { LoreHttpServer } from '../../src/server/mcp.js';
import { buildScipIndexBuffer, SymbolRole } from '../helpers/scipFixture.js';

const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

function parseMcpResponse(body: string): any {
  const trimmed = body.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  for (const line of trimmed.split('\n')) {
    if (line.startsWith('data: ')) {
      return JSON.parse(line.slice('data: '.length));
    }
  }
  throw new Error(`Unable to parse MCP response: ${body.slice(0, 200)}`);
}

async function mcpPost(url: string, payload: unknown, sessionId?: string): Promise<{ status: number; json: any; sessionId: string | null }> {
  const headers: Record<string, string> = { ...MCP_HEADERS };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: parseMcpResponse(text),
    sessionId: res.headers.get('mcp-session-id'),
  };
}

async function callTool(url: string, sessionId: string, id: number, name: string, args: Record<string, unknown>): Promise<any> {
  const { status, json } = await mcpPost(
    url,
    { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    sessionId,
  );
  expect(status).toBe(200);
  expect(json.error).toBeUndefined();
  expect(json.result?.isError).not.toBe(true);
  const text = json.result.content[0].text;
  return JSON.parse(text);
}

describe('End-to-end Lore index + all 13 MCP tools over Streamable HTTP', () => {
  let repoDir: string;
  let dbPath: string;
  let httpServer: LoreHttpServer;
  let sessionId: string;

  beforeAll(async () => {
    repoDir = await mkdtemp(join(tmpdir(), 'lore-e2e-insights-'));
    dbPath = join(repoDir, '.lore', 'lore.db');

    await mkdir(join(repoDir, 'src', 'core'), { recursive: true });
    await mkdir(join(repoDir, 'src', 'service'), { recursive: true });
    await mkdir(join(repoDir, 'src', 'api'), { recursive: true });
    await mkdir(join(repoDir, '.lore-scip'), { recursive: true });
    await mkdir(join(repoDir, '.lore'), { recursive: true });

    const storeSource = [
      '/** Persist and fetch user records from storage. */',
      'export function loadUserRecord(userId: string): string {',
      '  return userId.trim();',
      '}',
      '',
    ].join('\n');

    const authSource = [
      'import { loadUserRecord } from "../core/store";',
      '',
      'function internalAudit(flag: boolean): number {',
      '  return flag ? 1 : 0;',
      '}',
      '',
      '/** Verify credentials and validate session permissions. */',
      'export function verifyUserSession(userId: string, strict: boolean): boolean {',
      '  const rec = loadUserRecord(userId);',
      '  if (!rec) {',
      '    return false;',
      '  }',
      '  if (strict && internalAudit(strict) > 0) {',
      '    return rec.length > 0;',
      '  }',
      '  return true;',
      '}',
      '',
    ].join('\n');

    const handlerSource = [
      'import { verifyUserSession } from "../service/auth";',
      'import { loadUserRecord } from "../core/store";',
      '',
      '/** HTTP handler for incoming authenticated requests. */',
      'export function handleAuthRequest(userId: string): string {',
      '  if (verifyUserSession(userId, true)) {',
      '    return loadUserRecord(userId);',
      '  }',
      '  return "denied";',
      '}',
      '',
    ].join('\n');

    await writeFile(join(repoDir, 'src', 'core', 'store.ts'), storeSource, 'utf8');
    await writeFile(join(repoDir, 'src', 'service', 'auth.ts'), authSource, 'utf8');
    await writeFile(join(repoDir, 'src', 'api', 'handler.ts'), handlerSource, 'utf8');

    // Initialize real Git repo with commit history so lore_history & lore_blame run for real
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe', encoding: 'utf8' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Lore Tester');
    git('config', 'user.email', 'tester@lore.local');
    git('add', 'src/');
    git('commit', '-m', 'feat: initial core, service, and api modules');

    // Write precomputed SCIP index covering all 3 files with real definitions, calls, docs, and imports
    const symLoad = 'scip-typescript npm demo 1.0.0 src/core/store.ts/loadUserRecord().';
    const symAudit = 'scip-typescript npm demo 1.0.0 src/service/auth.ts/internalAudit().';
    const symVerify = 'scip-typescript npm demo 1.0.0 src/service/auth.ts/verifyUserSession().';
    const symHandle = 'scip-typescript npm demo 1.0.0 src/api/handler.ts/handleAuthRequest().';

    const scipBuf = buildScipIndexBuffer(
      [
        {
          relativePath: 'src/core/store.ts',
          language: 'typescript',
          occurrences: [
            { range: [1, 16, 30], enclosingRange: [1, 0, 3, 1], symbol: symLoad, symbolRoles: SymbolRole.Definition },
          ],
          symbols: [
            {
              symbol: symLoad,
              displayName: 'loadUserRecord',
              kind: 17,
              documentation: ['```ts\nfunction loadUserRecord(userId: string): string\n```', 'Persist and fetch user records from storage.'],
            },
          ],
        },
        {
          relativePath: 'src/service/auth.ts',
          language: 'typescript',
          occurrences: [
            { range: [0, 9, 23], symbol: symLoad, symbolRoles: SymbolRole.Import },
            { range: [2, 9, 22], enclosingRange: [2, 0, 4, 1], symbol: symAudit, symbolRoles: SymbolRole.Definition },
            { range: [7, 16, 33], enclosingRange: [7, 0, 16, 1], symbol: symVerify, symbolRoles: SymbolRole.Definition },
            { range: [8, 14, 28], symbol: symLoad, symbolRoles: 0 },
            { range: [12, 16, 29], symbol: symAudit, symbolRoles: 0 },
          ],
          symbols: [
            {
              symbol: symAudit,
              displayName: 'internalAudit',
              kind: 17,
              documentation: ['```ts\nfunction internalAudit(flag: boolean): number\n```'],
            },
            {
              symbol: symVerify,
              displayName: 'verifyUserSession',
              kind: 17,
              documentation: ['```ts\nfunction verifyUserSession(userId: string, strict: boolean): boolean\n```', 'Verify credentials and validate session permissions.'],
            },
          ],
        },
        {
          relativePath: 'src/api/handler.ts',
          language: 'typescript',
          occurrences: [
            { range: [0, 9, 26], symbol: symVerify, symbolRoles: SymbolRole.Import },
            { range: [1, 9, 23], symbol: symLoad, symbolRoles: SymbolRole.Import },
            { range: [4, 16, 33], enclosingRange: [4, 0, 9, 1], symbol: symHandle, symbolRoles: SymbolRole.Definition },
            { range: [5, 6, 23], symbol: symVerify, symbolRoles: 0 },
            { range: [6, 11, 25], symbol: symLoad, symbolRoles: 0 },
          ],
          symbols: [
            {
              symbol: symHandle,
              displayName: 'handleAuthRequest',
              kind: 17,
              documentation: ['```ts\nfunction handleAuthRequest(userId: string): string\n```', 'HTTP handler for incoming authenticated requests.'],
            },
          ],
        },
      ],
      {
        projectRoot: pathToFileURL(repoDir).toString(),
        toolInfo: { name: 'scip-typescript', version: '0.6.2' },
      },
    );
    await writeFile(join(repoDir, '.lore-scip', 'index.scip'), scipBuf);

    // Build real baseline index (no subprocess execution needed for precomputed SCIP)
    const builder = new IndexBuilder(dbPath, { rootDir: repoDir, branch: 'main' }, undefined, {
      scip: { enabled: true, indexDir: '.lore-scip' },
      lsp: false,
      history: true,
      embeddings: false,
    });
    await builder.build();

    // Start Streamable HTTP MCP server
    httpServer = new LoreHttpServer(dbPath);
    await httpServer.start();

    const init = await mcpPost(httpServer.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'e2e-agent', version: '1.0.0' },
      },
    });
    expect(init.status).toBe(200);
    expect(init.json.result.serverInfo.version).toBe(LORE_VERSION);
    expect(init.json.result.instructions).toContain('lore_architecture');
    sessionId = init.sessionId!;
  });

  afterAll(async () => {
    await httpServer?.stop();
    await rm(repoDir, { recursive: true, force: true });
  });

  it('passes index health validation and advertises all 13 MCP tools', async () => {
    const report = validateIndex(dbPath, { rootDir: repoDir });
    expect(report.ok).toBe(true);
    expect(report.coverage.overall.filesWithSymbols).toBe(3);

    const listed = await mcpPost(
      httpServer.url,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      sessionId,
    );
    const toolNames = listed.json.result.tools.map((t: { name: string }) => t.name).sort();
    expect(toolNames).toEqual([
      'lore_architecture',
      'lore_blame',
      'lore_cohesion',
      'lore_dependents',
      'lore_diff',
      'lore_graph',
      'lore_history',
      'lore_lookup',
      'lore_metrics',
      'lore_search',
      'lore_snippet',
      'lore_structure',
      'lore_trace',
    ]);
  });

  it('surfaces codebase architecture, hubs, entry points, and repo-relative paths via lore_architecture', async () => {
    const overview = await callTool(httpServer.url, sessionId, 10, 'lore_architecture', {
      mode: 'overview',
      branch: 'main',
    });
    expect(overview.totals.files).toBe(3);
    expect(overview.totals.symbols).toBe(4);
    expect(overview.totals.languages).toEqual({ typescript: 3 });
    expect(overview.hubs[0].name).toBe('loadUserRecord');
    expect(overview.hubs[0].fan_in).toBe(2);
    expect(overview.hubs[0].file).toBe('src/core/store.ts');
    expect(overview.entry_points[0].name).toBe('handleAuthRequest');
    expect(overview.entry_points[0].is_exported).toBe(true);
    expect(overview.freshness.source).toBe('baseline');
  });

  it('ranks populated complexity metrics via lore_metrics with repo-relative path_prefix', async () => {
    const metrics = await callTool(httpServer.url, sessionId, 11, 'lore_metrics', {
      path_prefix: 'src/service',
      branch: 'main',
    });
    expect(metrics.symbols.length).toBe(2);
    // verifyUserSession has higher cyclomatic complexity (if + if + && = 4) than internalAudit (ternary = 2)
    expect(metrics.symbols[0].name).toBe('verifyUserSession');
    expect(metrics.symbols[0].cyclomatic).toBeGreaterThanOrEqual(4);
    expect(metrics.symbols[0].param_count).toBe(2);
  });

  it('groups real absolute paths into repo-relative directories in lore_cohesion and lore_structure', async () => {
    const cohesion = await callTool(httpServer.url, sessionId, 12, 'lore_cohesion', {
      depth: 2,
      branch: 'main',
    });
    const dirs = cohesion.directories.map((d: { directory: string }) => d.directory);
    expect(dirs).toContain('src/core');
    expect(dirs).toContain('src/service');
    expect(dirs).toContain('src/api');
    expect(dirs.every((d: string) => !d.startsWith('/'))).toBe(true);

    const structure = await callTool(httpServer.url, sessionId, 13, 'lore_structure', {
      depth: 2,
      branch: 'main',
    });
    expect(structure.cycles).toEqual([]);
  });

  it('answers lookup, FTS search (camelCase + doc_comment), snippet (rel path & symbol_id), graph, dependents, trace, history, and blame', async () => {
    // lore_lookup with repo-relative file path & exported flag
    const fileLookup = await callTool(httpServer.url, sessionId, 14, 'lore_lookup', {
      kind: 'file',
      query: 'src/service/auth.ts',
      branch: 'main',
    });
    expect(fileLookup.results).toHaveLength(1);
    const absAuthPath = fileLookup.results[0].path as string;

    const symLookup = await callTool(httpServer.url, sessionId, 15, 'lore_lookup', {
      kind: 'symbol',
      query: 'verifyUserSession',
      branch: 'main',
    });
    expect(symLookup.results).toHaveLength(1);
    expect(symLookup.results[0].is_exported).toBe(1);
    const verifyId = symLookup.results[0].id as number;

    const internalLookup = await callTool(httpServer.url, sessionId, 16, 'lore_lookup', {
      kind: 'symbol',
      query: 'internalAudit',
      branch: 'main',
    });
    expect(internalLookup.results[0].is_exported).toBe(0);

    // lore_search: multi-word camelCase + doc_comment search
    const searchCamel = await callTool(httpServer.url, sessionId, 17, 'lore_search', {
      query: 'user session',
      branch: 'main',
    });
    expect(searchCamel.results.map((r: { name: string }) => r.name)).toContain('verifyUserSession');

    const searchDoc = await callTool(httpServer.url, sessionId, 18, 'lore_search', {
      query: 'validate permissions',
      branch: 'main',
    });
    expect(searchDoc.results.map((r: { name: string }) => r.name)).toContain('verifyUserSession');

    // lore_snippet: by repo-relative path AND by symbol_id
    const snippetById = await callTool(httpServer.url, sessionId, 19, 'lore_snippet', {
      symbol_id: verifyId,
    });
    expect(snippetById.text).toContain('export function verifyUserSession');
    expect(snippetById.containing_symbol.id).toBe(verifyId);

    const snippetByRel = await callTool(httpServer.url, sessionId, 20, 'lore_snippet', {
      path: 'src/core/store.ts',
      symbol: 'loadUserRecord',
    });
    expect(snippetByRel.text).toContain('export function loadUserRecord');

    // lore_graph: single-call name anchoring with depth=1 & hop
    const graphOut = await callTool(httpServer.url, sessionId, 21, 'lore_graph', {
      kind: 'call',
      source_name: 'handleAuthRequest',
      source_path: 'src/api/handler.ts',
      depth: 1,
      branch: 'main',
    });
    expect(graphOut.edges.map((e: { target_name: string }) => e.target_name).sort()).toEqual([
      'loadUserRecord',
      'verifyUserSession',
    ]);
    expect(graphOut.edges.every((e: { hop: number }) => e.hop === 1)).toBe(true);

    // lore_dependents: direct vs transitive + accurate call lines
    const depsDirect = await callTool(httpServer.url, sessionId, 22, 'lore_dependents', {
      kind: 'symbol',
      query: 'loadUserRecord',
      path: 'src/core/store.ts',
      depth: 1,
      branch: 'main',
    });
    expect(depsDirect.dependents.callers.map((c: { caller_name: string }) => c.caller_name).sort()).toEqual([
      'handleAuthRequest',
      'verifyUserSession',
    ]);
    expect(depsDirect.dependents.callers.every((c: { hop: number }) => c.hop === 1)).toBe(true);

    // lore_trace: point-to-point with readable entry
    const trace = await callTool(httpServer.url, sessionId, 23, 'lore_trace', {
      from_name: 'handleAuthRequest',
      from_path: 'src/api/handler.ts',
      to_name: 'internalAudit',
      branch: 'main',
    });
    expect(trace.entry).toBe('handleAuthRequest → internalAudit');
    expect(trace.steps.map((s: { name: string }) => s.name)).toEqual([
      'handleAuthRequest',
      'verifyUserSession',
      'internalAudit',
    ]);

    // lore_history: accepts absolute path returned by lore_lookup & reports semantic fallback
    const historyByAbs = await callTool(httpServer.url, sessionId, 24, 'lore_history', {
      mode: 'file',
      query: absAuthPath,
    });
    expect(historyByAbs.results).toHaveLength(1);
    expect(historyByAbs.results[0].message).toContain('initial core, service, and api modules');

    // lore_blame: real git blame using repo-relative path
    const blame = await callTool(httpServer.url, sessionId, 25, 'lore_blame', {
      path: 'src/service/auth.ts',
      symbol: 'verifyUserSession',
      mode: 'blame',
    });
    expect(blame.lines.length).toBeGreaterThan(0);
    expect(blame.lines[0].author).toBe('Lore Tester');

    // lore_diff: same branch baseline vs itself -> 0 changes (confirms tool runs cleanly over MCP)
    const diff = await callTool(httpServer.url, sessionId, 26, 'lore_diff', {
      old_branch: 'main',
      new_branch: 'main',
    });
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.changed).toEqual([]);
  });
});
