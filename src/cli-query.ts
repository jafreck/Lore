/**
 * @module cli-query
 *
 * Read-only query subcommands for the Lore CLI (`overview`, `search`, `inspect`,
 * `relations`, `trace`, `source`, `communities`), aligned 1:1 with `LoreIndex`
 * and the MCP tool surface. Opens SQLite strictly read-only and supports both
 * concise human output and machine-readable `--json` output.
 */

import { join, resolve } from 'node:path';
import { type Command, InvalidArgumentError, Option } from 'commander';
import { openLore, type LoreIndex } from './query/lore-index.js';
import {
  AmbiguousSymbolError,
  CommunityNotFoundError,
  FileNotFoundError,
  SymbolNotFoundError,
  type CommunityGraphResult,
  type CommunityResolution,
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
  'call', 'reference', 'type_ref', 'implements', 'extends', 'overrides', 'import',
];
const SEARCH_TARGETS = ['symbols', 'files', 'both'] as const;
const RELATION_DIRECTIONS = ['incoming', 'outgoing', 'both'] as const;

type BaseOpts = { db?: string; json?: boolean };
type SelectorOpts = BaseOpts & { symbolId?: string; name?: string; path?: string; kind?: string };

// ─── Shared option parsers ───────────────────────────────────────────────────

export function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n <= 0) {
    throw new InvalidArgumentError(`${flag} must be a positive integer (received "${raw}")`);
  }
  return n;
}

export function parseNonNegativeInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < 0) {
    throw new InvalidArgumentError(`${flag} must be a non-negative integer (received "${raw}")`);
  }
  return n;
}

export function parseIntInRange(raw: string, flag: string, min: number, max: number): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isInteger(n) || n < min || n > max) {
    throw new InvalidArgumentError(`${flag} must be an integer between ${min} and ${max} (received "${raw}")`);
  }
  return n;
}

export function collectRepeatable(value: string, previous?: string[]): string[] {
  return previous ? [...previous, value] : [value];
}

// ─── Subcommand registration ─────────────────────────────────────────────────

