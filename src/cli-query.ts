/**
 * @module cli-query
 *
 * Read-only query subcommands for the Lore CLI (`overview`, `search`, `inspect`,
 * `relations`, `trace`, `source`), aligned 1:1 with `LoreIndex` and the MCP tool
 * surface. Opens SQLite strictly read-only and supports both concise human output
 * and machine-readable `--json` output.
 */

import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openLore, type LoreIndex } from './query/lore-index.js';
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

export type QueryCommand = 'overview' | 'search' | 'inspect' | 'relations' | 'trace' | 'source';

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

export const QUERY_COMMANDS_SUMMARY = `  lore overview [options]           Show codebase map (languages, units, dirs, hubs)
  lore search <query> [options]     Search symbols (FTS5 BM25) and/or file paths
  lore inspect [target] [options]   Inspect a symbol or file in detail
  lore relations [options]          Traverse incoming/outgoing relationships
  lore trace [options]              Find shortest call path or expand call tree
  lore source [options]             Read exact 1-based persisted source lines`;

export const QUERY_COMMANDS_USAGE = `Options (lore overview):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --language <lang>        Filter overview to one language
  --unit <id>              Filter overview to one project unit ID
  --max-hubs <n>           Maximum hub symbols to return (default 15)
  --max-directories <n>    Maximum directories to return (default 20)
  --directory-depth <n>    Directory nesting depth (1-5; auto-descends to 2 when nested)
  --json                   Emit JSON

Options (lore search <query>):
  --db <path>              SQLite DB path (default ".lore/lore.db")
  --target <mode>          symbols, files, or both (default "symbols")
  --kind <kind>            Filter symbols by kind
  --language <lang>        Filter by language
  --unit <id>              Filter by project unit ID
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
  --name <name>            Symbol name or qualified name
  --path <path>            Repo-relative (or absolute) file path (disambiguates --name, or reads file)
  --kind <kind>            Optional symbol kind to disambiguate --name
  --start-line <n>         1-based start line
  --end-line <n>           1-based inclusive end line
  --context-lines <n>      Extra context lines above and below (default 0)
  --json                   Emit JSON`;

export function runQueryCommand(command: QueryCommand, args: string[], printUsage: () => void): number {
  switch (command) {
    case 'overview':
      return handleOverview(args, printUsage);
    case 'search':
      return handleSearch(args, printUsage);
    case 'inspect':
      return handleInspect(args, printUsage);
    case 'relations':
      return handleRelations(args, printUsage);
    case 'trace':
      return handleTrace(args, printUsage);
    case 'source':
      return handleSource(args, printUsage);
  }
}

