/**
 * @module lore-server/tools/graph
 *
 * MCP tool: query the call graph and import graph.
 *
 * Both queries return adjacency lists so callers can build their own
 * traversals without additional round-trips.
 */

import type { Database } from '../../db/read-only.js';
import { getFileById } from '../../db/queries/files.js';
import { getSymbolsByName } from '../../db/queries/symbols.js';
import { semanticSearchSymbols } from '../../db/queries/semantic.js';
import type { EmbeddingProvider } from '../../embeddings/embedder.js';
import type { ResolutionMethod } from '../../resolution/resolution-method.js';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
} from '../../source-coordinates.js';
import { resolveIndexedFile } from '../path-resolution.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

export const toolDef = {
  name: 'lore_graph',
  description:
    'Query call, import, inheritance, or type dependency graph edges stored in the knowledge-base index. ' +
    'Set `kind` to "call", "import", "inheritance", or "type_dependency". ' +
    'Anchor by ID (`source_id`/`target_id`) OR directly by name/path (`source_name`/`target_name` with optional `source_path`/`target_path` for disambiguation). ' +
    'Use `depth` (1..5, default 5) to control transitive expansion — set depth=1 for direct edges only. Anchored edges include their 1-based `hop` distance. ' +
    'Each stored edge includes its resolution provenance when compact=false; use that method to assess confidence. ' +
    'Set compact=true to omit provenance fields (line numbers, resolution details) and reduce token count. ' +
    'Optionally set mode="semantic" with `query` (natural-language text) or `query_vector` to retrieve semantically related symbols alongside edges.',
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: ['call', 'import', 'inheritance', 'type_dependency'],
        description:
          '"call" returns symbol → callee edges; "import" returns file → imported-file edges; ' +
          '"inheritance" returns symbol → base-symbol edges; ' +
          '"type_dependency" returns symbol → referenced-type edges.',
      },
      source_id: {
        type: 'number',
        description:
          'Optional. If provided, only edges whose source matches this id are returned (outbound edges).',
      },
      source_name: {
        type: 'string',
        description:
          'Optional. Symbol name (or file path for kind="import") to anchor outbound traversal without needing a prior lookup for source_id.',
      },
      source_path: {
        type: 'string',
        description:
          'Optional file path (repo-relative or absolute) to disambiguate `source_name` for symbol graphs.',
      },
      target_id: {
        type: 'number',
        description:
          'Optional. If provided, only edges whose target matches this id are returned (inbound edges). ' +
          'For kind="call": find all callers of a symbol. For kind="import": find all importers of a file. ' +
          'For kind="inheritance": find all classes that extend/implement a base. ' +
          'For kind="type_dependency": find all symbols that reference a type.',
      },
      target_name: {
        type: 'string',
        description:
          'Optional. Symbol name (or file path for kind="import") to anchor inbound traversal without needing a prior lookup for target_id.',
      },
      target_path: {
        type: 'string',
        description:
          'Optional file path (repo-relative or absolute) to disambiguate `target_name` for symbol graphs.',
      },
      depth: {
        type: 'integer',
        minimum: 1,
        maximum: 5,
        description:
          'Maximum transitive hop depth when anchored (1 = direct edges only, default 5, max 5).',
      },
      compact: {
        type: 'boolean',
        description:
          'If true, omit provenance fields (line, character, resolution_method, definition_path/line/character) ' +
          'from edge records. IDs, names, hop, and call_kind/ref_kind are preserved. Default false.',
      },
      branch: {
        type: 'string',
        description: 'Optional branch name to filter edges by source branch.',
      },
      mode: {
        type: 'string',
        enum: ['structural', 'semantic'],
        description: 'Query mode. "structural" (default) returns edges only; "semantic" also returns related nodes.',
      },
      query: {
        type: 'string',
        description: 'Natural-language text query for semantic mode (embedded automatically when a query-time embedder is available).',
      },
      query_vector: {
        type: 'array',
        items: { type: 'number' },
        description: 'Precomputed embedding vector used by semantic mode to find related nodes.',
      },
      semantic_limit: {
        type: 'number',
        description: 'Maximum semantic related nodes to evaluate (default min(limit, 20)).',
      },
      semantic_max_distance: {
        type: 'number',
        description: 'Optional maximum embedding distance threshold for semantic matches.',
      },
    },
    required: ['kind'],
  },
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

type GraphKind = 'call' | 'import' | 'inheritance' | 'type_dependency';

export interface GraphArgs {
  kind: GraphKind;
  source_id?: number;
  source_name?: string;
  source_path?: string;
  target_id?: number;
  target_name?: string;
  target_path?: string;
  depth?: number;

