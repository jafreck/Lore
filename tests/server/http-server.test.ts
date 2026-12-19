import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLore } from '../../src/index.js';
import { LoreHttpServer } from '../../src/server/mcp.js';

let tempDir: string;
let dbPath: string;

const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; chunks?: string[] } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolveRequest, rejectRequest) => {
    const parsed = new URL(url);
    const request = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: options.method ?? 'POST',
      headers: options.headers,
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolveRequest({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', rejectRequest);
    for (const chunk of options.chunks ?? []) request.write(chunk);
    request.end();
  });
}

async function initSession(url: string): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: MCP_HEADERS,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'lore-http-test', version: '1.0.0' },
      },
    }),
  });
  expect(res.status).toBe(200);
  const sid = res.headers.get('mcp-session-id');
  expect(sid).toBeTruthy();
  return sid!;
}

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'lore-http-srv-'));
  const srcDir = join(tempDir, 'src');
  dbPath = join(tempDir, 'lore.db');
  await writeFile(join(tempDir, 'hello.ts'), 'export function greet(): string { return "hi"; }\n', 'utf8');
  const lore = createLore({ dbPath, workspace: { rootDir: tempDir }, indexing: { lsp: false, scip: false } });
  await lore.index.build();
  void srcDir;
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('LoreHttpServer', () => {
  it('throws on url/mcpConfig before start and resolves stop() cleanly when never started', async () => {
    const server = new LoreHttpServer(dbPath);
    expect(server.port).toBeNull();
    expect(() => server.mcpConfig).toThrow();
    expect(() => server.url).toThrow();
    await expect(server.stop()).resolves.toBeUndefined();
  });

  it('starts idempotently, serves concurrent MCP sessions, handles DELETE, and stops cleanly', async () => {
    const server = new LoreHttpServer(dbPath);
    await server.start();
    const urlBefore = server.url;
    await server.start();
    expect(server.url).toBe(urlBefore);
    expect(server.port).toBeGreaterThan(0);

    try {
      const sid1 = await initSession(server.url);
      const sid2 = await initSession(server.url);
      expect(sid1).not.toBe(sid2);
      expect(server.sessionCount).toBe(2);

      // List tools on session 1
      const toolsRes = await fetch(server.url, {
        method: 'POST',
        headers: { ...MCP_HEADERS, 'mcp-session-id': sid1 },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      });
      expect(toolsRes.status).toBe(200);

      // Close session 1 via DELETE
      const delRes = await fetch(server.url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': sid1 },
      });
      expect(delRes.status).toBeLessThan(500);
      expect(server.sessionCount).toBe(1);

      // Unknown DELETE returns 404, unsupported method returns 405, missing session GET returns 400
      expect((await fetch(server.url, { method: 'DELETE', headers: { 'mcp-session-id': 'missing' } })).status).toBe(404);
      expect((await fetch(server.url, { method: 'PUT' })).status).toBe(405);
      expect((await fetch(server.url, { method: 'GET' })).status).toBe(400);
    } finally {
      await server.stop();
    }

    expect(server.port).toBeNull();
    await expect(fetch(urlBefore, { method: 'POST' })).rejects.toThrow();
  });

  it('enforces Host header check (403), payload limits (413), session cap (503), and idle eviction', async () => {
    const server = new LoreHttpServer(dbPath, undefined, undefined, undefined, {
      maxRequestBytes: 512,
      maxSessions: 1,
      sessionIdleTimeoutMs: 40,
      sessionSweepIntervalMs: 20,
    });
    await server.start();
    try {
      // Untrusted Host header -> 403
      const badHost = await rawRequest(server.url, {
        headers: { Host: 'evil.example.test', 'Content-Type': 'application/json' },
        chunks: ['{}'],
      });
      expect(badHost.status).toBe(403);

      // Declared & chunked oversized bodies -> 413
      const bigDeclared = await fetch(server.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'x'.repeat(600),
      });
      expect(bigDeclared.status).toBe(413);

      const bigChunked = await rawRequest(server.url, {
        headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
        chunks: ['a'.repeat(300), 'b'.repeat(300)],
      });
      expect(bigChunked.status).toBe(413);

      // Session cap -> 503 for 2nd session
      await initSession(server.url);
      expect(server.sessionCount).toBe(1);
      const capped = await fetch(server.url, {
        method: 'POST',
        headers: MCP_HEADERS,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'c2', version: '1' } },
        }),
      });
      expect(capped.status).toBe(503);

      // Wait for idle eviction sweep
      await new Promise(resolve => setTimeout(resolve, 120));
      expect(server.sessionCount).toBe(0);
    } finally {
      await server.stop();
    }
  });
});
