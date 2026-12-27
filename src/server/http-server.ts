/**
 * @module server/http-server
 *
 * Minimal loopback-only (`127.0.0.1`) Streamable HTTP host for the Lore MCP
 * server. Backed by a caller-owned read-only `LoreIndex`.
 */

import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { LoreIndex } from '../query/lore-index.js';
import { LORE_VERSION } from '../version.js';
import { createLoreMcpServer } from './mcp-server.js';

const DEFAULT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 32;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_EVICTION_INTERVAL_MS = 10;
const MAX_EVICTION_INTERVAL_MS = 60 * 1000;

export interface LoreHttpServerOptions {
  /** TCP port on `127.0.0.1` (default `0` for OS-assigned ephemeral port). */
  port?: number;
  /** Maximum POST body size in bytes (default 4 MiB). */
  maxRequestBytes?: number;
  /** Maximum concurrent MCP sessions (default 32). */
  maxSessions?: number;
  /** Idle timeout in milliseconds before an inactive session is evicted (default 30 minutes). */
  idleTimeoutMs?: number;
  /** Optional MCP server version label. */
  version?: string;
}

interface HttpSession {
  transport: StreamableHTTPServerTransport;
  close: () => Promise<void>;
  lastActivityAt: number;
}

/**
 * Minimal multi-session Streamable HTTP MCP server bound strictly to `127.0.0.1`.
 * The caller retains ownership of `lore` and closes it after `stop()`.
 */
export class LoreHttpServer {
  private server: http.Server | null = null;
  private boundPort: number | null = null;
  private evictionTimer: ReturnType<typeof setInterval> | null = null;
  private readonly sessions = new Map<string, HttpSession>();
  private readonly portOpt: number;
  private readonly maxRequestBytes: number;
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly version: string;

  constructor(
    private readonly lore: LoreIndex,
    options: LoreHttpServerOptions = {},
  ) {
    this.portOpt = options.port ?? 0;
    this.maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) {
      throw new RangeError('idleTimeoutMs must be a positive finite number');
    }
    this.idleTimeoutMs = Math.max(1, Math.floor(idleTimeoutMs));
    this.version = options.version ?? LORE_VERSION;
  }

  get port(): number | null {
    return this.boundPort;
  }

  get url(): string {
    if (this.boundPort === null) {
      throw new Error('LoreHttpServer has not been started — call start() first');
    }
    return `http://127.0.0.1:${this.boundPort}/mcp`;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  async start(): Promise<void> {
    if (this.server) return;

    const httpServer = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent && !res.writableEnded) {
          const tooLarge = err instanceof Error && err.name === 'PayloadTooLargeError';
          const status = tooLarge ? 413 : 500;
          const message = tooLarge ? 'Request body too large' : 'Internal server error';
          writeJsonError(res, status, message);
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      httpServer.once('error', rejectListen);
      httpServer.listen(this.portOpt, '127.0.0.1', () => resolveListen());
    });

    this.boundPort = (httpServer.address() as AddressInfo).port;
    this.server = httpServer;

    const sweepIntervalMs = Math.min(
      Math.max(Math.floor(this.idleTimeoutMs / 2), MIN_EVICTION_INTERVAL_MS),
      MAX_EVICTION_INTERVAL_MS,
    );
    this.evictionTimer = setInterval(() => {
      void this.evictIdleSessions();
    }, sweepIntervalMs);
    this.evictionTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.evictionTimer) {
      clearInterval(this.evictionTimer);
      this.evictionTimer = null;
    }

    const srv = this.server;
    this.server = null;
    this.boundPort = null;

    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(active.map((s) => s.close()));

    if (srv) {
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
  }

  /** Closes and removes all sessions idle for at least `idleTimeoutMs`. */
  async evictIdleSessions(now = Date.now()): Promise<number> {
    const expired: HttpSession[] = [];
    for (const session of this.sessions.values()) {
      if (now - session.lastActivityAt >= this.idleTimeoutMs) {
        expired.push(session);
      }
    }
    if (expired.length === 0) return 0;
    await Promise.allSettled(expired.map((session) => session.close()));
    return expired.length;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const allowedHosts = new Set([`127.0.0.1:${this.boundPort}`, `localhost:${this.boundPort}`]);
    const hostHeader = req.headers.host?.toLowerCase();
    if (!hostHeader || !allowedHosts.has(hostHeader)) {
      writeJsonError(res, 403, 'Forbidden Host header');
      return;
    }

    const pathname = (req.url ?? '/').split('?')[0];
    if (pathname !== '/mcp') {
      writeJsonError(res, 404, 'Not found');
      return;
    }

    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    const existing = sessionId ? this.sessions.get(sessionId) : undefined;

    if (req.method === 'POST') {
      const raw = await readBody(req, this.maxRequestBytes);
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        writeJsonError(res, 400, 'Bad Request: invalid JSON body');
        return;
      }

      const current = sessionId ? this.sessions.get(sessionId) : undefined;
      if (current) {
        current.lastActivityAt = Date.now();
        await current.transport.handleRequest(req, res, body);
        return;
      }
      if (!sessionId && isInitializeRequest(body)) {
        await this.evictIdleSessions();
        if (this.sessions.size >= this.maxSessions) {
          writeJsonError(res, 503, 'Maximum sessions reached');
          return;
        }
        await this.initSession(req, res, body, allowedHosts);
        return;
      }
      writeJsonError(res, 400, 'Bad Request: missing or unknown session ID');
      return;
    }

    if (req.method === 'GET') {
      if (!existing) { res.writeHead(400).end(); return; }
      existing.lastActivityAt = Date.now();
      await existing.transport.handleRequest(req, res);
      return;
    }

    if (req.method === 'DELETE') {
      if (!existing) { res.writeHead(404).end(); return; }
      await existing.transport.handleRequest(req, res);
      await existing.close();
      return;
    }

    res.writeHead(405).end();
  }

  private async initSession(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
    allowedHosts: ReadonlySet<string>,
  ): Promise<void> {
    let assignedId: string | undefined;
    const mcpServer = createLoreMcpServer(this.lore, this.version);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedHosts: [...allowedHosts],
      onsessioninitialized: (sid) => {
        assignedId = sid;
        this.sessions.set(sid, session);
      },
      onsessionclosed: (sid) => {
        this.sessions.delete(sid);
      },
    });

    let closing: Promise<void> | undefined;
    const session: HttpSession = {
      transport,
      lastActivityAt: Date.now(),
      close: () => {
        if (closing) return closing;
        if (assignedId) this.sessions.delete(assignedId);
        closing = Promise.allSettled([transport.close(), mcpServer.close()]).then(() => undefined);
        return closing;
      },
    };

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      await session.close();
      throw error;
    }
  }
}

/** Convenience helper to create and start a loopback `LoreHttpServer`. */
export async function startLoreHttpServer(
  lore: LoreIndex,
  options?: LoreHttpServerOptions,
): Promise<LoreHttpServer> {
  const server = new LoreHttpServer(lore, options);
  await server.start();
  return server;
}

function writeJsonError(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }),
  );
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        settled = true;
        const err = new Error('Request body too large');
        err.name = 'PayloadTooLargeError';
        req.pause();
        rejectBody(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolveBody(Buffer.concat(chunks).toString('utf8'));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        rejectBody(err);
      }
    });
  });
}
