#!/usr/bin/env node
/**
 * @module cli
 *
 * Lore CLI — indexing, serving, and read-only query commands built with `commander`:
 *   lore index [root] [--db <path>] [--scip <file>...] [--include <glob>...] [--exclude <glob>...] [--language <lang>...] [--no-gitignore] [--no-run-indexers] [--strict] [--concurrency <n>] [--timeout <ms>] [--json]
 *   lore mcp [--db <path>] [--root <dir>] [--http] [--port <n>] [--scip <file>...] [--include <glob>...] [--exclude <glob>...] [--language <lang>...] [--no-gitignore] [--no-run-indexers] [--strict] [--concurrency <n>] [--timeout <ms>]
 *   lore status [--db <path>] [--json]
 *   lore overview | search | inspect | relations | trace | source | communities  (read-only queries, see cli-query.ts)
 *   lore install-scip [--list] [languages...]
 */

import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Command, CommanderError } from 'commander';
import {
  collectRepeatable,
  parseIntInRange,
  parsePositiveInt,
  registerQueryCommands,
} from './cli-query.js';
import { indexCodebase, LORE_VERSION } from './indexer/pipeline.js';
import { openLore } from './query/lore-index.js';
import { installScipIndexers, listScipInstallStatus } from './scip/installer.js';
import { startLoreHttpServer } from './server/http-server.js';
import { createLoreMcpServer } from './server/mcp-server.js';

type IndexingOpts = {
  root?: string;
  db?: string;
  scip?: string[];
  include?: string[];
  exclude?: string[];
  language?: string[];
  gitignore: boolean;
  runIndexers: boolean;
  strict?: boolean;
  concurrency?: number;
  timeout?: number;
};

export async function runCli(argv: string[], options?: RunCliOptions): Promise<number> {
  let exitCode = 0;
  const setExitCode = (code: number): void => {
    exitCode = code;
  };
  const program = createProgram(setExitCode, options?.signalSource);

  if (argv.length === 0) {
    program.outputHelp();
    return 0;
  }

  try {
    await program.parseAsync(argv, { from: 'user' });
    return exitCode;
  } catch (err) {
    if (err instanceof SignalAbortError) {
      console.error(`lore: ${err.message}`);
      return err.exitCode;
    }
    if (err instanceof CommanderError) {
      if (err.code === 'commander.helpDisplayed' || err.code === 'commander.help' || err.code === 'commander.version') {
        return err.exitCode;
      }
      if (err.code === 'commander.unknownCommand') {
        console.error(err.message);
        return 1;
      }
    }
    throw err;
  }
}

function createProgram(setExitCode: (code: number) => void, signalSource?: SignalSource): Command {
  const program = new Command()
    .name('lore')
    .description('Deterministic SCIP-native code intelligence')
    .version(LORE_VERSION, '-v, --version', 'Print Lore version')
    .exitOverride()
    .configureOutput({
      writeOut: (s) => console.log(s.replace(/\r?\n$/u, '')),
      writeErr: (s) => console.error(s.replace(/\r?\n$/u, '')),
      outputError: () => {},
    });

  addIndexingOptions(
    program
      .command('index [root]')
      .description('Batch-index a codebase into a SQLite DB')
      .option('--root <dir>', 'Codebase root directory (alternative to positional [root], default ".")')
      .option('--db <path>', 'Output SQLite DB path (default "<root>/.lore/lore.db")'),
  )
    .option('--json', 'Emit machine-readable JSON summary')
    .action(async (rootArg: string | undefined, opts: IndexingOpts & { json?: boolean }) => {
      await handleIndex(rootArg, opts, signalSource);
    });

  addIndexingOptions(
    program
      .command('mcp')
      .description('Serve the 7 MCP tools over stdio (or --http)')
      .option('--db <path>', 'SQLite DB path (default "<root>/.lore/lore.db" or ".lore/lore.db")')
      .option('--root <dir>', 'Codebase root; auto-indexes if DB does not exist yet')
      .option('--http', 'Serve Streamable HTTP on 127.0.0.1 instead of stdio')
      .option('--port <n>', 'TCP port for --http (default 0 for ephemeral port)', (v) =>
        parseIntInRange(v, '--port', 0, 65535),
      ),
    ' when auto-indexing',
  ).action(async (opts: IndexingOpts & { http?: boolean; port?: number }) => {
    setExitCode(await handleMcp(opts, signalSource));
  });

  program
    .command('status')
    .description('Inspect index metadata, units, and SCIP coverage')
    .option('--db <path>', 'SQLite DB path (default ".lore/lore.db")')
    .option('--json', 'Emit JSON')
    .action((opts: { db?: string; json?: boolean }) => {
      handleStatus(opts);
    });

  registerQueryCommands(program, setExitCode);

  program
    .command('install-scip [languages...]')
    .description('Install SCIP indexers into ~/.lore/bin or ~/.lore/npm')
    .option('--list', 'List all supported SCIP indexers and availability')
    .action(async (languages: string[], opts: { list?: boolean }) => {
      setExitCode(await handleInstallScip(languages, opts));
    });

  return program;
}