export function registerQueryCommands(program: Command, setExitCode: (code: number) => void): void {
  const posInt = (flag: string) => (v: string): number => parsePositiveInt(v, flag);
  const nonNegInt = (flag: string) => (v: string): number => parseNonNegativeInt(v, flag);

  queryCommand(program, 'overview', 'Show codebase map (languages, units, dirs, hubs)')
    .option('--language <lang>', 'Filter overview to one language')
    .option('--unit <id>', 'Filter overview to one project unit ID')
    .option('--max-hubs <n>', 'Maximum hub symbols to return (default 15)', posInt('--max-hubs'))
    .option('--max-directories <n>', 'Maximum directories to return (default 20)', posInt('--max-directories'))
    .option('--directory-depth <n>', 'Directory nesting depth (1-5; auto-descends to 2 when nested)', (v) =>
      parseIntInRange(v, '--directory-depth', 1, 5),
    )
    .action((opts: BaseOpts & { language?: string; unit?: string; maxHubs?: number; maxDirectories?: number; directoryDepth?: number }) => {
      runWithLore(opts, setExitCode, (lore, json) => {
        emitResult(lore.overview(opts), json, printOverview);
      });
    });

  queryCommand(program, 'search <query...>', 'Search symbols (FTS5 BM25) and/or file paths')
    .addOption(new Option('--target <mode>', 'Search target (default "symbols")').choices(SEARCH_TARGETS))
    .option('--kind <kind>', 'Filter symbols by kind')
    .option('--language <lang>', 'Filter by language')
    .option('--unit <id>', 'Filter by project unit ID')
    .option('--path-prefix <prefix>', 'Restrict matches to files under this path prefix')
    .option('--exported-only', 'Return only exported/public symbols')
    .option('--limit <n>', 'Maximum results per category (default 20)', posInt('--limit'))
    .action((queryParts: string[], opts: BaseOpts & {
      target?: (typeof SEARCH_TARGETS)[number];
      kind?: string;
      language?: string;
      unit?: string;
      pathPrefix?: string;
      exportedOnly?: boolean;
      limit?: number;
    }) => {
      runWithLore(opts, setExitCode, (lore, json) => {
        const result = lore.search({
          query: queryParts.join(' '),
          target: opts.target,
          kind: opts.kind,
          language: opts.language,
          unit: opts.unit,
          pathPrefix: opts.pathPrefix,
          exportedOnly: opts.exportedOnly ? true : undefined,
          limit: opts.limit,
        });
        emitResult(result, json, printSearch);
      });
    });

  addSymbolSelectorOptions(
    queryCommand(program, 'inspect [target]', 'Inspect a symbol, file, or community in detail'),
    'File path (disambiguates --name, or inspects file)',
  )
    .option('--community-id <id>', 'Community ID to resolve to constituent files, ranges, and symbols')
    .option('--no-symbols', 'Omit constituent symbols when inspecting a community')
    .option('--max-symbols <n>', 'Max constituent symbols when inspecting a community (default 200)', nonNegInt('--max-symbols'))
    .option('--include-source', 'Include symbol definition source code')
    .option('--max-preview <n>', 'Max preview edges per category (default 10)', nonNegInt('--max-preview'))
    .action((positional: string | undefined, opts: SelectorOpts & { communityId?: string; symbols?: boolean; maxSymbols?: number; includeSource?: boolean; maxPreview?: number }) => {
      const inspectOpts = { includeSource: Boolean(opts.includeSource), maxPreview: opts.maxPreview };
      const explicitRef = buildSymbolRef(opts.symbolId, opts.name, opts.path, opts.kind);
      if (explicitRef && positional) {
        throw new Error('Cannot specify both a positional [target] argument and --symbol-id/--name');
      }
      if (opts.communityId && (positional || explicitRef || opts.path || opts.kind)) {
        throw new Error('Cannot combine --community-id with a symbol or file selector');
      }

      runWithLore(opts, setExitCode, (lore, json) => {
        if (opts.communityId) {
          emitResult(
            lore.resolveCommunity(opts.communityId, {
              includeSymbols: opts.symbols,
              maxSymbols: opts.maxSymbols,
            }),
            json,
            printCommunityResolution,
          );
          return;
        }
        if (explicitRef) {
          emitResult(lore.inspectSymbol(explicitRef, inspectOpts), json, printSymbolInspection);
          return;
        }
        if (positional && opts.path) {
          const ref: SymbolRef = { name: positional, path: opts.path, ...(opts.kind ? { kind: opts.kind } : {}) };
          emitResult(lore.inspectSymbol(ref, inspectOpts), json, printSymbolInspection);
          return;
        }
        if (opts.path) {
          emitResult(lore.inspectFile(opts.path), json, printFileInspection);
          return;
        }
        if (positional) {
          if (positional.includes('/') || positional.includes('\\')) {
            emitResult(lore.inspectFile(positional), json, printFileInspection);
            return;
          }
          if (opts.kind) {
            emitResult(lore.inspectSymbol({ name: positional, kind: opts.kind }, inspectOpts), json, printSymbolInspection);
            return;
          }
          try {
            emitResult(lore.inspectFile(positional), json, printFileInspection);
            return;
          } catch (error) {
            if (!(error instanceof FileNotFoundError)) throw error;
          }
          emitResult(lore.inspectSymbol({ name: positional }, inspectOpts), json, printSymbolInspection);
          return;
        }
        throw new SymbolNotFoundError('Provide a symbol name, file path, --symbol-id, --name, --path, or --community-id to lore inspect.');
      });
    });

  addSymbolSelectorOptions(
    queryCommand(program, 'relations', 'Traverse incoming/outgoing relationships'),
    'File path (disambiguates --name, or anchors file query)',
  )
    .addOption(new Option('--direction <dir>', 'Traversal direction (default "incoming")').choices(RELATION_DIRECTIONS))
    .option('--kinds <k1,k2>', `Comma-separated edge kinds (${EDGE_KINDS.join(', ')})`, parseEdgeKinds)
    .option('--depth <n>', 'Traversal depth in hops (1-5, default 1)', posInt('--depth'))
    .option('--include-external', 'Include external/library targets')
    .option('--limit <n>', 'Maximum edges to return (default 200)', posInt('--limit'))
    .action((opts: SelectorOpts & {
      direction?: (typeof RELATION_DIRECTIONS)[number];
      kinds?: EdgeKind[];
      depth?: number;
      includeExternal?: boolean;
      limit?: number;
    }) => {
      const symbol = buildSymbolRef(opts.symbolId, opts.name, opts.path, opts.kind);
      runWithLore(opts, setExitCode, (lore, json) => {
        const result = lore.relations({
          symbol,
          file: symbol ? undefined : opts.path,
          direction: opts.direction,
          kinds: opts.kinds,
          depth: opts.depth,
          includeExternal: Boolean(opts.includeExternal),
          limit: opts.limit,
        });
        emitResult(result, json, printRelations);
      });
    });

  queryCommand(program, 'trace', 'Find shortest call path or expand call tree')
    .option('--from-id <id>', 'Start symbol ID')
    .option('--from-name <name>', 'Start symbol name or qualified name')
    .option('--from-path <path>', 'Optional file path to disambiguate --from-name')
    .option('--to-id <id>', 'Destination symbol ID (shortest-path mode)')
    .option('--to-name <name>', 'Destination symbol name (shortest-path mode)')
    .option('--to-path <path>', 'Optional file path to disambiguate --to-name')
    .option('--max-depth <n>', 'Maximum call depth (default 5)', posInt('--max-depth'))
    .option('--max-nodes <n>', 'Maximum nodes in call-tree mode (default 50)', posInt('--max-nodes'))
    .option('--include-source', 'Include source snippets for each step')
    .option('--max-source-lines <n>', 'Max source lines per step (default 40)', posInt('--max-source-lines'))
    .action((opts: BaseOpts & {
      fromId?: string;
      fromName?: string;
      fromPath?: string;
      toId?: string;
      toName?: string;
      toPath?: string;
      maxDepth?: number;
      maxNodes?: number;
      includeSource?: boolean;
      maxSourceLines?: number;
    }) => {
      const from = buildSymbolRef(opts.fromId, opts.fromName, opts.fromPath);
      const to = buildSymbolRef(opts.toId, opts.toName, opts.toPath);
      runWithLore(opts, setExitCode, (lore, json) => {
        if (!from) throw new SymbolNotFoundError('Provide --from-id or --from-name to lore trace.');
        const result = lore.trace({
          from,
          to,
          maxDepth: opts.maxDepth,
          maxNodes: opts.maxNodes,
          includeSource: Boolean(opts.includeSource),
          maxSourceLines: opts.maxSourceLines,
        });
        emitResult(result, json, printTrace);
      });
    });

  addSymbolSelectorOptions(
    queryCommand(program, 'source', 'Read exact 1-based persisted source lines'),
    'Repo-relative (or absolute) file path (disambiguates --name, or reads file)',
  )
    .option('--start-line <n>', '1-based start line', posInt('--start-line'))
    .option('--end-line <n>', '1-based inclusive end line', posInt('--end-line'))
    .option('--context-lines <n>', 'Extra context lines above and below (default 0)', nonNegInt('--context-lines'))
    .action((opts: SelectorOpts & { startLine?: number; endLine?: number; contextLines?: number }) => {
      const symbol = buildSymbolRef(opts.symbolId, opts.name, opts.path, opts.kind);
      runWithLore(opts, setExitCode, (lore, json) => {
        const result = lore.source({
          symbol,
          path: symbol ? undefined : opts.path,
          startLine: opts.startLine,
          endLine: opts.endLine,
          contextLines: opts.contextLines,
        });
        emitResult(result, json, printSource);
      });
    });

  queryCommand(program, 'communities', 'Explore hierarchical symbol communities and drill down')
    .option('--parent-id <id>', 'Community ID to drill into (omit for root-level communities)')
    .option('--max-nodes <n>', 'Maximum community nodes to return (default 50)', posInt('--max-nodes'))
    .option('--max-edges <n>', 'Maximum inter-community edges to return (default 200)', nonNegInt('--max-edges'))
    .action((opts: BaseOpts & { parentId?: string; maxNodes?: number; maxEdges?: number }) => {
      runWithLore(opts, setExitCode, (lore, json) => {
        const graph = lore.communityGraph({
          parentId: opts.parentId,
          maxNodes: opts.maxNodes,
          maxEdges: opts.maxEdges,
        });
        if (opts.parentId && graph.totals.nodes === 0) {
          emitResult(lore.resolveCommunity(opts.parentId), json, printCommunityResolution);
          return;
        }
        emitResult(graph, json, printCommunityGraph);
      });
    });
}

