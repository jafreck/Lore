/**
 * @module server/mcp-server
 *
 * Read-only MCP server exposing 7 orthogonal code-intelligence tools backed
 * directly by a `LoreIndex` handle:
 *
 *   1. lore_overview    — codebase map (languages, units, directories, hub symbols)
 *   2. lore_search      — deterministic symbol (FTS5 BM25) and file search
 *   3. lore_inspect     — deep symbol, file, or community inspection
 *   4. lore_relations   — multi-hop incoming/outgoing relationships for symbols or files
 *   5. lore_trace       — shortest call path between two symbols or bounded call tree
 *   6. lore_source      — exact 1-based persisted source lines by symbol or path
 *   7. lore_communities — hierarchical symbol communities and drill-down
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { LoreIndex } from '../query/lore-index.js';
import {
  AmbiguousSymbolError,
  CommunityNotFoundError,
  FileNotFoundError,
  SymbolNotFoundError,
  type EdgeKind,
  type EdgeRecord,
  type SymbolRecord,
  type SymbolRef,
} from '../types.js';
import { LORE_VERSION } from '../version.js';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

const EDGE_KIND_ENUM = z.enum([
  'call',
  'reference',
  'type_ref',
  'implements',
  'extends',
  'overrides',
  'import',
]);

const MCP_INSTRUCTIONS =
  'Lore provides deterministic, SCIP-derived code intelligence over a persisted SQLite index. ' +
  'All paths are repo-relative POSIX paths (absolute paths are also normalized) and all line/column numbers are 1-based. ' +
  'Recommended workflow: ' +
  '(1) Start with `lore_overview` to see languages, project units, directories, coverage, and top hub symbols; ' +
  '(2) Find symbols or files with `lore_search`; ' +
  '(3) Call `lore_inspect` on a symbol, file, or `community_id` to get its definition/members/outline; ' +
  '(4) Traverse multi-hop callers, callees, references, implementations, types, or imports with `lore_relations`; ' +
  '(5) Trace execution paths between two symbols or expand call trees with `lore_trace`; ' +
  '(6) Read exact source ranges with `lore_source`; ' +
  '(7) Explore hierarchical symbol communities and drill down with `lore_communities` (drilling into a leaf returns its resolved files and symbols).';

type ToolContent = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

type McpEdge = Omit<EdgeRecord, 'roles' | 'targetScipId'> & { targetScipId?: string };

function toMcpEdge(edge: EdgeRecord): McpEdge {
  const out: McpEdge = {
    kind: edge.kind,
    sourceId: edge.sourceId,
    sourceName: edge.sourceName,
    sourceFile: edge.sourceFile,
    targetId: edge.targetId,
    targetName: edge.targetName,
    targetFile: edge.targetFile,
    targetIsExternal: edge.targetIsExternal,
    line: edge.line,
    col: edge.col,
  };
  if (edge.targetScipId !== null) out.targetScipId = edge.targetScipId;
  if (edge.hop !== undefined) out.hop = edge.hop;
  return out;
}

function toCompactSymbol(sym: SymbolRecord & { score: number }) {
  return {
    id: sym.id,
    name: sym.name,
    qualifiedName: sym.qualifiedName,
    kind: sym.kind,
    filePath: sym.filePath,
    startLine: sym.startLine,
    endLine: sym.endLine,
    selectionLine: sym.selectionLine,
    signature: sym.signature,
    isExported: sym.isExported,
    score: sym.score,
    parentId: sym.parentId,
  };
}

function runTool(fn: () => unknown): ToolContent {
  try {
    const data = fn();
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  } catch (error) {
    if (error instanceof AmbiguousSymbolError) {
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ambiguous: true,
            message: error.message,
            candidates: error.candidates,
          }),
        }],
      };
    }
    if (error instanceof SymbolNotFoundError || error instanceof FileNotFoundError || error instanceof CommunityNotFoundError) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: error.code, message: error.message }) }],
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: 'INTERNAL_ERROR', message }) }],
    };
  }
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

/**
 * Create a read-only `McpServer` wired to `lore` with all 7 orthogonal tools.
 */