function addIndexingOptions(cmd: Command, context = ''): Command {
  return cmd
    .option('--scip <file>', `Precomputed .scip file${context} (repeatable)`, collectRepeatable)
    .option('--include <glob>', `Include glob pattern${context} (repeatable)`, collectRepeatable)
    .option('--exclude <glob>', `Exclude glob pattern${context} (repeatable)`, collectRepeatable)
    .option(
      '--language <lang>',
      `Restrict discovery & indexing to language ID(s)${context} (repeatable or comma-separated)`,
      collectRepeatable,
    )
    .option('--no-gitignore', `Do not respect .gitignore${context}`)
    .option('--no-run-indexers', `Do not invoke SCIP indexers${context}`)
    .option('--strict', `Fail if any discovered project unit is not SCIP-indexed${context}`)
    .option('--concurrency <n>', `Max parallel SCIP indexers${context} (default 4)`, (v) =>
      parsePositiveInt(v, '--concurrency'),
    )
    .option('--timeout <ms>', `Per-indexer timeout in ms${context} (default 120000)`, (v) =>
      parsePositiveInt(v, '--timeout'),
    );
}

async function handleIndex(
  rootArg: string | undefined,
  opts: IndexingOpts & { json?: boolean },
  signalSource?: SignalSource,
): Promise<void> {
  if (opts.root !== undefined && rootArg !== undefined) {
    throw new Error('Cannot specify both --root and a positional [root] argument');
  }
  const rootDir = resolve(opts.root ?? rootArg ?? '.');
  const dbPath = opts.db ? resolve(opts.db) : join(rootDir, '.lore', 'lore.db');
  const json = Boolean(opts.json);

  const result = await withSignalAbort(
    (signal) =>
      indexCodebase({
        rootDir,
        dbPath,
        scipFiles: opts.scip,
        include: opts.include,
        exclude: opts.exclude,
        languages: parseLanguageFilter(opts.language),
        respectGitignore: opts.gitignore,
        runIndexers: opts.runIndexers,
        strict: Boolean(opts.strict),
        concurrency: opts.concurrency,
        timeoutMs: opts.timeout,
        signal,
        onProgress: json ? undefined : writeProgress,
      }),
    signalSource,
  );

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const pct = result.files > 0 ? Math.round((result.scipIndexedFiles / result.files) * 1000) / 10 : 0;
    console.log(`Indexed ${result.rootDir} -> ${result.dbPath} (${result.durationMs}ms)`);
    console.log(`  Files:   ${result.files} (${result.scipIndexedFiles} SCIP-indexed, ${pct}%)`);
    console.log(`  Symbols: ${result.symbols}  Edges: ${result.edges}  Imports: ${result.imports}  Communities: ${result.communities}`);
    for (const unit of result.units) {
      const note = unit.error ? ` — ${unit.error}` : '';
      console.log(`  Unit ${unit.id}: ${unit.status} (${unit.indexer ?? 'none'})${note}`);
    }
  }
}

async function handleMcp(opts: IndexingOpts & { http?: boolean; port?: number }, signalSource?: SignalSource): Promise<number> {
  if (opts.port !== undefined && !opts.http) {
    throw new Error('--port requires --http');
  }

  const httpPort = opts.port ?? 0;
  const rootDir = opts.root ? resolve(opts.root) : undefined;
  const dbPath = opts.db ? resolve(opts.db) : join(rootDir ?? process.cwd(), '.lore', 'lore.db');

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
          scipFiles: opts.scip,
          include: opts.include,
          exclude: opts.exclude,
          languages: parseLanguageFilter(opts.language),
          respectGitignore: opts.gitignore,
          runIndexers: opts.runIndexers,
          strict: Boolean(opts.strict),
          concurrency: opts.concurrency,
          timeoutMs: opts.timeout,
          signal,
          onProgress: writeProgress,
        }),
      signalSource,
    );
  }

  const lore = openLore(dbPath);
  try {
    if (opts.http) {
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

function handleStatus(opts: { db?: string; json?: boolean }): void {
  const dbPath = resolve(opts.db ?? join(process.cwd(), '.lore', 'lore.db'));
  const lore = openLore(dbPath);
  try {
    const status = lore.status();
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`Lore Index: ${dbPath}`);
      console.log(`  Root:       ${status.rootDir}`);
      console.log(`  Indexed at: ${status.indexedAt}${status.gitHead ? ` (HEAD ${status.gitHead.slice(0, 8)})` : ''}`);
      console.log(`  Files:      ${status.files} (${status.scipIndexedFiles} SCIP-indexed, ${status.coveragePercent}%)`);
      console.log(`  Symbols:    ${status.symbols}  Edges: ${status.edges}  Imports: ${status.imports}  Communities: ${status.communities}`);
      for (const unit of status.units) {
        const note = unit.error ? ` — ${unit.error}` : '';
        console.log(`  Unit ${unit.id}: ${unit.status} (${unit.indexer ?? 'none'})${note}`);
      }
    }
  } finally {
    lore.close();
  }
}

async function handleInstallScip(languages: string[], opts: { list?: boolean }): Promise<number> {
  if (opts.list) {
    for (const item of listScipInstallStatus()) {
      const state = item.available ? `available (${item.path})` : `missing [${item.method}]`;
      console.log(`  ${item.command.padEnd(18)} ${item.languages.join(', ').padEnd(22)} ${state}`);
    }
    return 0;
  }

  const results = await installScipIndexers({
    languages: languages.length > 0 ? languages : undefined,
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
  return failures > 0 && (languages.length > 0 || results.every((r) => !r.installed)) ? 1 : 0;
}

function writeProgress(message: string): void {
  process.stderr.write(`lore: ${message}\n`);
}

function parseLanguageFilter(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const languages = raw.flatMap((entry) => entry.split(',')).map((s) => s.trim()).filter(Boolean);
  return languages.length > 0 ? languages : undefined;
}

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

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