export function parseOptionalPositiveInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${flag} must be a positive integer (received "${raw}")`);
  }
  return n;
}

// ─── Subcommand handlers ─────────────────────────────────────────────────────

function handleOverview(args: string[], printUsage: () => void): number {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      language: { type: 'string' },
      unit: { type: 'string' },
      'max-hubs': { type: 'string' },
      'max-directories': { type: 'string' },
      'directory-depth': { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) { printUsage(); return 0; }
  const maxHubs = parseOptionalPositiveInt(values['max-hubs'], '--max-hubs');
  const maxDirectories = parseOptionalPositiveInt(values['max-directories'], '--max-directories');
  const directoryDepth = parseOptionalIntInRange(values['directory-depth'], '--directory-depth', 1, 5);

  return withLore(values.db, values.json, (lore) => {
    const result = lore.overview({
      language: values.language,
      unit: values.unit,
      maxHubs,
      maxDirectories,
      directoryDepth,
    });
    emitResult(result, values.json, printOverview);
  });
}

function handleSearch(args: string[], printUsage: () => void): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      target: { type: 'string' },
      kind: { type: 'string' },
      language: { type: 'string' },
      unit: { type: 'string' },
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
      unit: values.unit,
      pathPrefix: values['path-prefix'],
      exportedOnly: values['exported-only'] ? true : undefined,
      limit,
    });
    emitResult(result, values.json, printSearch);
  });
}

function handleInspect(args: string[], printUsage: () => void): number {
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
  if (positionals.length > 1) {
    throw new Error(
      `Expected at most 1 positional argument [name-or-path], received ${positionals.length}: ${positionals.join(', ')}`,
    );
  }
  const maxPreview = parseOptionalNonNegativeInt(values['max-preview'], '--max-preview');
  const inspectOpts = { includeSource: values['include-source'], maxPreview };
  const explicitRef = buildSymbolRef(values['symbol-id'], values.name, values.path, values.kind);
  const positional = positionals[0];
  if (explicitRef && positional) {
    throw new Error('Cannot specify both a positional [name-or-path] argument and --symbol-id/--name');
  }

  return withLore(values.db, values.json, (lore) => {
    if (explicitRef) {
      emitResult(lore.inspectSymbol(explicitRef, inspectOpts), values.json, printSymbolInspection);
      return;
    }
    if (positional && values.path) {
      const ref: SymbolRef = {
        name: positional,
        path: values.path,
        ...(values.kind ? { kind: values.kind } : {}),
      };
      emitResult(lore.inspectSymbol(ref, inspectOpts), values.json, printSymbolInspection);
      return;
    }
    if (values.path) {
      emitResult(lore.inspectFile(values.path), values.json, printFileInspection);
      return;
    }
    if (positional) {
      if (positional.includes('/') || positional.includes('\\')) {
        emitResult(lore.inspectFile(positional), values.json, printFileInspection);
        return;
      }
      if (values.kind) {
        emitResult(lore.inspectSymbol({ name: positional, kind: values.kind }, inspectOpts), values.json, printSymbolInspection);
        return;
      }
      try {
        emitResult(lore.inspectFile(positional), values.json, printFileInspection);
        return;
      } catch (error) {
        if (!(error instanceof FileNotFoundError)) throw error;
      }
      emitResult(lore.inspectSymbol({ name: positional }, inspectOpts), values.json, printSymbolInspection);
      return;
    }
    throw new SymbolNotFoundError(
      'Provide a symbol name, file path, --symbol-id, --name, or --path to lore inspect.',
    );
  });
}

function handleRelations(args: string[], printUsage: () => void): number {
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
    emitResult(result, values.json, printRelations);
  });
}

function handleTrace(args: string[], printUsage: () => void): number {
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
    emitResult(result, values.json, printTrace);
  });
}

function handleSource(args: string[], printUsage: () => void): number {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      db: { type: 'string' },
      'symbol-id': { type: 'string' },
      name: { type: 'string' },
      path: { type: 'string' },
      kind: { type: 'string' },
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
  const symbol = buildSymbolRef(values['symbol-id'], values.name, values.path, values.kind);

  return withLore(values.db, values.json, (lore) => {
    const result = lore.source({
      symbol,
      path: symbol ? undefined : values.path,
      startLine,
      endLine,
      contextLines,
    });
    emitResult(result, values.json, printSource);
  });
}

// ─── DB lifecycle & typed error formatting ───────────────────────────────────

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

function emitResult<T>(result: T, json: boolean, printHuman: (value: T) => void): void {
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printHuman(result);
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

// ─── Human-readable printers ─────────────────────────────────────────────────

function printOverview(result: OverviewResult): void {
  console.log(`Lore Overview: ${result.rootDir}`);
  console.log(`  Files:   ${result.files} (${result.scipIndexedFiles} SCIP-indexed, ${result.coveragePercent}%)`);
  console.log(`  Symbols: ${result.symbols}  Edges: ${result.edges}`);
  if (result.languages.length > 0) {
    console.log('  Languages:');
    for (const lang of result.languages) {
      console.log(`    ${lang.language.padEnd(14)} ${lang.files} files (${lang.scipIndexedFiles} SCIP, ${lang.symbols} symbols)`);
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
      console.log(`    [${hub.incomingCount} refs] ${hub.kind} ${hub.qualifiedName} (${hub.filePath}:${hub.line}) [id: ${hub.id}]`);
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
      if (s.signature) console.log(`    ${s.signature}`);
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
        for (const line of step.source.split('\n')) console.log(`     | ${line}`);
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
      for (const line of step.source.split('\n')) console.log(`${indent}  | ${line}`);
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

// ─── Argument parsers ────────────────────────────────────────────────────────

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

function parseOptionalNonNegativeInt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${flag} must be a non-negative integer (received "${raw}")`);
  }
  return n;
}

function parseOptionalIntInRange(
  raw: string | undefined,
  flag: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${flag} must be an integer between ${min} and ${max} (received "${raw}")`);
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
  const parts = raw.split(',').map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new Error(`--kinds must be a non-empty comma-separated list of ${EDGE_KINDS.join(', ')} (received "${raw}")`);
  }
  return parts.map((part) => parseOptionalEnum(part, EDGE_KINDS, '--kinds') as EdgeKind);
}
