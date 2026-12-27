#!/usr/bin/env node
/**
 * @module cli
 *
 * Lore CLI — indexing, serving, and read-only query commands built with Node 22 `util.parseArgs`:
 *   lore index [root] [--db <path>] [--scip <file>...] [--exclude <glob>...] [--no-gitignore] [--no-run-indexers] [--json]
 *   lore mcp [--db <path>] [--root <dir>] [--http] [--port <n>]
 *   lore status [--db <path>] [--json]
 *   lore overview [--db <path>] [--language <lang>] [--unit <id>] [--max-hubs <n>] [--max-directories <n>] [--json]
 *   lore search <query> [--db <path>] [--target symbols|files|both] [--kind <kind>] [--language <lang>] [--path-prefix <prefix>] [--exported-only] [--limit <n>] [--json]
 *   lore inspect [name-or-path] [--db <path>] [--symbol-id <id>] [--name <name>] [--path <path>] [--kind <kind>] [--include-source] [--max-preview <n>] [--json]
 *   lore relations [--db <path>] [--symbol-id <id>] [--name <name>] [--path <path>] [--kind <kind>] [--direction incoming|outgoing|both] [--kinds <k1,k2>] [--depth <n>] [--include-external] [--limit <n>] [--json]
 *   lore trace [--db <path>] [--from-id <id>] [--from-name <name>] [--from-path <path>] [--to-id <id>] [--to-name <name>] [--to-path <path>] [--max-depth <n>] [--max-nodes <n>] [--include-source] [--max-source-lines <n>] [--json]
 *   lore source [--db <path>] [--symbol-id <id>] [--path <path>] [--start-line <n>] [--end-line <n>] [--context-lines <n>] [--json]
 *   lore install-scip [--list] [languages...]
 */

import * as fs from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { indexCodebase, LORE_VERSION } from './indexer/pipeline.js';
import { openLore, type LoreIndex } from './query/lore-index.js';
import { installScipIndexers, listScipInstallStatus } from './scip/installer.js';
import { startLoreHttpServer } from './server/http-server.js';
import { createLoreMcpServer } from './server/mcp-server.js';
import {
  AmbiguousSymbolError,
  FileNotFoundError,
  SymbolNotFoundError,
  type EdgeKind,
  type EdgeRecord,
  type FileInspection,
  type OverviewResult,
  type RelationsResult,
  type SearchResult,
  type SourceResult,
  type SymbolInspection,
  type SymbolRef,
  type TraceResult,
} from './types.js';

const EDGE_KINDS: readonly EdgeKind[] = [
  'call',
  'reference',
  'type_ref',
  'implements',
  'extends',
  'overrides',
  'import',
];
const SEARCH_TARGETS = ['symbols', 'files', 'both'] as const;
const RELATION_DIRECTIONS = ['incoming', 'outgoing', 'both'] as const;

