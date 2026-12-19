/**
 * @module server/http-server
 *
 * In-process multi-session Streamable HTTP host for the Lore MCP server.
 *
 * Binds `127.0.0.1` on an OS-assigned (or explicit) port and creates one
 * `createLoreMcpServer()` + `StreamableHTTPServerTransport` pair per MCP
 * session while sharing a single read-only SQLite connection and optional
 * embedding provider across all concurrent clients.
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { LoreLogger, type LoreLoggerOptions } from '../logger.js';
import type { ReadIndex } from '../services/contracts.js';
import { openReadIndex, type ReadIndexRuntimeOptions } from '../services/read-index.js';
import { createLoreMcpServer, type LoreServerOptions } from './server.js';
import type { SearchObserver } from './tools/search.js';

const DEFAULT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SESSION_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_SESSIONS = 64;

export interface LoreHttpMcpConfig {
  url: string;
}

export interface LoreHttpServerOptions {
  /** Database path for the object-options constructor. */
  dbPath?: string;
  /** Options for the shared caller-owned ReadIndex composition. */
  readOptions?: ReadIndexRuntimeOptions;
  /** Optional HTTP-owned file logger; injected readOptions.logger remains borrowed. */
  loggerOptions?: LoreLoggerOptions;
  /** TCP port to bind on `127.0.0.1`. Default: `0` (OS-assigned ephemeral port). */
  port?: number;
  /** Maximum HTTP POST request body size in bytes. Default: 4 MiB. */
  maxRequestBytes?: number;
  /** Idle timeout before evicting inactive sessions in ms. Default: 30 minutes. */
  sessionIdleTimeoutMs?: number;
  /** Interval for sweeping idle sessions in ms. Default: 60 seconds. */
  sessionSweepIntervalMs?: number;
  /** Bounded timeout when closing sessions/connections during stop(). Default: 5 seconds. */
  stopTimeoutMs?: number;
  /** Maximum concurrent MCP sessions. Default: 64. */
  maxSessions?: number;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  lastActivityMs: number;
  sessionId?: string;
  close: (closeTransport?: boolean) => Promise<void>;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body too large');
    this.name = 'PayloadTooLargeError';
  }
}

function jsonRpcError(status: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', error: { code: status === 413 ? -32600 : -32603, message }, id: null });
}

/**
 * Multi-session Streamable HTTP MCP server backed by a shared read-only Lore DB.
 */
export class LoreHttpServer {
  private readonly dbPath: string;
  private httpServer: http.Server | null = null;
  private _port: number | null = null;
  private read: ReadIndex | null = null;
  private _sessions: Map<string, SessionEntry> | null = null;
  private pendingSessions: Set<SessionEntry> | null = null;
  private sessionSweepTimer: ReturnType<typeof setInterval> | null = null;
  private sweepInProgress = false;
  private stopping = false;
  private readonly embedder: EmbeddingProvider | undefined;
  private readonly searchObserver: SearchObserver | undefined;
  private readonly loreLoggerOpts: LoreLoggerOptions | undefined;
  private readonly readOptions: ReadIndexRuntimeOptions;
  private readonly options: Required<Omit<LoreHttpServerOptions, 'dbPath' | 'readOptions' | 'loggerOptions'>>;
  private loreLogger: LoreLogger | undefined;
  private activeLogger: LoreLogger | undefined;

