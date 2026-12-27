#!/usr/bin/env node
/**
 * @module cli
 *
 * Lore CLI — indexing, serving, and read-only query commands built with Node 22 `util.parseArgs`:
 *   lore index [root] [--db <path>] [--scip <file>...] [--exclude <glob>...] [--no-gitignore] [--no-run-indexers] [--concurrency <n>] [--timeout <ms>] [--json]
 *   lore mcp [--db <path>] [--root <dir>] [--http] [--port <n>] [--scip <file>...] [--exclude <glob>...] [--no-gitignore] [--no-run-indexers] [--concurrency <n>] [--timeout <ms>]
 *   lore status [--db <path>] [--json]
 *   lore overview | search | inspect | relations | trace | source  (read-only queries, see cli-query.ts)
 *   lore install-scip [--list] [languages...]
 */

import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  parseOptionalPositiveInt,
  QUERY_COMMANDS_SUMMARY,
  QUERY_COMMANDS_USAGE,
  runQueryCommand,
} from './cli-query.js';
import { indexCodebase, LORE_VERSION } from './indexer/pipeline.js';
import { openLore } from './query/lore-index.js';
import { installScipIndexers, listScipInstallStatus } from './scip/installer.js';
import { startLoreHttpServer } from './server/http-server.js';
import { createLoreMcpServer } from './server/mcp-server.js';

export function printUsage(): void {
  console.log(`Lore v${LORE_VERSION} — Deterministic SCIP-native code intelligence

Usage:
  lore index [root] [options]       Batch-index a codebase into a SQLite DB
  lore mcp [options]                Serve the 6 MCP tools over stdio (or --http)
  lore status [--db <path>]         Inspect index metadata, units, and SCIP coverage
${QUERY_COMMANDS_SUMMARY}
  lore install-scip [languages...]  Install SCIP indexers into ~/.lore/bin or ~/.lore/npm

Global options:
  -v, --version            Print Lore version
  -h, --help               Show this help message

Options (lore index):
  --root <dir>             Codebase root directory (alternative to positional [root], default ".")
  --db <path>              Output SQLite DB path (default "<root>/.lore/lore.db")
  --scip <file>            Precomputed .scip file to ingest (repeatable)
  --exclude <glob>         Exclude glob pattern (repeatable)
  --no-gitignore           Do not respect .gitignore during workspace walk
  --no-run-indexers        Do not invoke SCIP indexer subprocesses (ingest --scip/snapshots only)
  --concurrency <n>        Max parallel SCIP indexers (default 4)
  --timeout <ms>           Per-indexer timeout in ms (default 120000)
  --json                   Emit machine-readable JSON summary

Options (lore mcp):
  --db <path>              SQLite DB path (default "<root>/.lore/lore.db" or ".lore/lore.db")
  --root <dir>             Codebase root; auto-indexes if DB does not exist yet
  --http                   Serve Streamable HTTP on 127.0.0.1 instead of stdio
  --port <n>               TCP port for --http (default 0 for ephemeral port)
  --scip <file>            Precomputed .scip file when auto-indexing (repeatable)
  --exclude <glob>         Exclude glob pattern when auto-indexing (repeatable)
  --no-gitignore           Do not respect .gitignore when auto-indexing
  --no-run-indexers        Do not invoke SCIP indexers when auto-indexing
  --concurrency <n>        Max parallel SCIP indexers when auto-indexing (default 4)
  --timeout <ms>           Per-indexer timeout in ms when auto-indexing (default 120000)

Options (lore status):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --json                   Emit JSON

${QUERY_COMMANDS_USAGE}

Options (lore install-scip):
  --list                   List all supported SCIP indexers and availability`);
}

export async function runCli(argv: string[], options?: RunCliOptions): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help') {
    printUsage();
    return 0;
  }
  if (command === '-v' || command === '--version') {
    console.log(LORE_VERSION);
    return 0;
  }

  const signalSource = options?.signalSource;

  try {
    switch (command) {
      case 'index':
        return await handleIndex(rest, signalSource);
      case 'mcp':
        return await handleMcp(rest, signalSource);
      case 'status':
        return handleStatus(rest);
      case 'overview':
      case 'search':
      case 'inspect':
      case 'relations':
      case 'trace':
      case 'source':
        return runQueryCommand(command, rest, printUsage);
      case 'install-scip':
        return await handleInstallScip(rest);
      default:
        console.error(`Unknown command: "${command}"\n`);
        printUsage();
        return 1;
    }
  } catch (err) {
    if (err instanceof SignalAbortError) {
      console.error(`lore: ${err.message}`);
      return err.exitCode;
    }
    throw err;
  }
}