export function printUsage(): void {
  console.log(`Lore v${LORE_VERSION} — Deterministic SCIP-native code intelligence

Usage:
  lore index [root] [options]       Batch-index a codebase into a SQLite DB
  lore mcp [options]                Serve the 6 MCP tools over stdio (or --http)
  lore status [--db <path>]         Inspect index metadata, units, and SCIP coverage
  lore overview [options]           Show codebase map (languages, units, dirs, hubs)
  lore search <query> [options]     Search symbols (FTS5 BM25) and/or file paths
  lore inspect [target] [options]   Inspect a symbol or file in detail
  lore relations [options]          Traverse incoming/outgoing relationships
  lore trace [options]              Find shortest call path or expand call tree
  lore source [options]             Read exact 1-based persisted source lines
  lore install-scip [languages...]  Install SCIP indexers into ~/.lore/bin or ~/.lore/npm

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
  --no-gitignore           Do not respect .gitignore when auto-indexing
  --no-run-indexers        Do not invoke SCIP indexers when auto-indexing

Options (lore status):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --json                   Emit JSON

Options (lore overview):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --language <lang>        Filter overview to one language
  --unit <id>              Filter overview to one project unit ID
  --max-hubs <n>           Maximum hub symbols to return (default 15)
  --max-directories <n>    Maximum directories to return (default 20)
  --json                   Emit JSON

Options (lore search <query>):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --target <mode>          symbols, files, or both (default "symbols")
  --kind <kind>            Filter symbols by kind
  --language <lang>        Filter by language
  --path-prefix <prefix>   Restrict matches to files under this path prefix
  --exported-only          Return only exported/public symbols
  --limit <n>              Maximum results per category (default 20)
  --json                   Emit JSON

Options (lore inspect [name-or-path]):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --symbol-id <id>         Deterministic symbol ID
  --name <name>            Symbol name or qualified name
  --path <path>            File path (disambiguates --name, or inspects file)
  --kind <kind>            Optional symbol kind to disambiguate --name
  --include-source         Include symbol definition source code
  --max-preview <n>        Max preview edges per category (default 10)
  --json                   Emit JSON

Options (lore relations):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --symbol-id <id>         Anchor symbol ID
  --name <name>            Anchor symbol name or qualified name
  --path <path>            File path (disambiguates --name, or anchors file query)
  --kind <kind>            Optional symbol kind to disambiguate --name
  --direction <dir>        incoming, outgoing, or both (default "incoming")
  --kinds <k1,k2>          Comma-separated edge kinds (${EDGE_KINDS.join(', ')})
  --depth <n>              Traversal depth in hops (1-5, default 1)
  --include-external       Include external/library targets
  --limit <n>              Maximum edges to return (default 200)
  --json                   Emit JSON

Options (lore trace):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --from-id <id>           Start symbol ID
  --from-name <name>       Start symbol name or qualified name
  --from-path <path>       Optional file path to disambiguate --from-name
  --to-id <id>             Destination symbol ID (shortest-path mode)
  --to-name <name>         Destination symbol name (shortest-path mode)
  --to-path <path>         Optional file path to disambiguate --to-name
  --max-depth <n>          Maximum call depth (default 5)
  --max-nodes <n>          Maximum nodes in call-tree mode (default 50)
  --include-source         Include source snippets for each step
  --max-source-lines <n>   Max source lines per step (default 40)
  --json                   Emit JSON

Options (lore source):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --symbol-id <id>         Symbol ID whose definition body should be returned
  --path <path>            Repo-relative (or absolute) file path
  --start-line <n>         1-based start line
  --end-line <n>           1-based inclusive end line
  --context-lines <n>      Extra context lines above and below (default 0)
  --json                   Emit JSON

Options (lore install-scip):
  --list                   List all supported SCIP indexers and availability`);
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help') {
    printUsage();
    return 0;
  }

  switch (command) {
    case 'index':
      return handleIndex(rest);
    case 'mcp':
      return handleMcp(rest);
    case 'status':
      return handleStatus(rest);
    case 'overview':
      return handleOverview(rest);
    case 'search':
      return handleSearch(rest);
    case 'inspect':
      return handleInspect(rest);
    case 'relations':
      return handleRelations(rest);
    case 'trace':
      return handleTrace(rest);
    case 'source':
      return handleSource(rest);
    case 'install-scip':
      return handleInstallScip(rest);
    default:
      console.error(`Unknown command: "${command}"\n`);
      printUsage();
      return 1;
  }
}