  constructor(options: LoreHttpServerOptions & { dbPath: string });
  constructor(
    dbPath: string,
    embedder?: EmbeddingProvider,
    searchObserver?: SearchObserver,
    loreLoggerOpts?: LoreLoggerOptions,
    options?: LoreHttpServerOptions,
  );
  constructor(
    dbPathOrOptions: string | (LoreHttpServerOptions & { dbPath: string }),
    embedder?: EmbeddingProvider,
    searchObserver?: SearchObserver,
    loreLoggerOpts?: LoreLoggerOptions,
    options: LoreHttpServerOptions = {},
  ) {
    const objectOptions = typeof dbPathOrOptions === 'string' ? undefined : dbPathOrOptions;
    const httpOptions = objectOptions ?? options;
    this.dbPath = typeof dbPathOrOptions === 'string' ? dbPathOrOptions : dbPathOrOptions.dbPath;
    this.readOptions = objectOptions?.readOptions ?? {};
    this.embedder = objectOptions ? objectOptions.readOptions?.embedder : embedder;
    this.searchObserver = objectOptions ? objectOptions.readOptions?.searchObserver : searchObserver;
    this.loreLoggerOpts = objectOptions?.loggerOptions ?? (objectOptions ? undefined : loreLoggerOpts);
    this.options = {
      port: httpOptions.port ?? 0,
      maxRequestBytes: httpOptions.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES,
      sessionIdleTimeoutMs: httpOptions.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS,
      sessionSweepIntervalMs: httpOptions.sessionSweepIntervalMs ?? DEFAULT_SESSION_SWEEP_INTERVAL_MS,
      stopTimeoutMs: httpOptions.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
      maxSessions: httpOptions.maxSessions ?? DEFAULT_MAX_SESSIONS,
    };
  }

  /** Active session count. */
  get sessionCount(): number {
    return this._sessions?.size ?? 0;
  }

  /** Bound port, or `null` when not running. */
  get port(): number | null {
    return this._port;
  }

  /** HTTP MCP endpoint URL (e.g. `http://localhost:4321/mcp`). Throws before `start()`. */
  get url(): string {
    return this.mcpConfig.url;
  }

  /** MCP client config object (`{ url }`). Throws before `start()`. */
  get mcpConfig(): LoreHttpMcpConfig {
    if (this._port === null) {
      throw new Error('Lore HTTP MCP server has not been started — call start() first');
    }
    return { url: `http://localhost:${this._port}/mcp` };
  }