function queryCommand(program: Command, name: string, description: string): Command {
  return program
    .command(name)
    .description(description)
    .option('--db <path>', 'SQLite DB path (default ".lore/lore.db")')
    .option('--json', 'Emit JSON');
}

function addSymbolSelectorOptions(cmd: Command, pathDescription: string): Command {
  return cmd
    .option('--symbol-id <id>', 'Deterministic symbol ID')
    .option('--name <name>', 'Symbol name or qualified name')
    .option('--path <path>', pathDescription)
    .option('--kind <kind>', 'Optional symbol kind to disambiguate --name');
}

// ─── DB lifecycle & typed error formatting ───────────────────────────────────

function runWithLore(
  opts: BaseOpts,
  setExitCode: (code: number) => void,
  fn: (lore: LoreIndex, json: boolean) => void,
): void {
  const json = Boolean(opts.json);
  const dbPath = resolve(opts.db ?? join(process.cwd(), '.lore', 'lore.db'));
  const lore = openLore(dbPath);
  try {
    fn(lore, json);
  } catch (error) {
    setExitCode(handleQueryError(error, json));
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
      console.log(JSON.stringify({ ambiguous: true, message: error.message, candidates: error.candidates }, null, 2));
    } else {
      console.error(error.message);
      for (const c of error.candidates) {
        console.error(`  ${c.id}  ${c.kind.padEnd(11)} ${c.qualifiedName} (${c.filePath}:${c.line})`);
      }
    }
    return 1;
  }
  if (error instanceof SymbolNotFoundError || error instanceof FileNotFoundError || error instanceof CommunityNotFoundError) {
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

function printCommunityGraph(result: CommunityGraphResult): void {
  const scopePath = result.scope.length > 0 ? result.scope.map((c) => `${c.label} [${c.id}]`).join(' > ') : 'root';
  console.log(`Communities (${scopePath}, level ${result.level}): ${result.totals.nodes} node(s), ${result.totals.edges} edge(s), ${result.totals.files} file(s), ${result.totals.symbols} symbol(s), ${result.totals.lines} line(s)`);
  if (result.nodes.length === 0) {
    console.log('  (none)');
    return;
  }
  for (const node of result.nodes) {
    const drill = node.canDrillDown ? ' [+]' : '';
    const hubs = node.hubSymbols.length > 0 ? ` hubs: ${node.hubSymbols.slice(0, 3).join(', ')}` : '';
    console.log(`  ${node.id}  ${node.kind.padEnd(12)} ${node.label}${drill} (${node.fileCount} files, ${node.symbolCount} syms, ${node.totalLines} lines)${hubs}`);
  }
  if (result.edges.length > 0) {
    console.log(`  Edges (${result.edges.length}${result.truncatedEdges ? ', truncated' : ''}):`);
    for (const edge of result.edges) {
      console.log(`    ${edge.from} -> ${edge.to} (weight ${edge.weight})`);
    }
  }
}

function printCommunityResolution(result: CommunityResolution): void {
  console.log(`Community: ${result.label} [${result.id}] (${result.kind}, level ${result.level})`);
  console.log(`  Stats: ${result.fileCount} file(s), ${result.symbolCount} symbol(s), ${result.totalLines} line(s)`);
  if (result.wholeFiles.length > 0) {
    console.log(`  Whole files (${result.wholeFiles.length}):`);
    for (const filePath of result.wholeFiles) {
      console.log(`    ${filePath}`);
    }
  }
  if (result.partialFiles.length > 0) {
    console.log(`  Partial files (${result.partialFiles.length}):`);
    for (const pf of result.partialFiles) {
      const rangeStr = pf.ranges.map((r) => `L${r.start}-${r.end}`).join(', ');
      console.log(`    ${pf.filePath} (${pf.ownedLines}/${pf.totalLines} lines: ${rangeStr})`);
    }
  }
  if (result.symbols.length > 0) {
    const trunc = result.truncatedSymbols ? ` of ${result.symbolCount}, truncated` : '';
    console.log(`  Symbols (${result.symbols.length}${trunc}):`);
    for (const sym of result.symbols) {
      console.log(`    ${sym.filePath}:L${sym.startLine}-${sym.endLine}  ${sym.kind.padEnd(10)} ${sym.name} [id: ${sym.id}]`);
    }
  }
}

// ─── Argument helpers ────────────────────────────────────────────────────────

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

function parseEdgeKinds(raw: string): EdgeKind[] {
  const parts = raw.split(',').map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw new InvalidArgumentError(
      `--kinds must be a non-empty comma-separated list of ${EDGE_KINDS.join(', ')} (received "${raw}")`,
    );
  }
  return parts.map((part) => {
    if (!(EDGE_KINDS as readonly string[]).includes(part)) {
      throw new InvalidArgumentError(`--kinds must be one of ${EDGE_KINDS.join(', ')} (received "${part}")`);
    }
    return part as EdgeKind;
  });
}