async function handleIndex(args: string[], signalSource?: SignalSource): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      db: { type: 'string' },
      scip: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
      'no-gitignore': { type: 'boolean', default: false },
      'no-run-indexers': { type: 'boolean', default: false },
      concurrency: { type: 'string' },
      timeout: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  if (positionals.length > 1) {
    throw new Error(`Expected at most 1 positional argument [root], received ${positionals.length}: ${positionals.join(', ')}`);
  }
  if (values.root !== undefined && positionals.length > 0) {
    throw new Error('Cannot specify both --root and a positional [root] argument');
  }
  const rootDir = resolve(values.root ?? positionals[0] ?? '.');
  const dbPath = values.db ? resolve(values.db) : join(rootDir, '.lore', 'lore.db');
  const concurrency = parseOptionalPositiveInt(values.concurrency, '--concurrency');
  const timeoutMs = parseOptionalPositiveInt(values.timeout, '--timeout');

  const result = await withSignalAbort(
    (signal) =>
      indexCodebase({
        rootDir,
        dbPath,
        scipFiles: values.scip,
        exclude: values.exclude,
        respectGitignore: !values['no-gitignore'],
        runIndexers: !values['no-run-indexers'],
        concurrency,
        timeoutMs,
        signal,
        onProgress: values.json ? undefined : writeProgress,
      }),
    signalSource,
  );

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const pct = result.files > 0 ? Math.round((result.scipIndexedFiles / result.files) * 1000) / 10 : 0;
    console.log(`Indexed ${result.rootDir} -> ${result.dbPath} (${result.durationMs}ms)`);
    console.log(`  Files:   ${result.files} (${result.scipIndexedFiles} SCIP-indexed, ${pct}%)`);
    console.log(`  Symbols: ${result.symbols}  Edges: ${result.edges}  Imports: ${result.imports}`);
    for (const unit of result.units) {
      const note = unit.error ? ` — ${unit.error}` : '';
      console.log(`  Unit ${unit.id}: ${unit.status} (${unit.indexer ?? 'none'})${note}`);
    }
  }
  return 0;
}

async function handleMcp(args: string[], signalSource?: SignalSource): Promise<number> {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      root: { type: 'string' },
      http: { type: 'boolean', default: false },
      port: { type: 'string' },
      scip: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
      'no-gitignore': { type: 'boolean', default: false },
      'no-run-indexers': { type: 'boolean', default: false },
      concurrency: { type: 'string' },
      timeout: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  if (values.port !== undefined && !values.http) {
    throw new Error('--port requires --http');
  }

  const httpPort = values.port !== undefined ? parsePort(values.port) : 0;
  const concurrency = parseOptionalPositiveInt(values.concurrency, '--concurrency');
  const timeoutMs = parseOptionalPositiveInt(values.timeout, '--timeout');
  const rootDir = values.root ? resolve(values.root) : undefined;
  const dbPath = values.db
    ? resolve(values.db)
    : join(rootDir ?? process.cwd(), '.lore', 'lore.db');

  if (!fs.existsSync(dbPath)) {
    if (!rootDir) {
      console.error(`Lore database not found at ${dbPath}. Pass --root <dir> to auto-index or run \`lore index\` first.`);
      return 1;
    }
    await withSignalAbort(
      (signal) =>
        indexCodebase({
          rootDir,
          dbPath,
          scipFiles: values.scip,
          exclude: values.exclude,
          respectGitignore: !values['no-gitignore'],
          runIndexers: !values['no-run-indexers'],
          concurrency,
          timeoutMs,
          signal,
          onProgress: writeProgress,
        }),
      signalSource,
    );
  }

  const lore = openLore(dbPath);
  try {
    if (values.http) {
      const httpServer = await startLoreHttpServer(lore, { port: httpPort, version: LORE_VERSION });
      console.log(JSON.stringify({ url: httpServer.url }));
      await waitForSignal(
        async () => {
          await httpServer.stop();
          lore.close();
        },
        undefined,
        signalSource,
      );
      return 0;
    }

    const mcpServer = createLoreMcpServer(lore, LORE_VERSION);
    const transport = new StdioServerTransport();
    await mcpServer.connect(transport);
    await waitForSignal(
      async () => {
        await mcpServer.close();
        lore.close();
      },
      (trigger) => {
        const prevOnClose = transport.onclose;
        transport.onclose = () => {
          prevOnClose?.();
          trigger();
        };
        process.stdin.once('end', trigger);
        return () => {
          process.stdin.off('end', trigger);
        };
      },
      signalSource,
    );
    return 0;
  } catch (error) {
    lore.close();
    throw error;
  }
}