export function createLoreMcpServer(lore: LoreIndex, version = LORE_VERSION): McpServer {
  const server = new McpServer(
    { name: 'lore', version },
    { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS },
  );

  // 1. lore_overview
  server.registerTool(
    'lore_overview',
    {
      description: 'Get a high-level map of the indexed codebase: languages, project units, SCIP coverage, directories, and most-referenced hub symbols.',
      inputSchema: {
        language: z.string().optional().describe('Filter overview to one language (e.g. "typescript", "rust").'),
        unit: z.string().optional().describe('Filter overview to one project unit ID.'),
        max_hubs: z.number().int().min(1).max(100).optional().describe('Maximum hub symbols to return (default 15).'),
        max_directories: z.number().int().min(1).max(200).optional().describe('Maximum directories to return (default 20).'),
        directory_depth: z.number().int().min(1).max(5).optional().describe('Directory nesting depth for grouping (1-5; auto-descends to 2 when a single top-level directory holds nested files).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => runTool(() => lore.overview({
      language: args.language,
      unit: args.unit,
      maxHubs: args.max_hubs,
      maxDirectories: args.max_directories,
      directoryDepth: args.directory_depth,
    })),
  );

  // 2. lore_search
  server.registerTool(
    'lore_search',
    {
      description: 'Deterministically search symbols (exact match + FTS5 BM25 with camelCase/snake_case splitting) and/or file paths.',
      inputSchema: {
        query: z.string().describe('Search query (symbol name, partial identifier, qualified name, or file substring).'),
        target: z.enum(['symbols', 'files', 'both']).optional().describe('What to search (default "symbols").'),
        kind: z.string().optional().describe('Filter symbols by kind (e.g. "function", "method", "class", "interface").'),
        language: z.string().optional().describe('Filter by language (e.g. "typescript", "python", "go").'),
        unit: z.string().optional().describe('Filter by project unit ID.'),
        path_prefix: z.string().optional().describe('Restrict matches to files under this repo-relative path prefix.'),
        exported_only: z.boolean().optional().describe('Return only exported/public symbols.'),
        include_docs: z.boolean().optional().describe('Include full symbol fields including documentation and scipId (default false).'),
        limit: z.number().int().min(1).max(200).optional().describe('Maximum results per category (default 20).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => runTool(() => {
      const result = lore.search({
        query: args.query,
        target: args.target,
        kind: args.kind,
        language: args.language,
        unit: args.unit,
        pathPrefix: args.path_prefix,
        exportedOnly: args.exported_only,
        limit: args.limit,
      });
      if (args.include_docs) return result;
      return {
        symbols: result.symbols.map(toCompactSymbol),
        files: result.files,
      };
    }),
  );

  // 3. lore_inspect
  server.registerTool(
    'lore_inspect',
    {
      description: 'Inspect a single symbol (definition location, signature, docs, parent/children, relationship summary, optional source), a file (language, imports, importers, symbol outline), OR a community (constituent whole files, split-file line ranges, and top-level symbols).',
      inputSchema: {
        symbol_id: z.string().optional().describe('Deterministic symbol ID.'),
        name: z.string().optional().describe('Symbol name or qualified name (e.g. "AuthService.verify").'),
        path: z.string().optional().describe('Repo-relative file path (disambiguates `name`, or inspects the file when neither `symbol_id` nor `name` is set).'),
        community_id: z.string().optional().describe('Community ID (e.g. "c-a1b2c3d4e5f60718") returned by `lore_communities` to inspect its files, line ranges, and symbols.'),
        kind: z.string().optional().describe('Optional symbol kind to disambiguate `name`.'),
        include_source: z.boolean().optional().describe('Include the symbol definition source code (default false).'),
        max_preview: z.number().int().min(0).max(100).optional().describe('Max preview edges per category (default 10).'),
        include_symbols: z.boolean().optional().describe('Include constituent top-level symbols when inspecting a community (default true).'),
        max_symbols: z.number().int().min(0).max(500).optional().describe('Max constituent top-level symbols to return when inspecting a community (default 200).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => runTool(() => {
      if (args.community_id && (args.symbol_id || args.name || args.path || args.kind)) {
        throw new Error('Cannot combine `community_id` with `symbol_id`, `name`, `path`, or `kind` in lore_inspect.');
      }
      if (args.community_id) {
        return lore.resolveCommunity(args.community_id, {
          includeSymbols: args.include_symbols,
          maxSymbols: args.max_symbols,
        });
      }
      const ref = buildSymbolRef(args.symbol_id, args.name, args.path, args.kind);
      if (ref) {
        const inspection = lore.inspectSymbol(ref, {
          includeSource: args.include_source,
          maxPreview: args.max_preview,
        });
        return {
          ...inspection,
          preview: {
            callers: inspection.preview.callers.map(toMcpEdge),
            callees: inspection.preview.callees.map(toMcpEdge),
            implementations: inspection.preview.implementations.map(toMcpEdge),
            supertypes: inspection.preview.supertypes.map(toMcpEdge),
          },
        };
      }
      if (args.path) {
        return lore.inspectFile(args.path);
      }
      throw new SymbolNotFoundError('Provide `symbol_id`, `name`, `path`, or `community_id` to lore_inspect.');
    }),
  );

  // 4. lore_relations
  server.registerTool(
    'lore_relations',
    {
      description: 'Query and traverse incoming/outgoing relationships (call, reference, type_ref, implements, extends, overrides, import) for a symbol or file up to 5 hops.',
      inputSchema: {
        symbol_id: z.string().optional().describe('Anchor symbol ID.'),
        name: z.string().optional().describe('Anchor symbol name or qualified name.'),
        path: z.string().optional().describe('File path (disambiguates `name`, or anchors a file-level import/edge query when no symbol is specified).'),
        kind: z.string().optional().describe('Optional symbol kind to disambiguate `name`.'),
        direction: z.enum(['incoming', 'outgoing', 'both']).optional().describe('Traversal direction (default "incoming").'),
        kinds: z.array(EDGE_KIND_ENUM).optional().describe('Edge kinds to include (default: all).'),
        depth: z.number().int().min(1).max(5).optional().describe('Traversal depth in hops (1-5, default 1).'),
        include_external: z.boolean().optional().describe('Include external/library targets (default false).'),
        limit: z.number().int().min(1).max(1000).optional().describe('Maximum edges to return (default 200).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => runTool(() => {
      const symbol = buildSymbolRef(args.symbol_id, args.name, args.path, args.kind);
      const result = lore.relations({
        symbol,
        file: symbol ? undefined : args.path,
        direction: args.direction,
        kinds: args.kinds as EdgeKind[] | undefined,
        depth: args.depth,
        includeExternal: args.include_external,
        limit: args.limit,
      });
      return {
        ...result,
        edges: result.edges.map(toMcpEdge),
      };
    }),
  );

  // 5. lore_trace
  server.registerTool(
    'lore_trace',
    {
      description: 'Find the shortest call path between `from` and `to` symbols, or expand a bounded forward call tree starting from `from`.',
      inputSchema: {
        from_id: z.string().optional().describe('Start symbol ID.'),
        from_name: z.string().optional().describe('Start symbol name or qualified name.'),
        from_path: z.string().optional().describe('Optional file path to disambiguate `from_name`.'),
        to_id: z.string().optional().describe('Optional destination symbol ID for shortest-path mode.'),
        to_name: z.string().optional().describe('Optional destination symbol name for shortest-path mode.'),
        to_path: z.string().optional().describe('Optional file path to disambiguate `to_name`.'),
        max_depth: z.number().int().min(1).max(10).optional().describe('Maximum call depth (default 5).'),
        max_nodes: z.number().int().min(1).max(200).optional().describe('Maximum nodes in call-tree mode (default 50).'),
        include_source: z.boolean().optional().describe('Include source snippets for each step (default false).'),
        max_source_lines: z.number().int().min(1).max(200).optional().describe('Max source lines per step when `include_source` is true (default 40).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => runTool(() => {
      const from = buildSymbolRef(args.from_id, args.from_name, args.from_path);
      if (!from) throw new SymbolNotFoundError('Provide `from_id` or `from_name` to lore_trace.');
      const to = buildSymbolRef(args.to_id, args.to_name, args.to_path);
      return lore.trace({
        from,
        to,
        maxDepth: args.max_depth,
        maxNodes: args.max_nodes,
        includeSource: args.include_source,
        maxSourceLines: args.max_source_lines,
      });
    }),
  );

  // 6. lore_source
  server.registerTool(
    'lore_source',
    {
      description: 'Read exact persisted source lines (1-based inclusive) for a symbol by `symbol_id` or `name` (with optional `path`/`kind` to disambiguate), or for a file by `path` and optional line range.',
      inputSchema: {
        symbol_id: z.string().optional().describe('Symbol ID whose definition body should be returned.'),
        name: z.string().optional().describe('Symbol name or qualified name (e.g. "AuthService.verify").'),
        path: z.string().optional().describe('Repo-relative (or absolute) file path (disambiguates `name`, or reads the file when neither `symbol_id` nor `name` is set).'),
        kind: z.string().optional().describe('Optional symbol kind to disambiguate `name`.'),
        start_line: z.number().int().min(1).optional().describe('1-based start line.'),
        end_line: z.number().int().min(1).optional().describe('1-based inclusive end line.'),
        context_lines: z.number().int().min(0).max(50).optional().describe('Extra lines of context above and below (default 0).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => runTool(() => {
      const symbol = buildSymbolRef(args.symbol_id, args.name, args.path, args.kind);
      return lore.source({
        symbol,
        path: symbol ? undefined : args.path,
        startLine: args.start_line,
        endLine: args.end_line,
        contextLines: args.context_lines,
      });
    }),
  );

  // 7. lore_communities
  server.registerTool(
    'lore_communities',
    {
      description: 'Inspect hierarchical symbol communities at the root level or drill into children of `parent_id`, including directed inter-community edges, hub symbols, and sample files. Drilling into a leaf community returns its resolved files, line ranges, and symbols.',
      inputSchema: {
        parent_id: z.string().optional().describe('Community ID to drill into (omit for root-level communities).'),
        max_nodes: z.number().int().min(1).max(200).optional().describe('Maximum community nodes to return (default 50).'),
        max_edges: z.number().int().min(0).max(1000).optional().describe('Maximum directed inter-community edges to return (default 200).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async (args) => runTool(() => {
      const graph = lore.communityGraph({
        parentId: args.parent_id,
        maxNodes: args.max_nodes,
        maxEdges: args.max_edges,
      });
      if (args.parent_id && graph.totals.nodes === 0) {
        return lore.resolveCommunity(args.parent_id);
      }
      return graph;
    }),
  );

  return server;
}
