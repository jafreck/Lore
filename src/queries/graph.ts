/**
 * @module queries/graph
 *
 * Query operation: query the call graph and import graph.
 *
 * Both queries return adjacency lists so callers can build their own
 * traversals without additional round-trips.
 */

import type { Database } from '../db/read-only.js';
import type { GraphArgs } from './types.js';
import {
  clampInt,
  hasTable,
} from '../db/queries/helpers.js';
import { semanticSearchSymbols } from '../db/queries/semantic.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { ResolutionMethod } from '../resolution/resolution-method.js';
import { resolveIndexedFile, resolveSymbolAnchor } from '../paths.js';
import { GraphStore, type GraphEdge as StoredGraphEdge, type CompactGraphEdge as StoredCompactGraphEdge } from '../db/queries/graph.js';
import { walkFrontiers } from './graph-traversal.js';
import { embedQuery, type QueryEmbedding } from '../embeddings/query-cache.js';

// ─── Handler ──────────────────────────────────────────────────────────────────

type GraphKind = GraphArgs['kind'];

export type { GraphArgs } from './types.js';
export type GraphEdge = StoredGraphEdge<ResolutionMethod>;
export type CompactGraphEdge = StoredCompactGraphEdge<ResolutionMethod>;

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
  language: string | undefined,
  unit: string | undefined,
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
  const symbol = resolveSymbolAnchor(db, {
    name: trimmedName,
    path: anchorPath,
    branch,
    language,
    unit,
    notFoundMessage: `No symbol found matching ${role}_name "${trimmedName}"${pathHint}`,
    ambiguousMessage: (count, candidates) =>
      `Ambiguous ${role}_name "${trimmedName}" (${count} matches). Provide \`${role}_path\` or \`${role}_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
    ambiguousScopeMismatchMessage: (count, scopeDescription, candidates) =>
      `Ambiguous ${role}_name "${trimmedName}" (${count} matches, none in ${scopeDescription}). Provide \`${role}_path\` or \`${role}_id\` to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
  });
  return symbol?.id;
}

const INTERNAL_LIMIT = 1000;

/** Return adjacency-list edges from the call graph or import graph. */
export async function queryGraph(
  db: Database.Database,
  args: GraphArgs,
  embedder?: EmbeddingProvider,
): Promise<GraphResult> {
  return queryGraphWithEmbedding(db, args, embedder, embedQuery);
}

/** Internal service seam; free-function callers retain the shared default cache. */
export async function queryGraphWithEmbedding(
  db: Database.Database,
  args: GraphArgs,
  embedder: EmbeddingProvider | undefined,
  embed: QueryEmbedding,
): Promise<GraphResult> {
  let effectiveArgs = args;
  if (
    args.mode === 'semantic'
    && (!args.query_vector || args.query_vector.length === 0)
    && args.query?.trim()
    && embedder
  ) {
    try {
      const queryVector = await embed(embedder, args.query.trim());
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
    db, effectiveArgs.kind, effectiveArgs.source_id, effectiveArgs.source_name, effectiveArgs.source_path, effectiveArgs.branch, effectiveArgs.language, effectiveArgs.unit, 'source',
  );
  const resolvedTargetId = resolveAnchorId(
    db, effectiveArgs.kind, effectiveArgs.target_id, effectiveArgs.target_name, effectiveArgs.target_path, effectiveArgs.branch, effectiveArgs.language, effectiveArgs.unit, 'target',
  );

  // Point-to-point: when both source and target are provided, query
  // direct edges between the two and return immediately (no multi-hop).
  if (resolvedSourceId !== undefined && resolvedTargetId !== undefined) {
    const edges = new GraphStore<ResolutionMethod>(db).edges(
      { ...effectiveArgs, source_id: resolvedSourceId, target_id: resolvedTargetId },
      limit,
    ).map((edge) => ({ ...edge, hop: 1 }));
    return finishResult(db, effectiveArgs, edges, limit, compact, 1);
  }

  const isOutbound = resolvedSourceId !== undefined;
  const seed = resolvedSourceId ?? resolvedTargetId;
  if (seed === undefined) {
    // No anchor → just run one hop with the given limit
    const edges = new GraphStore<ResolutionMethod>(db).edges(effectiveArgs, limit);
    return finishResult(db, effectiveArgs, edges, limit, compact, 1);
  }
  const traversal = walkFrontiers(seed, depth, limit,
    (id, remaining) => new GraphStore<ResolutionMethod>(db).edges({
      kind: effectiveArgs.kind, branch: effectiveArgs.branch, language: effectiveArgs.language, unit: effectiveArgs.unit,
      ...(isOutbound ? { source_id: id } : { target_id: id }),
    }, remaining),
    (edge) => `${edge.source_id}:${edge.target_id}:${edge.source_name}:${edge.target_name}`,
    (edge) => isOutbound ? edge.target_id : edge.source_id);
  return finishResult(db, effectiveArgs, traversal.edges.map(({ edge, hop }) => ({ ...edge, hop })), limit, compact, traversal.hops);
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
  const symbolRows = semanticSearchSymbols(db, {
    queryVector,
    branch: args.branch,
    language: args.language,
    unit: args.unit,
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

  return { ...base, semantic_nodes: symbolNodes, mode_used: 'semantic' };
}
