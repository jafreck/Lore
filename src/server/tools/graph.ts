/**
 * @module lore-server/tools/graph
 *
 * MCP tool: query the call graph and import graph.
 *
 * Both queries return adjacency lists so callers can build their own
 * traversals without additional round-trips.
 */

import { z } from 'zod';
import type { Database } from '../../db/read-only.js';
import { clampInt, hasTable } from '../../db/queries/helpers.js';
import { semanticSearchSymbols } from '../../db/queries/semantic.js';
import type { EmbeddingProvider } from '../../embeddings/embedder.js';
import { normalizeUnitFilter, unitFileExistsClause } from '../../resolution/graph-analysis.js';
import type { ResolutionMethod } from '../../resolution/resolution-method.js';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
} from '../../source-coordinates.js';
import { resolveIndexedFile, resolveUniqueSymbol } from '../path-resolution.js';
import { embedQuery } from '../query-embedding-cache.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

const inputSchema = {
  kind: z
    .enum(['call', 'import', 'inheritance', 'type_dependency'])
    .describe(
      '"call" returns symbol → callee edges; "import" returns file → imported-file edges; ' +
        '"inheritance" returns symbol → base-symbol edges; ' +
        '"type_dependency" returns symbol → referenced-type edges.',
    ),
  source_id: z
    .number()
    .optional()
    .describe(
      'Optional. If provided, only edges whose source matches this id are returned (outbound edges).',
    ),
  source_name: z
    .string()
    .optional()
    .describe(
      'Optional. Symbol name (or file path for kind="import") to anchor outbound traversal without needing a prior lookup for source_id.',
    ),
  source_path: z
    .string()
    .optional()
    .describe(
      'Optional file path (repo-relative or absolute) to disambiguate `source_name` for symbol graphs.',
    ),
  target_id: z
    .number()
    .optional()
    .describe(
      'Optional. If provided, only edges whose target matches this id are returned (inbound edges). ' +
        'For kind="call": find all callers of a symbol. For kind="import": find all importers of a file. ' +
        'For kind="inheritance": find all classes that extend/implement a base. ' +
        'For kind="type_dependency": find all symbols that reference a type.',
    ),
  target_name: z
    .string()
    .optional()
    .describe(
      'Optional. Symbol name (or file path for kind="import") to anchor inbound traversal without needing a prior lookup for target_id.',
    ),
  target_path: z
    .string()
    .optional()
    .describe(
      'Optional file path (repo-relative or absolute) to disambiguate `target_name` for symbol graphs.',
    ),
  depth: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('Maximum transitive hop depth when anchored (1 = direct edges only, default 5, max 5).'),
  compact: z
    .boolean()
    .optional()
    .describe(
      'If true, omit provenance fields (line, character, resolution_method, definition_path/line/character) ' +
        'from edge records. IDs, names, hop, and call_kind/ref_kind are preserved. Default false.',
    ),
  branch: z.string().optional().describe('Optional branch name to filter edges by source branch.'),
  language: z
    .string()
    .optional()
    .describe('Optional source language filter (keeps edges touching files of this language).'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (matches unit_key or root_path; keeps edges touching files in this unit).'),
  cross_language_only: z
    .boolean()
    .optional()
    .describe(
      'If true, return only cross-language edges (different source and target languages, or idl_contract/ffi_binding resolution).',
    ),
  mode: z
    .enum(['structural', 'semantic'])
    .optional()
    .describe('Query mode. "structural" (default) returns edges only; "semantic" also returns related nodes.'),
  query: z
    .string()
    .optional()
    .describe(
      'Natural-language text query for semantic mode (embedded automatically when a query-time embedder is available).',
    ),
  query_vector: z
    .array(z.number())
    .optional()
    .describe('Precomputed embedding vector used by semantic mode to find related nodes.'),
  semantic_limit: z
    .number()
    .optional()
    .describe('Maximum semantic related nodes to evaluate (default min(limit, 20)).'),
  semantic_max_distance: z
    .number()
    .optional()
    .describe('Optional maximum embedding distance threshold for semantic matches.'),
};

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
  inputSchema,
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

type GraphKind = 'call' | 'import' | 'inheritance' | 'type_dependency';

export type GraphArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export interface GraphEdge {
  source_id: number | null;
  source_name: string;
  source_parent_symbol_id?: number | null;
  source_parent_name?: string | null;
  source_file_path?: string | null;
  source_language?: string;
  source_unit?: string | null;
  source_branch: string;
  target_id: number | null;
  target_name: string;
  target_file_path?: string | null;
  target_language?: string;
  target_unit?: string | null;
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

export type CompactGraphEdge = Omit<
  GraphEdge,
  | 'line'
  | 'character'
  | 'resolution_method'
  | 'definition_path'
  | 'definition_line'
  | 'definition_character'
  | 'source_language'
  | 'target_language'
  | 'source_unit'
  | 'target_unit'
>;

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

interface EdgeQuerySpec {
  selectFrom: string;
  sourceCol: string;
  targetCol: string;
  branchCol: string;
  sourceFileAlias: string;
  targetFileAlias: string;
  resolutionMethodCol: string;
  baseConditions: readonly string[];
  present: boolean;
}

const STRUCTURAL_EDGE_QUERIES: Record<GraphArgs['kind'], EdgeQuerySpec> = {
  call: {
    selectFrom: `SELECT sr.caller_id  AS source_id,
              s_caller.name AS source_name,
              s_caller.parent_symbol_id AS source_parent_symbol_id,
              sp_caller.name AS source_parent_name,
              f_caller.path AS source_file_path,
              f_caller.language AS source_language,
              u_src.unit_key AS source_unit,
              f_caller.branch AS source_branch,
              sr.callee_id  AS target_id,
              sr.callee_name AS target_name,
              COALESCE(f_callee.path, sr.definition_path) AS target_file_path,
              f_callee.language AS target_language,
              u_dst.unit_key AS target_unit,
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
         LEFT JOIN effective_project_units u_src ON u_src.id = f_caller.unit_id
         LEFT JOIN effective_symbols sp_caller ON sp_caller.id = s_caller.parent_symbol_id
         LEFT JOIN effective_symbols s_callee ON s_callee.id = sr.callee_id
         LEFT JOIN effective_files f_callee ON f_callee.id = s_callee.file_id
         LEFT JOIN effective_project_units u_dst ON u_dst.id = f_callee.unit_id`,
    sourceCol: 'sr.caller_id',
    targetCol: 'sr.callee_id',
    branchCol: 'f_caller.branch',
    sourceFileAlias: 'f_caller',
    targetFileAlias: 'f_callee',
    resolutionMethodCol: 'sr.resolution_method',
    baseConditions: ['(sr.callee_id IS NULL OR s_callee.id IS NOT NULL)'],
    present: true,
  },
  import: {
    selectFrom: `SELECT fi.file_id   AS source_id,
              f_src.path   AS source_name,
              f_src.language AS source_language,
              u_src.unit_key AS source_unit,
              f_src.branch AS source_branch,
              fi.resolved_id AS target_id,
              COALESCE(f_dst.path, fi.raw_import) AS target_name,
              f_dst.language AS target_language,
              u_dst.unit_key AS target_unit
         FROM effective_file_imports fi
         JOIN effective_files f_src ON f_src.id = fi.file_id
         LEFT JOIN effective_project_units u_src ON u_src.id = f_src.unit_id
         LEFT JOIN effective_files f_dst ON f_dst.id = fi.resolved_id
         LEFT JOIN effective_project_units u_dst ON u_dst.id = f_dst.unit_id`,
    sourceCol: 'fi.file_id',
    targetCol: 'fi.resolved_id',
    branchCol: 'f_src.branch',
    sourceFileAlias: 'f_src',
    targetFileAlias: 'f_dst',
    resolutionMethodCol: 'fi.resolution_method',
    baseConditions: ['(fi.resolved_id IS NULL OR f_dst.id IS NOT NULL)'],
    present: false,
  },
  inheritance: {
    selectFrom: `SELECT rel.source_symbol_id AS source_id,
              s_src.name AS source_name,
              f_src.path AS source_file_path,
              f_src.language AS source_language,
              u_src.unit_key AS source_unit,
              f_src.branch AS source_branch,
              rel.target_symbol_id AS target_id,
              COALESCE(s_dst.name, rel.target_symbol_name) AS target_name,
              COALESCE(f_dst.path, rel.definition_path) AS target_file_path,
              f_dst.language AS target_language,
              u_dst.unit_key AS target_unit,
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
         LEFT JOIN effective_project_units u_src ON u_src.id = f_src.unit_id
         LEFT JOIN effective_symbols s_dst ON s_dst.id = rel.target_symbol_id
         LEFT JOIN effective_files f_dst ON f_dst.id = s_dst.file_id
         LEFT JOIN effective_project_units u_dst ON u_dst.id = f_dst.unit_id`,
    sourceCol: 'rel.source_symbol_id',
    targetCol: 'rel.target_symbol_id',
    branchCol: 'f_src.branch',
    sourceFileAlias: 'f_src',
    targetFileAlias: 'f_dst',
    resolutionMethodCol: 'rel.resolution_method',
    baseConditions: [
      "rel.relationship_type IN ('extends', 'implements')",
      '(rel.target_symbol_id IS NULL OR s_dst.id IS NOT NULL)',
    ],
    present: true,
  },
  type_dependency: {
    selectFrom: `SELECT tr.symbol_id AS source_id,
              COALESCE(s_src.name, '') AS source_name,
              f_src.path AS source_file_path,
              f_src.language AS source_language,
              u_src.unit_key AS source_unit,
              f_src.branch AS source_branch,
              tr.type_id AS target_id,
              COALESCE(s_dst.name, tr.type_name) AS target_name,
              COALESCE(f_dst.path, tr.definition_path) AS target_file_path,
              f_dst.language AS target_language,
              u_dst.unit_key AS target_unit,
              tr.ref_kind AS ref_kind,
              tr.ref_line AS line,
              tr.ref_character AS character,
              tr.resolution_method AS resolution_method,
              tr.definition_path AS definition_path,
              tr.definition_line AS definition_line,
              tr.definition_character AS definition_character
         FROM effective_type_refs tr
         JOIN effective_files f_src ON f_src.id = tr.file_id
         LEFT JOIN effective_project_units u_src ON u_src.id = f_src.unit_id
         LEFT JOIN effective_symbols s_src ON s_src.id = tr.symbol_id
         LEFT JOIN effective_symbols s_dst ON s_dst.id = tr.type_id
         LEFT JOIN effective_files f_dst ON f_dst.id = s_dst.file_id
         LEFT JOIN effective_project_units u_dst ON u_dst.id = f_dst.unit_id`,
    sourceCol: 'tr.symbol_id',
    targetCol: 'tr.type_id',
    branchCol: 'f_src.branch',
    sourceFileAlias: 'f_src',
    targetFileAlias: 'f_dst',
    resolutionMethodCol: 'tr.resolution_method',
    baseConditions: ['(tr.type_id IS NULL OR s_dst.id IS NOT NULL)'],
    present: true,
  },
};

function isCrossLanguageEdge(edge: GraphEdge): boolean {
  if (edge.resolution_method === 'idl_contract' || edge.resolution_method === 'ffi_binding') {
    return true;
  }
  return (
    edge.source_language !== undefined
    && edge.target_language !== undefined
    && edge.source_language !== edge.target_language
  );
}

function getStructuralEdges(
  db: Database.Database,
  args: GraphArgs,
  limit: number,
): GraphEdge[] {
  const spec = STRUCTURAL_EDGE_QUERIES[args.kind] ?? STRUCTURAL_EDGE_QUERIES.type_dependency;
  const conditions = [...spec.baseConditions];
  const params: Array<string | number> = [];

  if (args.source_id !== undefined) {
    conditions.push(`${spec.sourceCol} = ?`);
    params.push(args.source_id);
  }
  if (args.target_id !== undefined) {
    conditions.push(`${spec.targetCol} = ?`);
    params.push(args.target_id);
  }
  if (args.branch !== undefined) {
    conditions.push(`${spec.branchCol} = ?`);
    params.push(args.branch);
  }
  if (args.language !== undefined) {
    conditions.push(`(${spec.sourceFileAlias}.language = ? OR ${spec.targetFileAlias}.language = ?)`);
    params.push(args.language, args.language);
  }
  if (args.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(args.unit);
    conditions.push(
      `(${unitFileExistsClause(spec.sourceFileAlias)} OR ${unitFileExistsClause(spec.targetFileAlias)})`,
    );
    params.push(normalizedUnit, normalizedUnit, normalizedUnit, normalizedUnit);
  }
  if (args.cross_language_only) {
    conditions.push(
      `((${spec.targetFileAlias}.language IS NOT NULL AND ${spec.sourceFileAlias}.language != ${spec.targetFileAlias}.language) OR ${spec.resolutionMethodCol} IN ('idl_contract', 'ffi_binding'))`,
    );
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const edges = db.prepare(`${spec.selectFrom}\n        ${whereClause}\n        LIMIT ?`).all(...params, limit) as GraphEdge[];
  return edges.map((edge) => normalizeGraphEdge(edge, spec.present));
}

function normalizeGraphEdge(edge: GraphEdge, presentCoords: boolean): GraphEdge {
  const presented: GraphEdge = { ...edge };
  if (presented.source_language == null) {
    delete presented.source_language;
  }
  if (presented.target_language == null) {
    delete presented.target_language;
  }
  if (presented.source_unit == null) {
    delete presented.source_unit;
  }
  if (presented.target_unit == null) {
    delete presented.target_unit;
  }
  if (presentCoords) {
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

  const pathHint = anchorPath ? ` in "${anchorPath}"` : '';
  const symbol = resolveUniqueSymbol(db, {
    name: trimmedName,
    path: anchorPath,
    branch,
    notFoundMessage: `No symbol found matching ${role}_name "${trimmedName}"${pathHint}`,
    ambiguousMessage: (count, candidates) =>
      `Ambiguous ${role}_name "${trimmedName}" (${count} matches). Provide \`${role}_path\` or \`${role}_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
  });
  return symbol.id;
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
      const queryVector = await embedQuery(embedder, args.query.trim());
      if (queryVector) {
        effectiveArgs = { ...args, query_vector: queryVector };
      }
    } catch {
      // Fall through to structural fallback in finishResult().
    }
  }

  const limit = INTERNAL_LIMIT;
  const depth = clampInt(effectiveArgs.depth, 5, 1, 5);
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
      language: effectiveArgs.language,
      unit: effectiveArgs.unit,
      cross_language_only: depth === 1 ? effectiveArgs.cross_language_only : undefined,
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

  const finalMatchedEdges = effectiveArgs.cross_language_only && depth > 1
    ? allEdges.filter(isCrossLanguageEdge)
    : allEdges;

  return finishResult(db, effectiveArgs, finalMatchedEdges, limit, compact, hopsUsed);
}

function finishResult(
  db: Database.Database,
  args: GraphArgs,
  edges: GraphEdge[],
  limit: number,
  compact: boolean,
  depth: number,
): GraphResult {
  const finalEdges = compact ? edges.map(compactEdge) : edges;
  const base = { edges: finalEdges, depth_used: depth, truncated: edges.length >= limit };

  if ((args.mode ?? 'structural') !== 'semantic') {
    return { ...base, mode_used: 'structural' };
  }

  const queryVector = args.query_vector;
  if (!queryVector || queryVector.length === 0) {
    return { ...base, semantic_nodes: [], mode_used: 'structural (fallback: missing query_vector)' };
  }
  if (!hasTable(db, 'symbol_embeddings')) {
    return { ...base, semantic_nodes: [], mode_used: 'structural (fallback: no embeddings)' };
  }

  const semanticLimit = Math.max(1, Math.floor(args.semantic_limit ?? Math.min(limit, 20)));
  const maxDistance = args.semantic_max_distance;
  let unitFileIds: Set<number> | undefined;
  let unitFilePaths: Set<string> | undefined;
  if (args.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(args.unit);
    const where = [unitFileExistsClause('f')];
    const params: Array<string | number> = [normalizedUnit, normalizedUnit];
    if (args.branch !== undefined) {
      where.push('f.branch = ?');
      params.push(args.branch);
    }
    const unitFiles = db
      .prepare(`SELECT f.id, f.path FROM effective_files f WHERE ${where.join(' AND ')}`)
      .all(...params) as Array<{ id: number; path: string }>;
    unitFileIds = new Set(unitFiles.map((f) => f.id));
    unitFilePaths = new Set(unitFiles.map((f) => f.path));
  }

  const symbolRows = semanticSearchSymbols(db, {
    queryVector,
    branch: args.branch,
    language: args.language,
    limit: unitFileIds ? Math.min(4096, Math.max(semanticLimit * 10, 200)) : semanticLimit,
  });
  const unitFiltered = unitFileIds
    ? symbolRows
        .filter((row) => (row.file_id !== undefined ? unitFileIds.has(row.file_id) : unitFilePaths!.has(row.file_path)))
        .slice(0, semanticLimit)
    : symbolRows;
  const filteredSymbols = maxDistance === undefined
    ? unitFiltered
    : unitFiltered.filter((row) => row.score <= maxDistance);

  const symbolNodes: GraphSemanticNode[] = filteredSymbols.map((row) => ({
    node_type: 'symbol',
    id: row.id,
    name: row.name,
    branch: row.file_branch,
    score: row.score,
    kind: row.kind,
    file_path: row.file_path,
  }));

  return { ...base, semantic_nodes: symbolNodes, mode_used: 'semantic' };
}