  compact?: boolean;
  branch?: string;
  mode?: 'structural' | 'semantic';
  query?: string;
  query_vector?: number[];
  semantic_limit?: number;
  semantic_max_distance?: number;
}

export interface GraphEdge {
  source_id: number | null;
  source_name: string;
  source_parent_symbol_id?: number | null;
  source_parent_name?: string | null;
  source_file_path?: string | null;
  source_branch: string;
  target_id: number | null;
  target_name: string;
  target_file_path?: string | null;
  call_kind?: string;
  ref_kind?: string;
  hop?: number;
  line?: number | null;
  character?: number | null;
  resolution_method?: ResolutionMethod;
  definition_path?: string | null;
  definition_line?: number | null;
  definition_character?: number | null;
}

export interface CompactGraphEdge {
  source_id: number | null;
  source_name: string;
  source_parent_symbol_id?: number | null;
  source_parent_name?: string | null;
  source_file_path?: string | null;
  source_branch: string;
  target_id: number | null;
  target_name: string;
  target_file_path?: string | null;
  call_kind?: string;
  ref_kind?: string;
  hop?: number;
}

export interface GraphResult {
  edges: GraphEdge[] | CompactGraphEdge[];
  mode_used: string;
  depth_used?: number;
  truncated?: boolean;
  semantic_nodes?: GraphSemanticNode[];
}

export interface GraphSemanticNode {
  node_type: 'symbol';
  id: number;
  name: string;
  branch: string;
  score: number;
  kind: string;
  file_path?: string;
}

function hasVirtualTable(db: Database.Database, name: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = ? LIMIT 1",
    )
    .get(name) as { present: number } | undefined;
  return row?.present === 1;
}