async function handleIndex(args: string[]): Promise<number> {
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
  const rootDir = resolve(values.root ?? positionals[0] ?? '.');
  const dbPath = values.db ? resolve(values.db) : join(rootDir, '.lore', 'lore.db');
  const concurrency = parseOptionalPositiveInt(values.concurrency, '--concurrency');
  const timeoutMs = parseOptionalPositiveInt(values.timeout, '--timeout');

  const result = await indexCodebase({
    rootDir,
    dbPath,
    scipFiles: values.scip,
    exclude: values.exclude,
    respectGitignore: !values['no-gitignore'],
    runIndexers: !values['no-run-indexers'],
    concurrency,
    timeoutMs,
  });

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

async function handleMcp(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      root: { type: 'string' },
      http: { type: 'boolean', default: false },
      port: { type: 'string' },
      scip: { type: 'string', multiple: true },
      'no-gitignore': { type: 'boolean', default: false },
      'no-run-indexers': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }

  const httpPort = values.http && values.port !== undefined ? parsePort(values.port) : 0;
  const rootDir = values.root ? resolve(values.root) : undefined;
  const dbPath = values.db
    ? resolve(values.db)
    : join(rootDir ?? process.cwd(), '.lore', 'lore.db');

  if (!fs.existsSync(dbPath)) {
    if (!rootDir) {
      console.error(`Lore database not found at ${dbPath}. Pass --root <dir> to auto-index or run \`lore index\` first.`);
      return 1;
    }
    await indexCodebase({
      rootDir,
      dbPath,
      scipFiles: values.scip,
      respectGitignore: !values['no-gitignore'],
      runIndexers: !values['no-run-indexers'],
    });
  }

  const lore = openLore(dbPath);
  try {
    if (values.http) {
      const httpServer = await startLoreHttpServer(lore, { port: httpPort, version: LORE_VERSION });
      console.log(JSON.stringify({ url: httpServer.url }));
      await waitForSignal(async () => {
        await httpServer.stop();
        lore.close();
      });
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

function handleOverview(args: string[]): number {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      language: { type: 'string' },
      unit: { type: 'string' },
      'max-hubs': { type: 'string' },
      'max-directories': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  const maxHubs = parseOptionalPositiveInt(values['max-hubs'], '--max-hubs');
  const maxDirectories = parseOptionalPositiveInt(values['max-directories'], '--max-directories');

  return withLore(values.db, values.json, (lore) => {
    const result = lore.overview({
      language: values.language,
      unit: values.unit,
      maxHubs,
      maxDirectories,
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printOverview(result);
    }
  });
}

function handleSearch(args: string[]): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      target: { type: 'string' },
      kind: { type: 'string' },
      language: { type: 'string' },
      'path-prefix': { type: 'string' },
      'exported-only': { type: 'boolean', default: false },
      limit: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  if (positionals.length === 0) {
    throw new Error('Missing required <query> argument. Usage: lore search <query> [options]');
  }
  const query = positionals.join(' ');
  const target = parseOptionalEnum(values.target, SEARCH_TARGETS, '--target');
  const limit = parseOptionalPositiveInt(values.limit, '--limit');

  return withLore(values.db, values.json, (lore) => {
    const result = lore.search({
      query,
      target,
      kind: values.kind,
      language: values.language,
      pathPrefix: values['path-prefix'],
      exportedOnly: values['exported-only'] ? true : undefined,
      limit,
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printSearch(result);
    }
  });
}

function handleInspect(args: string[]): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      'symbol-id': { type: 'string' },
      name: { type: 'string' },
      path: { type: 'string' },
      kind: { type: 'string' },
      'include-source': { type: 'boolean', default: false },
      'max-preview': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  const maxPreview = parseOptionalNonNegativeInt(values['max-preview'], '--max-preview');
  const inspectOpts = {
    includeSource: values['include-source'],
    maxPreview,
  };
  const explicitRef = buildSymbolRef(values['symbol-id'], values.name, values.path, values.kind);
  const positional = positionals[0];

  const emitSymbol = (result: SymbolInspection): void => {
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printSymbolInspection(result);
    }
  };
  const emitFile = (result: FileInspection): void => {
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printFileInspection(result);
    }
  };

  return withLore(values.db, values.json, (lore) => {
    if (explicitRef) {
      emitSymbol(lore.inspectSymbol(explicitRef, inspectOpts));
      return;
    }
    if (values.path) {
      emitFile(lore.inspectFile(values.path));
      return;
    }
    if (positional) {
      if (positional.includes('/') || positional.includes('\\')) {
        emitFile(lore.inspectFile(positional));
        return;
      }
      if (values.kind) {
        emitSymbol(lore.inspectSymbol({ name: positional, kind: values.kind }, inspectOpts));
        return;
      }
      let file: FileInspection | undefined;
      try {
        file = lore.inspectFile(positional);
      } catch (error) {
        if (!(error instanceof FileNotFoundError)) throw error;
      }
      if (file) {
        emitFile(file);
        return;
      }
      emitSymbol(lore.inspectSymbol({ name: positional }, inspectOpts));
      return;
    }
    throw new SymbolNotFoundError(
      'Provide a symbol name, file path, --symbol-id, --name, or --path to lore inspect.',
    );
  });
}

function handleRelations(args: string[]): number {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      'symbol-id': { type: 'string' },
      name: { type: 'string' },
      path: { type: 'string' },
      kind: { type: 'string' },
      direction: { type: 'string' },
      kinds: { type: 'string' },
      depth: { type: 'string' },
      'include-external': { type: 'boolean', default: false },
      limit: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  const direction = parseOptionalEnum(values.direction, RELATION_DIRECTIONS, '--direction');
  const kinds = parseEdgeKinds(values.kinds);
  const depth = parseOptionalPositiveInt(values.depth, '--depth');
  const limit = parseOptionalPositiveInt(values.limit, '--limit');
  const symbol = buildSymbolRef(values['symbol-id'], values.name, values.path, values.kind);

  return withLore(values.db, values.json, (lore) => {
    const result = lore.relations({
      symbol,
      file: symbol ? undefined : values.path,
      direction,
      kinds,
      depth,
      includeExternal: values['include-external'],
      limit,
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printRelations(result);
    }
  });
}

function handleTrace(args: string[]): number {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      'from-id': { type: 'string' },
      'from-name': { type: 'string' },
      'from-path': { type: 'string' },
      'to-id': { type: 'string' },
      'to-name': { type: 'string' },
      'to-path': { type: 'string' },
      'max-depth': { type: 'string' },
      'max-nodes': { type: 'string' },
      'include-source': { type: 'boolean', default: false },
      'max-source-lines': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  const maxDepth = parseOptionalPositiveInt(values['max-depth'], '--max-depth');
  const maxNodes = parseOptionalPositiveInt(values['max-nodes'], '--max-nodes');
  const maxSourceLines = parseOptionalPositiveInt(values['max-source-lines'], '--max-source-lines');
  const from = buildSymbolRef(values['from-id'], values['from-name'], values['from-path']);
  const to = buildSymbolRef(values['to-id'], values['to-name'], values['to-path']);

  return withLore(values.db, values.json, (lore) => {
    if (!from) {
      throw new SymbolNotFoundError('Provide --from-id or --from-name to lore trace.');
    }
    const result = lore.trace({
      from,
      to,
      maxDepth,
      maxNodes,
      includeSource: values['include-source'],
      maxSourceLines,
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printTrace(result);
    }
  });
}

function handleSource(args: string[]): number {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      'symbol-id': { type: 'string' },
      path: { type: 'string' },
      'start-line': { type: 'string' },
      'end-line': { type: 'string' },
      'context-lines': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  const startLine = parseOptionalPositiveInt(values['start-line'], '--start-line');
  const endLine = parseOptionalPositiveInt(values['end-line'], '--end-line');
  const contextLines = parseOptionalNonNegativeInt(values['context-lines'], '--context-lines');

  return withLore(values.db, values.json, (lore) => {
    const result = lore.source({
      symbolId: values['symbol-id'],
      path: values.path,
      startLine,
      endLine,
      contextLines,
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printSource(result);
    }
  });
}

function withLore(dbFlag: string | undefined, json: boolean, fn: (lore: LoreIndex) => void): number {
  const dbPath = resolve(dbFlag ?? join(process.cwd(), '.lore', 'lore.db'));
  const lore = openLore(dbPath);
  try {
    fn(lore);
    return 0;
  } catch (error) {
    return handleQueryError(error, json);
  } finally {
    lore.close();
  }
}

function handleQueryError(error: unknown, json: boolean): number {
  if (error instanceof AmbiguousSymbolError) {
    if (json) {
      console.log(JSON.stringify({
        ambiguous: true,
        message: error.message,
        candidates: error.candidates,
      }, null, 2));
    } else {
      console.error(error.message);
      for (const c of error.candidates) {
        console.error(`  ${c.id}  ${c.kind.padEnd(11)} ${c.qualifiedName} (${c.filePath}:${c.line})`);
      }
    }
    return 1;
  }
  if (error instanceof SymbolNotFoundError || error instanceof FileNotFoundError) {
    if (json) {
      console.log(JSON.stringify({ error: error.code, message: error.message }, null, 2));
    } else {
      console.error(error.message);
    }
    return 1;
  }
  throw error;
}

function buildSymbolRef(
  id: string | undefined,
  name: string | undefined,
  path: string | undefined,
  kind?: string,
): SymbolRef | undefined {
  if (id) return { id };
  if (name) return { name, ...(path ? { path } : {}), ...(kind ? { kind } : {}) };
  return undefined;
}

function printOverview(result: OverviewResult): void {
  console.log(`Lore Overview: ${result.rootDir}`);
  console.log(`  Indexed at: ${result.indexedAt}`);
  console.log(`  Files:      ${result.files} (${result.scipIndexedFiles} SCIP-indexed, ${result.coveragePercent}%)`);
  console.log(`  Symbols:    ${result.symbols}  Edges: ${result.edges}`);
  if (result.languages.length > 0) {
    console.log('  Languages:');
    for (const lang of result.languages) {
      console.log(`    ${lang.language.padEnd(16)} ${lang.files} files (${lang.scipIndexedFiles} SCIP, ${lang.symbols} symbols)`);
    }
  }
  if (result.units.length > 0) {
    console.log('  Units:');
    for (const unit of result.units) {
      const note = unit.error ? ` — ${unit.error}` : '';
      console.log(`    ${unit.id}: ${unit.status} (${unit.indexer ?? 'none'})${note}`);
    }
  }
  if (result.directories.length > 0) {
    console.log('  Directories:');
    for (const dir of result.directories) {
      console.log(`    ${dir.directory.padEnd(20)} ${dir.files} files, ${dir.symbols} symbols`);
    }
  }
  if (result.hubs.length > 0) {
    console.log('  Hubs:');
    for (const hub of result.hubs) {
      console.log(`    [${hub.incomingCount} refs] ${hub.kind.padEnd(10)} ${hub.qualifiedName} (${hub.filePath}:${hub.line}) [id: ${hub.id}]`);
    }
  }
}

function printSearch(result: SearchResult): void {
  if (result.symbols.length === 0 && result.files.length === 0) {
    console.log('No matches found.');
    return;
  }
  if (result.symbols.length > 0) {
    console.log(`Symbols (${result.symbols.length}):`);
    for (const s of result.symbols) {
      const exp = s.isExported ? ' [exported]' : '';
      console.log(`  ${s.qualifiedName}  ${s.kind}  ${s.filePath}:${s.selectionLine}${exp} [id: ${s.id}] (score ${s.score})`);
      if (s.signature) {
        console.log(`    ${s.signature}`);
      }
    }
  }
  if (result.files.length > 0) {
    console.log(`Files (${result.files.length}):`);
    for (const f of result.files) {
      const scip = f.scipIndexed ? 'SCIP' : 'unindexed';
      console.log(`  ${f.path} (${f.language}, ${f.lineCount} lines, ${scip})`);
    }
  }
}

function printSymbolInspection(result: SymbolInspection): void {
  const s = result.symbol;
  const exp = s.isExported ? ' [exported]' : '';
  console.log(`${s.kind} ${s.qualifiedName} [id: ${s.id}]${exp}`);
  console.log(`  File:      ${s.filePath}:${s.selectionLine}:${s.selectionCol} (lines ${s.startLine}-${s.endLine})`);
  if (s.signature) console.log(`  Signature: ${s.signature}`);
  if (result.parent) {
    console.log(`  Parent:    ${result.parent.kind} ${result.parent.qualifiedName} (${result.parent.filePath}:${result.parent.line})`);
  }
  if (s.documentation) {
    console.log(`  Docs:      ${s.documentation.replace(/\r?\n/gu, '\n             ')}`);
  }
  const c = result.counts;
  console.log(
    `  Counts:    callers=${c.callers} callees=${c.callees} refs=${c.references} impls=${c.implementations} supertypes=${c.supertypes} typeUsers=${c.typeUsers} typeDeps=${c.typeDeps}`,
  );
  if (result.children.length > 0) {
    console.log(`  Children (${result.children.length}):`);
    for (const child of result.children) {
      console.log(`    ${child.kind.padEnd(11)} ${child.name} (${child.filePath}:${child.line}) [id: ${child.id}]`);
    }
  }
  printEdgePreview('Callers', result.preview.callers, 'source');
  printEdgePreview('Callees', result.preview.callees, 'target');
  printEdgePreview('Implementations', result.preview.implementations, 'source');
  printEdgePreview('Supertypes', result.preview.supertypes, 'target');
  if (result.source) {
    console.log(`  Source (${result.source.startLine}-${result.source.endLine}):`);
    printNumberedSource(result.source, '    ');
  }
}

function printEdgePreview(label: string, edges: readonly EdgeRecord[], side: 'source' | 'target'): void {
  if (edges.length === 0) return;
  console.log(`  ${label} (${edges.length}):`);
  for (const e of edges) {
    const name = side === 'source' ? (e.sourceName ?? e.sourceFile) : e.targetName;
    const loc = e.line !== null ? `${e.sourceFile}:${e.line}` : e.sourceFile;
    const ext = side === 'target' && e.targetIsExternal ? ' [external]' : '';
    console.log(`    ${name} (${loc}) [${e.kind}]${ext}`);
  }
}

function printFileInspection(result: FileInspection): void {
  const f = result.file;
  const scip = f.scipIndexed ? 'SCIP-indexed' : 'unindexed';
  console.log(`File: ${f.path} (${f.language}, ${f.lineCount} lines, ${f.sizeBytes} bytes, ${scip})`);
  if (result.imports.length > 0) {
    console.log(`  Imports (${result.imports.length}):`);
    for (const imp of result.imports) {
      const dest = imp.targetFile ?? imp.externalPackage ?? 'external';
      const line = imp.line !== null ? ` (line ${imp.line})` : '';
      console.log(`    ${imp.rawSpecifier} -> ${dest}${line}`);
    }
  }
  if (result.importers.length > 0) {
    console.log(`  Importers (${result.importers.length}):`);
    for (const imp of result.importers) {
      const line = imp.line !== null ? ` (line ${imp.line})` : '';
      console.log(`    ${imp.sourceFile}${line}`);
    }
  }
  if (result.symbols.length > 0) {
    console.log(`  Symbols (${result.symbols.length}):`);
    for (const s of result.symbols) {
      const exp = s.isExported ? ' [exported]' : '';
      console.log(`    L${String(s.selectionLine).padEnd(4)} ${s.kind.padEnd(11)} ${s.qualifiedName}${exp} [id: ${s.id}]`);
    }
  }
}

function printRelations(result: RelationsResult): void {
  const trunc = result.truncated ? ', truncated' : '';
  console.log(`Relations (${result.direction}, depth ${result.depthUsed}, ${result.edges.length} edge(s)${trunc}):`);
  if (result.anchor.type === 'symbol') {
    const a = result.anchor.symbol;
    console.log(`  Anchor: ${a.kind} ${a.qualifiedName} (${a.filePath}:${a.line}) [id: ${a.id}]`);
  } else {
    console.log(`  Anchor: file ${result.anchor.path}`);
  }
  if (result.edges.length === 0) {
    console.log('  (none)');
    return;
  }
  for (const e of result.edges) {
    const hop = e.hop !== undefined ? `[hop ${e.hop}] ` : '';
    const loc = e.line !== null ? `${e.sourceFile}:${e.line}` : e.sourceFile;
    const src = e.sourceName ?? e.sourceFile;
    const ext = e.targetIsExternal ? ' [external]' : '';
    console.log(`  ${hop}${e.kind.padEnd(10)} ${loc}  ${src} -> ${e.targetName}${ext}`);
  }
}

function printTrace(result: TraceResult): void {
  const trunc = result.truncated ? ', truncated' : '';
  if (result.mode === 'shortest_path') {
    if (!result.found) {
      console.log(`Trace (shortest_path, not found): ${result.from.qualifiedName} -> ${result.to?.qualifiedName ?? ''}`);
      return;
    }
    console.log(`Trace (shortest_path, found, ${result.steps.length} step(s)):`);
    for (const step of result.steps) {
      const callSite = step.callFile && step.callLine !== null ? ` [called at ${step.callFile}:${step.callLine}]` : '';
      console.log(`  ${step.depth}. ${step.symbol.qualifiedName} (${step.symbol.filePath}:${step.symbol.line})${callSite}`);
      if (step.source) {
        for (const line of step.source.split('\n')) {
          console.log(`     | ${line}`);
        }
      }
    }
    return;
  }

  console.log(`Trace (call_tree, ${result.steps.length} node(s)${trunc}):`);
  for (const step of result.steps) {
    const indent = '  '.repeat(step.depth + 1);
    const callSite = step.callFile && step.callLine !== null ? ` [at ${step.callFile}:${step.callLine}]` : '';
    console.log(`${indent}${step.symbol.qualifiedName} (${step.symbol.filePath}:${step.symbol.line})${callSite}`);
    if (step.source) {
      for (const line of step.source.split('\n')) {
        console.log(`${indent}  | ${line}`);
      }
    }
  }
}

function printSource(result: SourceResult): void {
  const symSuffix = result.symbol ? ` — ${result.symbol.kind} ${result.symbol.qualifiedName}` : '';
  console.log(`${result.path}:${result.startLine}-${result.endLine} (${result.language}, ${result.totalLines} total lines)${symSuffix}`);
  if (result.endLine < result.startLine) {
    console.log('(empty file)');
    return;
  }
  printNumberedSource(result, '');
}

function printNumberedSource(source: SourceResult, indent: string): void {
  if (source.endLine < source.startLine) return;
  const lines = source.content.split('\n');
  const width = String(source.endLine).length;
  for (let i = 0; i < lines.length; i++) {
    const lineNo = String(source.startLine + i).padStart(width);
    console.log(`${indent}${lineNo} | ${lines[i] ?? ''}`);
  }
}

function parseOptionalPositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer (received "${raw}")`);
  }
  return n;
}

function parseOptionalNonNegativeInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative integer (received "${raw}")`);
  }
  return n;
}

function parseOptionalEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  flag: string,
): T | undefined {
  if (raw === undefined) return undefined;
  if ((allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  throw new Error(`${flag} must be one of ${allowed.join(', ')} (received "${raw}")`);
}

function parseEdgeKinds(raw: string | undefined): EdgeKind[] | undefined {
  if (raw === undefined) return undefined;
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  const kinds: EdgeKind[] = [];
  for (const part of parts) {
    const valid = parseOptionalEnum(part, EDGE_KINDS, '--kinds');
    if (valid) kinds.push(valid);
  }
  return kinds;
}

function parsePort(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`--port must be an integer between 0 and 65535 (received "${raw}")`);
  }
  return n;
}

function waitForSignal(
  onShutdown: () => Promise<void>,
  registerExtra?: (trigger: () => void) => () => void,
): Promise<void> {
  return new Promise((resolveWait) => {
    let done = false;
    let cleanupExtra: (() => void) | undefined;
    const shutdown = (): void => {
      if (done) return;
      done = true;
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      cleanupExtra?.();
      void onShutdown().finally(() => resolveWait());
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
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