function handleStatus(args: string[]): number {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  const dbPath = resolve(values.db ?? join(process.cwd(), '.lore', 'lore.db'));
  const lore = openLore(dbPath);
  try {
    const status = lore.status();
    if (values.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`Lore Index: ${dbPath}`);
      console.log(`  Root:       ${status.rootDir}`);
      console.log(`  Indexed at: ${status.indexedAt}${status.gitHead ? ` (HEAD ${status.gitHead.slice(0, 8)})` : ''}`);
      console.log(`  Files:      ${status.files} (${status.scipIndexedFiles} SCIP-indexed, ${status.coveragePercent}%)`);
      console.log(`  Symbols:    ${status.symbols}  Edges: ${status.edges}  Imports: ${status.imports}`);
      for (const unit of status.units) {
        const note = unit.error ? ` — ${unit.error}` : '';
        console.log(`  Unit ${unit.id}: ${unit.status} (${unit.indexer ?? 'none'})${note}`);
      }
    }
    return 0;
  } finally {
    lore.close();
  }
}

async function handleInstallScip(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      list: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }

  if (values.list) {
    for (const item of listScipInstallStatus()) {
      const state = item.available ? `available (${item.path})` : `missing [${item.method}]`;
      console.log(`  ${item.command.padEnd(18)} ${item.languages.join(', ').padEnd(22)} ${state}`);
    }
    return 0;
  }

  const results = await installScipIndexers({
    languages: positionals.length > 0 ? positionals : undefined,
  });
  let failures = 0;
  for (const r of results) {
    if (r.installed) {
      const tag = r.alreadyAvailable ? 'already available' : 'installed';
      console.log(`  [ok] ${r.command} (${tag}: ${r.path})`);
    } else {
      failures++;
      console.log(`  [--] ${r.command}: ${r.error ?? 'failed'}`);
    }
  }
  return failures > 0 && (positionals.length > 0 || results.every((r) => !r.installed)) ? 1 : 0;
}

function writeProgress(message: string): void {
  process.stderr.write(`lore: ${message}\n`);
}

function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`--port must be an integer between 0 and 65535 (received "${raw}")`);
  }
  return n;
}

const SIGNAL_EXIT_CODES = {
  SIGINT: 130,
  SIGTERM: 143,
} as const;

export type CancellationSignal = keyof typeof SIGNAL_EXIT_CODES;

export interface SignalSource {
  once(event: CancellationSignal, listener: () => void): unknown;
  off(event: CancellationSignal, listener: () => void): unknown;
}

export interface RunCliOptions {
  signalSource?: SignalSource;
}

export class SignalAbortError extends Error {
  readonly signal: CancellationSignal;
  readonly exitCode: number;

  constructor(signal: CancellationSignal) {
    super(`Cancelled by ${signal}`);
    this.name = 'SignalAbortError';
    this.signal = signal;
    this.exitCode = SIGNAL_EXIT_CODES[signal];
  }
}

export async function withSignalAbort<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  signalSource: SignalSource = process,
): Promise<T> {
  const controller = new AbortController();
  let abortedBy: CancellationSignal | undefined;

  const onSigint = (): void => {
    if (abortedBy) return;
    abortedBy = 'SIGINT';
    controller.abort(new SignalAbortError('SIGINT'));
  };
  const onSigterm = (): void => {
    if (abortedBy) return;
    abortedBy = 'SIGTERM';
    controller.abort(new SignalAbortError('SIGTERM'));
  };

  signalSource.once('SIGINT', onSigint);
  signalSource.once('SIGTERM', onSigterm);
  try {
    return await fn(controller.signal);
  } catch (err) {
    if (abortedBy) {
      throw controller.signal.reason instanceof SignalAbortError
        ? controller.signal.reason
        : new SignalAbortError(abortedBy);
    }
    throw err;
  } finally {
    signalSource.off('SIGINT', onSigint);
    signalSource.off('SIGTERM', onSigterm);
  }
}

function waitForSignal(
  onShutdown: () => Promise<void>,
  registerExtra?: (trigger: () => void) => () => void,
  signalSource: SignalSource = process,
): Promise<void> {
  return new Promise((resolveWait) => {
    let done = false;
    let cleanupExtra: (() => void) | undefined;
    const shutdown = (): void => {
      if (done) return;
      done = true;
      signalSource.off('SIGINT', shutdown);
      signalSource.off('SIGTERM', shutdown);
      cleanupExtra?.();
      void onShutdown().finally(() => resolveWait());
    };
    signalSource.once('SIGINT', shutdown);
    signalSource.once('SIGTERM', shutdown);
    cleanupExtra = registerExtra?.(shutdown);
  });
}

function isDirectCliInvocation(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return fs.realpathSync(invoked) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return invoked.endsWith('/cli.js') || invoked.endsWith('\\cli.js') || invoked.endsWith('/lore') || invoked.endsWith('\\lore');
  }
}

// Run when executed directly as a CLI binary
if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err: unknown) => {
      console.error('lore:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