function getStructuralEdges(
  db: Database.Database,
  args: GraphArgs,
  limit: number,
): GraphEdge[] {
  if (args.kind === 'call') {
    // Symbol-level: symbol_refs rows
    const conditions: string[] = ['(sr.callee_id IS NULL OR s_callee.id IS NOT NULL)'];
    const params: Array<string | number> = [];

    if (args.source_id !== undefined) {
      conditions.push('sr.caller_id = ?');
      params.push(args.source_id);
    }
    if (args.target_id !== undefined) {
      conditions.push('sr.callee_id = ?');
      params.push(args.target_id);
    }
    if (args.branch !== undefined) {
      conditions.push('f_caller.branch = ?');
      params.push(args.branch);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    const sql =
      `SELECT sr.caller_id  AS source_id,
              s_caller.name AS source_name,
              s_caller.parent_symbol_id AS source_parent_symbol_id,
              sp_caller.name AS source_parent_name,
              f_caller.path AS source_file_path,
              f_caller.branch AS source_branch,
              sr.callee_id  AS target_id,
              sr.callee_name AS target_name,
              COALESCE(f_callee.path, sr.definition_path) AS target_file_path,
              sr.call_kind  AS call_kind,
              sr.call_line AS line,
              sr.call_character AS character,
              sr.resolution_method AS resolution_method,
              sr.definition_path AS definition_path,
              sr.definition_line AS definition_line,
              sr.definition_character AS definition_character
         FROM effective_symbol_refs sr
         JOIN effective_symbols s_caller ON s_caller.id = sr.caller_id
         JOIN effective_files f_caller ON f_caller.id = s_caller.file_id
         LEFT JOIN effective_symbols sp_caller ON sp_caller.id = s_caller.parent_symbol_id
         LEFT JOIN effective_symbols s_callee ON s_callee.id = sr.callee_id
         LEFT JOIN effective_files f_callee ON f_callee.id = s_callee.file_id
        ${whereClause}
        LIMIT ?`;

    const edges = db.prepare(sql).all(...params) as GraphEdge[];
    return edges.map(presentGraphEdge);
  } else if (args.kind === 'import') {
    // File-level: file_imports rows
    const conditions: string[] = ['(fi.resolved_id IS NULL OR f_dst.id IS NOT NULL)'];
    const params: Array<string | number> = [];

    if (args.source_id !== undefined) {
      conditions.push('fi.file_id = ?');
      params.push(args.source_id);
    }
    if (args.target_id !== undefined) {
      conditions.push('fi.resolved_id = ?');
      params.push(args.target_id);
    }
    if (args.branch !== undefined) {
      conditions.push('f_src.branch = ?');
      params.push(args.branch);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    const sql =
      `SELECT fi.file_id   AS source_id,
              f_src.path   AS source_name,
              f_src.branch AS source_branch,
              fi.resolved_id AS target_id,
              COALESCE(f_dst.path, fi.raw_import) AS target_name
         FROM effective_file_imports fi
         JOIN effective_files f_src ON f_src.id = fi.file_id
         LEFT JOIN effective_files f_dst ON f_dst.id = fi.resolved_id
        ${whereClause}
        LIMIT ?`;

    const edges = db.prepare(sql).all(...params) as GraphEdge[];

    return edges;
  } else if (args.kind === 'inheritance') {
    // Symbol-level inheritance edges (e.g., class extends, implements)
    const conditions: string[] = [
      "rel.relationship_type IN ('extends', 'implements')",
      '(rel.target_symbol_id IS NULL OR s_dst.id IS NOT NULL)',
    ];
    const params: Array<string | number> = [];

    if (args.source_id !== undefined) {
      conditions.push('rel.source_symbol_id = ?');
      params.push(args.source_id);
    }
    if (args.target_id !== undefined) {
      conditions.push('rel.target_symbol_id = ?');
      params.push(args.target_id);
    }
    if (args.branch !== undefined) {
      conditions.push('f_src.branch = ?');
      params.push(args.branch);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;
    params.push(limit);

    const sql =
      `SELECT rel.source_symbol_id AS source_id,
              s_src.name AS source_name,
              f_src.path AS source_file_path,
              f_src.branch AS source_branch,
              rel.target_symbol_id AS target_id,
              COALESCE(s_dst.name, rel.target_symbol_name) AS target_name,
              COALESCE(f_dst.path, rel.definition_path) AS target_file_path,
              rel.relationship_type AS ref_kind,
              rel.line AS line,
              rel.character AS character,
              rel.resolution_method AS resolution_method,
              rel.definition_path AS definition_path,
              rel.definition_line AS definition_line,
              rel.definition_character AS definition_character
         FROM effective_symbol_relationships rel
         JOIN effective_symbols s_src ON s_src.id = rel.source_symbol_id
         JOIN effective_files f_src ON f_src.id = s_src.file_id
         LEFT JOIN effective_symbols s_dst ON s_dst.id = rel.target_symbol_id
         LEFT JOIN effective_files f_dst ON f_dst.id = s_dst.file_id
        ${whereClause}
        LIMIT ?`;

    const edges = db.prepare(sql).all(...params) as GraphEdge[];

    return edges.map(presentGraphEdge);
  } else {
    // type_dependency: symbol → referenced type edges
    const conditions: string[] = ['(tr.type_id IS NULL OR s_dst.id IS NOT NULL)'];
    const params: Array<string | number> = [];

    if (args.source_id !== undefined) {
      conditions.push('tr.symbol_id = ?');
      params.push(args.source_id);
    }
    if (args.target_id !== undefined) {
      conditions.push('tr.type_id = ?');
      params.push(args.target_id);
    }
    if (args.branch !== undefined) {
      conditions.push('f_src.branch = ?');
      params.push(args.branch);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(limit);

    const sql =
      `SELECT tr.symbol_id AS source_id,
              COALESCE(s_src.name, '') AS source_name,
              f_src.path AS source_file_path,
              f_src.branch AS source_branch,
              tr.type_id AS target_id,
              COALESCE(s_dst.name, tr.type_name) AS target_name,
              COALESCE(f_dst.path, tr.definition_path) AS target_file_path,
              tr.ref_kind AS ref_kind,
              tr.ref_line AS line,
              tr.ref_character AS character,
              tr.resolution_method AS resolution_method,
              tr.definition_path AS definition_path,
              tr.definition_line AS definition_line,
              tr.definition_character AS definition_character
         FROM effective_type_refs tr
         JOIN effective_files f_src ON f_src.id = tr.file_id
         LEFT JOIN effective_symbols s_src ON s_src.id = tr.symbol_id
         LEFT JOIN effective_symbols s_dst ON s_dst.id = tr.type_id
         LEFT JOIN effective_files f_dst ON f_dst.id = s_dst.file_id
        ${whereClause}
        LIMIT ?`;

    const edges = db.prepare(sql).all(...params) as GraphEdge[];

    return edges.map(presentGraphEdge);
  }
}

function presentGraphEdge(edge: GraphEdge): GraphEdge {
  const presented = { ...edge };
  if (edge.line !== undefined) {
    presented.line = nullableStorageLineToPresentation(edge.line);
  }
  if (edge.character !== undefined) {
    presented.character = nullableStorageCharacterToPresentation(edge.character);
  }
  if (edge.definition_line !== undefined) {
    presented.definition_line = nullableStorageLineToPresentation(edge.definition_line);
  }
  if (edge.definition_character !== undefined) {
    presented.definition_character = nullableStorageCharacterToPresentation(edge.definition_character);
  }
  return presented;
}

function compactEdge(edge: GraphEdge): CompactGraphEdge {
  const compact: CompactGraphEdge = {
    source_id: edge.source_id,
    source_name: edge.source_name,
    source_branch: edge.source_branch,
    target_id: edge.target_id,
    target_name: edge.target_name,
  };
  if (edge.source_parent_symbol_id != null) compact.source_parent_symbol_id = edge.source_parent_symbol_id;
  if (edge.source_parent_name != null) compact.source_parent_name = edge.source_parent_name;
  if (edge.source_file_path != null) compact.source_file_path = edge.source_file_path;
  if (edge.target_file_path != null) compact.target_file_path = edge.target_file_path;
  if (edge.call_kind !== undefined) compact.call_kind = edge.call_kind;
  if (edge.ref_kind !== undefined) compact.ref_kind = edge.ref_kind;
  if (edge.hop !== undefined) compact.hop = edge.hop;
  return compact;
}

function resolveAnchorId(
  db: Database.Database,
  kind: GraphKind,
  explicitId: number | undefined,
  anchorName: string | undefined,
  anchorPath: string | undefined,
  branch: string | undefined,
  role: 'source' | 'target',
): number | undefined {
  if (explicitId !== undefined) return explicitId;
  const trimmedName = anchorName?.trim();
  if (!trimmedName) return undefined;

  if (kind === 'import') {
    const file = resolveIndexedFile(db, trimmedName, branch);
    if (!file) {
      throw new Error(`No indexed file found matching ${role}_name "${trimmedName}"`);
    }
    return file.id;
  }

  let symbols = getSymbolsByName(db, trimmedName, { branch, matchMode: 'exact' });
  if (anchorPath?.trim()) {
    const file = resolveIndexedFile(db, anchorPath, branch);
    symbols = file ? symbols.filter((s) => s.file_id === file.id) : [];
  }
  if (symbols.length === 0) {
    const pathHint = anchorPath ? ` in "${anchorPath}"` : '';
    throw new Error(`No symbol found matching ${role}_name "${trimmedName}"${pathHint}`);
  }
  if (symbols.length > 1) {
    const candidates = symbols.slice(0, 10).map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      file: getFileById(db, s.file_id, branch)?.path ?? '',
    }));
    throw new Error(
      `Ambiguous ${role}_name "${trimmedName}" (${symbols.length} matches). Provide \`${role}_path\` or \`${role}_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
    );
  }
  return symbols[0]!.id;
}

const INTERNAL_LIMIT = 1000;

/** Return adjacency-list edges from the call graph or import graph. */
export async function handler(
  db: Database.Database,
  args: GraphArgs,
  embedder?: EmbeddingProvider,
): Promise<GraphResult> {
  let effectiveArgs = args;
  if (
    args.mode === 'semantic'
    && (!args.query_vector || args.query_vector.length === 0)
    && args.query?.trim()
    && embedder
  ) {
    try {
      const [queryVector] = await embedder.embed([args.query.trim()]);
      if (queryVector && queryVector.length > 0) {
        effectiveArgs = { ...args, query_vector: queryVector };
      }
    } catch {
      // Fall through to structural fallback in finishResult().
    }
  }

  const limit = INTERNAL_LIMIT;
  const depth = Math.max(1, Math.min(Math.floor(effectiveArgs.depth ?? 5), 5));
  const compact = effectiveArgs.compact ?? false;

  const resolvedSourceId = resolveAnchorId(
    db, effectiveArgs.kind, effectiveArgs.source_id, effectiveArgs.source_name, effectiveArgs.source_path, effectiveArgs.branch, 'source',
  );
  const resolvedTargetId = resolveAnchorId(
    db, effectiveArgs.kind, effectiveArgs.target_id, effectiveArgs.target_name, effectiveArgs.target_path, effectiveArgs.branch, 'target',
  );

  // Point-to-point: when both source and target are provided, query
  // direct edges between the two and return immediately (no multi-hop).
  if (resolvedSourceId !== undefined && resolvedTargetId !== undefined) {
    const edges = getStructuralEdges(
      db,
      { ...effectiveArgs, source_id: resolvedSourceId, target_id: resolvedTargetId },
      limit,
    ).map((edge) => ({ ...edge, hop: 1 }));
    return finishResult(db, effectiveArgs, edges, limit, compact, 1);
  }

  // Multi-hop transitive expansion
  const allEdges: GraphEdge[] = [];
  const seenEdgeKeys = new Set<string>();
  const visitedNodes = new Set<number>();
  // Track frontier IDs for outbound traversal (source_id → target expansion)
  // or inbound traversal (target_id → source expansion)
  const isOutbound = resolvedSourceId !== undefined;

  let frontier: number[];
  if (isOutbound) {
    frontier = [resolvedSourceId!];
    visitedNodes.add(resolvedSourceId!);
  } else if (resolvedTargetId !== undefined) {
    frontier = [resolvedTargetId];
    visitedNodes.add(resolvedTargetId);
  } else {
    // No anchor → just run one hop with the given limit
    const edges = getStructuralEdges(db, effectiveArgs, limit);
    return finishResult(db, effectiveArgs, edges, limit, compact, 1);
  }

  let hopsUsed = 0;
  for (let hop = 0; hop < depth && frontier.length > 0 && allEdges.length < limit; hop++) {
    const currentHop = hop + 1;
    const hopArgs: GraphArgs = {
      kind: effectiveArgs.kind,
      branch: effectiveArgs.branch,
    };
    // Query each frontier ID
    const hopEdges: GraphEdge[] = [];
    for (const id of frontier) {
      if (isOutbound) {
        hopArgs.source_id = id;
      } else {
        hopArgs.target_id = id;
      }
      const remaining = limit - allEdges.length - hopEdges.length;
      if (remaining <= 0) break;
      const edges = getStructuralEdges(db, hopArgs, remaining);
      hopEdges.push(...edges);
    }

    // Deduplicate edges and expand only unvisited frontier nodes
    const nextFrontier: number[] = [];
    let addedInHop = 0;
    for (const edge of hopEdges) {
      const key = `${edge.source_id}:${edge.target_id}:${edge.source_name}:${edge.target_name}`;
      if (seenEdgeKeys.has(key)) continue;
      seenEdgeKeys.add(key);
      allEdges.push({ ...edge, hop: currentHop });
      addedInHop++;
      // Expand in the traversal direction
      const nextId = isOutbound ? edge.target_id : edge.source_id;
      if (nextId !== null && !visitedNodes.has(nextId)) {
        visitedNodes.add(nextId);
        nextFrontier.push(nextId);
      }
    }
    if (addedInHop > 0) {
      hopsUsed++;
    }
    frontier = nextFrontier;
  }

  return finishResult(db, effectiveArgs, allEdges, limit, compact, hopsUsed);
}

function finishResult(
  db: Database.Database,
  args: GraphArgs,
  edges: GraphEdge[],
  limit: number,
  compact: boolean,
  depth: number,
): GraphResult {
  const mode = args.mode ?? 'structural';
  const finalEdges = compact ? edges.map(compactEdge) : edges;

  if (mode !== 'semantic') {
    return { edges: finalEdges, mode_used: 'structural', depth_used: depth, truncated: edges.length >= limit };
  }

  const queryVector = args.query_vector;
  if (!queryVector || queryVector.length === 0) {
    return {
      edges: finalEdges,
      semantic_nodes: [],
      mode_used: 'structural (fallback: missing query_vector)',
      depth_used: depth,
      truncated: edges.length >= limit,
    };
  }

  if (!hasVirtualTable(db, 'symbol_embeddings')) {
    return {
      edges: finalEdges,
      semantic_nodes: [],
      mode_used: 'structural (fallback: no embeddings)',
      depth_used: depth,
      truncated: edges.length >= limit,
    };
  }

  const semanticLimit = Math.max(1, Math.floor(args.semantic_limit ?? Math.min(limit, 20)));
  const maxDistance = args.semantic_max_distance;
  const symbolRows = semanticSearchSymbols(db, {
    queryVector,
    branch: args.branch,
    limit: semanticLimit,
  });
  const filteredSymbols = maxDistance === undefined
    ? symbolRows
    : symbolRows.filter((row) => row.score <= maxDistance);

  const symbolNodes: GraphSemanticNode[] = filteredSymbols.map((row) => ({
    node_type: 'symbol',
    id: row.id,
    name: row.name,
    branch: row.file_branch,
    score: row.score,
    kind: row.kind,
    file_path: row.file_path,
  }));

  return {
    edges: finalEdges,
    semantic_nodes: symbolNodes,
    mode_used: 'semantic',
    depth_used: depth,
    truncated: edges.length >= limit,
  };
}