  /** Start listening on `127.0.0.1` and serve multi-session MCP requests. */
  async start(): Promise<void> {
    if (this.httpServer) return;
    this.stopping = false;

    const loreLogger = this.loreLoggerOpts ? new LoreLogger(this.loreLoggerOpts) : undefined;
    this.loreLogger = loreLogger;
    const activeLogger = loreLogger ?? this.readOptions.logger;
    this.activeLogger = activeLogger;
    const serverOptions: LoreServerOptions = {
      ...(this.searchObserver ? { searchObserver: this.searchObserver } : {}),
      ...(activeLogger ? { logger: activeLogger } : {}),
    };
    try {
      this.read = openReadIndex(this.dbPath, {
        ...this.readOptions,
        ...(this.embedder ? { embedder: this.embedder } : {}),
        ...(this.searchObserver ? { searchObserver: this.searchObserver } : {}),
        ...(serverOptions.logger ? { logger: serverOptions.logger } : {}),
      });
    } catch (error) {
      loreLogger?.close();
      this.loreLogger = undefined;
      this.activeLogger = undefined;
      throw error;
    }

    const sessions = new Map<string, SessionEntry>();
    const pendingSessions = new Set<SessionEntry>();
    const initCounter = { count: 0 };
    this._sessions = sessions;
    this.pendingSessions = pendingSessions;

    const read = this.read;
    const httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res, read, serverOptions, sessions, pendingSessions, initCounter).catch((error: unknown) => {
        const tooLarge = error instanceof PayloadTooLargeError;
        activeLogger?.error('http-server', 'MCP request failed', {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!res.headersSent && !res.writableEnded) {
          const status = tooLarge ? 413 : 500;
          const message = tooLarge ? 'Request body too large' : 'Internal server error';
          res.writeHead(status, { 'Content-Type': 'application/json' }).end(jsonRpcError(status, message));
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
    });

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        httpServer.once('error', rejectListen);
        httpServer.listen(this.options.port, '127.0.0.1', () => resolveListen());
      });
    } catch (error) {
      try { this.read?.close(); } catch { /* best-effort */ }
      this.read = null;
      this._sessions = null;
      this.pendingSessions = null;
      loreLogger?.close();
      this.loreLogger = undefined;
      this.activeLogger = undefined;
      throw error;
    }

    this._port = (httpServer.address() as AddressInfo).port;
    httpServer.requestTimeout = 60_000;
    httpServer.headersTimeout = 30_000;
    this.httpServer = httpServer;

    if (this.options.sessionIdleTimeoutMs > 0 && this.options.sessionSweepIntervalMs > 0) {
      this.sessionSweepTimer = setInterval(() => {
        void this.evictIdleSessions().catch(error => {
          activeLogger?.error('http-server', 'Idle-session eviction failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }, this.options.sessionSweepIntervalMs);
      this.sessionSweepTimer.unref();
    }
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    read: ReadIndex,
    serverOptions: LoreServerOptions,
    sessions: Map<string, SessionEntry>,
    pendingSessions: Set<SessionEntry>,
    initCounter: { count: number },
  ): Promise<void> {
    if (this.stopping) {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end(jsonRpcError(503, 'Server shutting down'));
      return;
    }
    const expectedHosts = new Set([`localhost:${this._port}`, `127.0.0.1:${this._port}`]);
    if (!req.headers.host || !expectedHosts.has(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(jsonRpcError(403, 'Forbidden'));
      return;
    }

    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    const entry = sessionId ? sessions.get(sessionId) : undefined;

    if (req.method === 'POST') {
      const raw = await readRequestBody(req, this.options.maxRequestBytes);
      let body: unknown;
      try { body = JSON.parse(raw); } catch { /* leave body undefined */ }

      if (entry) {
        entry.lastActivityMs = Date.now();
        await entry.transport.handleRequest(req, res, body);
      } else if (!sessionId && isInitializeRequest(body)) {
        await this.initializeMcpSession(
          req, res, body, read, serverOptions, expectedHosts, sessions, pendingSessions, initCounter,
        );
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
          id: null,
        }));
      }
      return;
    }

    if (req.method === 'GET') {
      if (entry) {
        entry.lastActivityMs = Date.now();
        await entry.transport.handleRequest(req, res);
      } else {
        res.writeHead(400).end();
      }
      return;
    }

    if (req.method === 'DELETE') {
      if (entry) {
        entry.lastActivityMs = Date.now();
        await entry.transport.handleRequest(req, res);
        await entry.close();
      } else {
        res.writeHead(404).end();
      }
      return;
    }

    res.writeHead(405).end();
  }

  private async initializeMcpSession(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
    read: ReadIndex,
    serverOptions: LoreServerOptions,
    expectedHosts: ReadonlySet<string>,
    sessions: Map<string, SessionEntry>,
    pendingSessions: Set<SessionEntry>,
    initCounter: { count: number },
  ): Promise<void> {
    if (sessions.size + initCounter.count >= this.options.maxSessions) {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end(jsonRpcError(503, 'Session limit reached'));
      return;
    }
    initCounter.count++;
    let newEntry!: SessionEntry;
    let mcpServer: Awaited<ReturnType<typeof createLoreMcpServer>> | undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableDnsRebindingProtection: true,
      allowedHosts: [...expectedHosts],
      onsessioninitialized: async (sid) => {
        newEntry.sessionId = sid;
        if (this.stopping) {
          await newEntry.close();
          return;
        }
        sessions.set(sid, newEntry);
      },
      onsessionclosed: async (sid) => {
        const closing = sessions.get(sid);
        if (closing) await closing.close(false);
      },
    });
    let closePromise: Promise<void> | undefined;
    newEntry = {
      transport,
      lastActivityMs: Date.now(),
      close: (closeTransport = true) => {
        if (closePromise) return closePromise;
        if (newEntry.sessionId) sessions.delete(newEntry.sessionId);
        closePromise = (async () => {
          const operations: Promise<unknown>[] = [];
          if (closeTransport) operations.unshift(transport.close());
          if (mcpServer) operations.push(mcpServer.close());
          const results = await Promise.allSettled(operations);
          for (const result of results) {
            if (result.status === 'rejected') {
              this.activeLogger?.warn('http-server', 'Failed to close MCP session resource', {
                error: result.reason instanceof Error ? result.reason.message : String(result.reason),
              });
            }
          }
        })();
        return closePromise;
      },
    };
    pendingSessions.add(newEntry);

    try {
      mcpServer = await createLoreMcpServer(read, serverOptions);
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (error) {
      await this.settleWithin(newEntry.close(), this.options.stopTimeoutMs);
      throw error;
    } finally {
      initCounter.count--;
      pendingSessions.delete(newEntry);
    }
  }

  private async evictIdleSessions(now = Date.now()): Promise<void> {
    if (this.sweepInProgress || !this._sessions || this.options.sessionIdleTimeoutMs <= 0) return;
    this.sweepInProgress = true;
    try {
      const expired = [...this._sessions.values()].filter(
        entry => now - entry.lastActivityMs >= this.options.sessionIdleTimeoutMs,
      );
      for (const entry of expired) {
        if (entry.sessionId) this._sessions.delete(entry.sessionId);
      }
      await Promise.allSettled(expired.map(entry => this.settleWithin(entry.close(), this.options.stopTimeoutMs)));
    } finally {
      this.sweepInProgress = false;
    }
  }

  private async settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        promise.then(() => undefined, () => undefined),
        new Promise<void>(resolveTimer => { timer = setTimeout(resolveTimer, timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Shut down the HTTP server, active MCP sessions, and read-only DB handle. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.sessionSweepTimer) {
      clearInterval(this.sessionSweepTimer);
      this.sessionSweepTimer = null;
    }

    const server = this.httpServer;
    this.httpServer = null;
    this._port = null;
    let finishServerClose: (() => void) | undefined;
    const serverClose = server
      ? new Promise<void>(resolveClose => {
          finishServerClose = resolveClose;
          server.close(() => resolveClose());
          server.closeIdleConnections();
        })
      : Promise.resolve();

    if (this._sessions || this.pendingSessions) {
      const entries = [...new Set([
        ...(this._sessions?.values() ?? []),
        ...(this.pendingSessions ?? []),
      ])];
      this._sessions?.clear();
      this._sessions = null;
      this.pendingSessions?.clear();
      this.pendingSessions = null;
      await Promise.allSettled(entries.map(entry => this.settleWithin(entry.close(), this.options.stopTimeoutMs)));
    }

    if (server) {
      let forced: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          serverClose,
          new Promise<void>(resolveForce => {
            forced = setTimeout(() => {
              server.closeAllConnections();
              finishServerClose?.();
              resolveForce();
            }, this.options.stopTimeoutMs);
          }),
        ]);
      } finally {
        if (forced) clearTimeout(forced);
      }
    }

    if (this.read) {
      try { this.read.close(); } catch { /* best-effort */ }
      this.read = null;
    }
    this.loreLogger?.close();
    this.loreLogger = undefined;
    this.activeLogger = undefined;
  }
}

async function readRequestBody(req: http.IncomingMessage, maxRequestBytes: number): Promise<string> {
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maxRequestBytes) {
    req.resume();
    throw new PayloadTooLargeError();
  }
  return new Promise<string>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let complete = false;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };
    const onData = (chunk: Buffer) => {
      if (complete) return;
      total += chunk.length;
      if (total > maxRequestBytes) {
        complete = true;
        cleanup();
        req.resume();
        rejectBody(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (complete) return;
      complete = true;
      cleanup();
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (error: Error) => {
      if (complete) return;
      complete = true;
      cleanup();
      rejectBody(error);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}
