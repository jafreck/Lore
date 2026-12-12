/**
 * @module indexer/graph-analysis
 *
 * Higher-level graph analysis primitives operating on the SQLite
 * knowledge-base:
 *
 *  - `detectSymbolCycles(db, opts)` — Tarjan's SCC on the symbol adjacency
 *    graph (call_refs, type_refs, or both).
 *  - `findConnectedComponents(db, opts)` — union-find connected components
 *    at file or symbol scope.
 *  - `clusterSymbols(db, opts)` — partitions the call graph into bounded-
 *    size coherent chunks via SCC contraction, same-file merge, greedy
 *    edge-weight consolidation, and affinity folding.
 *  - `buildCodebaseSummary(db, opts)` — condensed dependency summary with
 *    per-module files, symbol counts, line spans, and SCCs.
 */

import type { Database } from '../db/schema.js';
import { getLanguageEcosystem, type LanguageEcosystem } from '../languages/registry.js';
import type { ResolutionMethod } from './resolution-method.js';
import { RESOLVED_METHODS } from './resolution-method.js';
import { storageLineToPresentation } from '../source-coordinates.js';

// ─── Shared types ─────────────────────────────────────────────────────────────

export type EdgeKind = 'call' | 'type' | 'both';

export interface GraphAnalysisOptions {
  /** Which edge kinds to traverse. Default: 'both'. */
  edgeKinds?: EdgeKind;
  /** Resolution methods to include. Default: RESOLVED_METHODS. */
  methods?: ResolutionMethod[];
  /** Branch filter. */
  branch?: string;
  /** Optional source language filter. */
  language?: string;
  /** Optional project unit filter (matches unit_key or root_path). */
  unit?: string;
}

/**
 * Normalize a caller-supplied project unit filter so leading `./` and trailing
 * `/` are stripped while preserving root `'.'` intact.
 */
export function normalizeUnitFilter(unit: string): string {
  let normalized = unit.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./') && normalized.length > 2) {
    normalized = normalized.slice(2);
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized === './') {
    return '.';
  }
  return normalized;
}

/** SQL predicate matching `fileAlias.unit_id` against an effective project unit by `unit_key` or `root_path`. */
export function unitFileExistsClause(fileAlias: string): string {
  return `EXISTS (SELECT 1 FROM effective_project_units u WHERE u.id = ${fileAlias}.unit_id AND (u.unit_key = ? OR u.root_path = ?))`;
}

function appendFileScopeConditions(
  where: string[],
  params: Array<string | number>,
  fileAlias: string,
  options: Pick<GraphAnalysisOptions, 'branch' | 'language' | 'unit'>,
  includeBranch = true,
): void {
  if (includeBranch && options.branch !== undefined) {
    where.push(`${fileAlias}.branch = ?`);
    params.push(options.branch);
  }
  if (options.language !== undefined) {
    where.push(`${fileAlias}.language = ?`);
    params.push(options.language);
  }
  if (options.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(options.unit);
    where.push(unitFileExistsClause(fileAlias));
    params.push(normalizedUnit, normalizedUnit);
  }
}

export interface LineSpan {
  fileId: number;
  startLine: number;
  endLine: number;
}

// ─── Generic Graph Primitives ─────────────────────────────────────────────────

/**
 * Compute total non-overlapping line count across a set of symbol spans,
 * merging overlapping/nested ranges within the same file so nested symbols
 * (e.g. methods inside classes) are never double-counted.
 */
export function computeNonOverlappingLines(spans: Iterable<LineSpan>): number {
  const byFile = new Map<number, Array<{ start: number; end: number }>>();
  for (const s of spans) {
    let list = byFile.get(s.fileId);
    if (!list) {
      list = [];
      byFile.set(s.fileId, list);
    }
    list.push({ start: s.startLine, end: s.endLine });
  }

  let total = 0;
  for (const ranges of byFile.values()) {
    if (ranges.length === 0) continue;
    ranges.sort((a, b) => a.start - b.start || a.end - b.end);
    let mergedStart = ranges[0]!.start;
    let mergedEnd = ranges[0]!.end;
    for (let i = 1; i < ranges.length; i++) {
      const r = ranges[i]!;
      if (r.start <= mergedEnd + 1) {
        mergedEnd = Math.max(mergedEnd, r.end);
      } else {
        total += mergedEnd - mergedStart + 1;
        mergedStart = r.start;
        mergedEnd = r.end;
      }
    }
    total += mergedEnd - mergedStart + 1;
  }

  return total;
}

/**
 * Generic Tarjan's strongly connected components algorithm over arbitrary node
 * keys. Returns SCCs with 2+ members (plus 1-member self-loops when
 * `includeSelfLoops` is true).
 */
export function findStronglyConnectedComponents<T>(
  nodes: Iterable<T>,
  adjacency: Map<T, Iterable<T>>,
  options: { includeSelfLoops?: boolean } = {},
): T[][] {
  const includeSelfLoops = options.includeSelfLoops ?? false;
  let index = 0;
  const indices = new Map<T, number>();
  const lowlink = new Map<T, number>();
  const onStack = new Set<T>();
  const stack: T[] = [];
  const sccs: T[][] = [];

  function strongConnect(v: T): void {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    let hasSelfLoop = false;
    const neighbors = adjacency.get(v);
    if (neighbors) {
      for (const w of neighbors) {
        if (w === v) hasSelfLoop = true;
        if (!indices.has(w)) {
          strongConnect(w);
          lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
        }
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: T[] = [];
      let w: T;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);

      if (scc.length > 1 || (includeSelfLoops && hasSelfLoop)) {
        sccs.push(scc);
      }
    }
  }

  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return sccs;
}

/**
 * Generic Union-Find undirected connected components over arbitrary node keys.
 * Returns components with at least `minSize` members (default: 1).
 */
export function findUndirectedConnectedComponents<T>(
  nodes: Iterable<T>,
  adjacency: Map<T, Iterable<T>>,
  options: { minSize?: number } = {},
): T[][] {
  const minSize = options.minSize ?? 1;
  const uf = new UnionFind<T>();
  for (const node of nodes) uf.makeSet(node);
  for (const [node, neighbors] of adjacency) {
    uf.makeSet(node);
    for (const neighbor of neighbors) {
      uf.union(node, neighbor);
    }
  }
  return uf.components().filter(c => c.length >= minSize);
}

// ─── Edge loading (shared) ────────────────────────────────────────────────────

interface SymbolEdge {
  source: number;
  target: number;
}

/**
 * Loads resolved symbol-level edges from the database.
 * Returns only edges where both source and target are non-NULL and the
 * resolution_method passes the configured filter.
 */
function loadSymbolEdges(
  db: Database.Database,
  options: GraphAnalysisOptions = {},
): SymbolEdge[] {
  const edgeKinds = options.edgeKinds ?? 'both';
  const methods = options.methods ?? [...RESOLVED_METHODS];

  if (methods.length === 0) return [];

  const placeholders = methods.map(() => '?').join(', ');
  const edges: SymbolEdge[] = [];

  if (edgeKinds === 'call' || edgeKinds === 'both') {
    const where = [`sr.callee_id IS NOT NULL`, `sr.resolution_method IN (${placeholders})`];
    const params: Array<string | number> = [...methods];

    appendFileScopeConditions(where, params, 'f', options, true);
    appendFileScopeConditions(where, params, 'tf', options, false);

    const rows = db.prepare(
      `SELECT sr.caller_id AS source, sr.callee_id AS target
         FROM effective_symbol_refs sr
         JOIN effective_symbols s ON s.id = sr.caller_id
         JOIN effective_symbols target ON target.id = sr.callee_id
         JOIN effective_files f ON f.id = s.file_id
         JOIN effective_files tf ON tf.id = target.file_id
        WHERE ${where.join(' AND ')}`,
    ).all(...params) as SymbolEdge[];
    edges.push(...rows);
  }

  if (edgeKinds === 'type' || edgeKinds === 'both') {
    const where = [`tr.type_id IS NOT NULL`, `tr.resolution_method IN (${placeholders})`];
    const params: Array<string | number> = [...methods];

    appendFileScopeConditions(where, params, 'f', options, true);
    appendFileScopeConditions(where, params, 'tf', options, false);

    const rows = db.prepare(
      `SELECT tr.symbol_id AS source, tr.type_id AS target
         FROM effective_type_refs tr
         JOIN effective_symbols source ON source.id = tr.symbol_id
         JOIN effective_symbols target ON target.id = tr.type_id
         JOIN effective_files f ON f.id = tr.file_id
         JOIN effective_files tf ON tf.id = target.file_id
        WHERE tr.symbol_id IS NOT NULL AND ${where.join(' AND ')}`,
    ).all(...params) as SymbolEdge[];
    edges.push(...rows);
  }

  return edges;
}

// ─── detectSymbolCycles ───────────────────────────────────────────────────────

/**
 * Detects strongly connected components (mutual recursion, circular type
 * dependencies) in the **symbol** adjacency graph using Tarjan's algorithm.
 *
 * Returns arrays of symbol IDs where each SCC has 2+ members (or a single
 * member with a self-edge).
 */
export function detectSymbolCycles(
  db: Database.Database,
  options: GraphAnalysisOptions = {},
): number[][] {
  const edges = loadSymbolEdges(db, options);

  // Build directed adjacency list
  const adjacency = new Map<number, number[]>();
  const allNodes = new Set<number>();

  for (const { source, target } of edges) {
    allNodes.add(source);
    allNodes.add(target);
    let list = adjacency.get(source);
    if (!list) {
      list = [];
      adjacency.set(source, list);
    }
    list.push(target);
  }

  return findStronglyConnectedComponents(allNodes, adjacency, { includeSelfLoops: true });
}

// ─── findConnectedComponents ──────────────────────────────────────────────────

export interface ConnectedComponentsOptions extends GraphAnalysisOptions {
  /** Scope of the analysis. Default: 'symbol'. */
  scope?: 'file' | 'symbol';
}

/**
 * Finds connected components in the **undirected** graph of files or symbols
 * using a union-find (disjoint set) data structure.
 *
 * Returns arrays of IDs where each component has 2+ members.
 */
export function findConnectedComponents(
  db: Database.Database,
  options: ConnectedComponentsOptions = {},
): number[][] {
  const scope = options.scope ?? 'symbol';

  if (scope === 'file') {
    return findFileComponents(db, options);
  }
  return findSymbolComponents(db, options);
}

function findFileComponents(
  db: Database.Database,
  options: GraphAnalysisOptions,
): number[][] {
  const fileWhere: string[] = [];
  const fileParams: Array<string | number> = [];
  appendFileScopeConditions(fileWhere, fileParams, 'f', options, true);
  const fileWhereSql = fileWhere.length > 0 ? `WHERE ${fileWhere.join(' AND ')}` : '';

  const allFiles = db
    .prepare(`SELECT f.id FROM effective_files f ${fileWhereSql}`)
    .all(...fileParams) as Array<{ id: number }>;

  const edgeWhere: string[] = ['fi.resolved_id IS NOT NULL'];
  const edgeParams: Array<string | number> = [];
  appendFileScopeConditions(edgeWhere, edgeParams, 'f', options, true);
  appendFileScopeConditions(edgeWhere, edgeParams, 'target', options, false);

  const edges = db
    .prepare(
      `SELECT fi.file_id AS source, fi.resolved_id AS target
         FROM effective_file_imports fi
         JOIN effective_files f ON f.id = fi.file_id
         JOIN effective_files target ON target.id = fi.resolved_id
        WHERE ${edgeWhere.join(' AND ')}`,
    )
    .all(...edgeParams) as SymbolEdge[];

  const uf = new UnionFind<number>();
  for (const f of allFiles) uf.makeSet(f.id);
  for (const { source, target } of edges) uf.union(source, target);

  return uf.components().filter(c => c.length > 1);
}

function findSymbolComponents(
  db: Database.Database,
  options: GraphAnalysisOptions,
): number[][] {
  const edges = loadSymbolEdges(db, options);

  const uf = new UnionFind<number>();
  for (const { source, target } of edges) {
    uf.makeSet(source);
    uf.makeSet(target);
    uf.union(source, target);
  }

  return uf.components().filter(c => c.length > 1);
}

/** Simple union-find with path compression and union by rank. */
class UnionFind<T> {
  private parent = new Map<T, T>();
  private rank = new Map<T, number>();

  makeSet(x: T): void {
    if (!this.parent.has(x)) {
      this.parent.set(x, x);
      this.rank.set(x, 0);
    }
  }

  find(x: T): T {
    let root = x;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root)!;
    }
    // Path compression
    let curr = x;
    while (curr !== root) {
      const next = this.parent.get(curr)!;
      this.parent.set(curr, root);
      curr = next;
    }
    return root;
  }

  union(a: T, b: T): void {
    this.makeSet(a);
    this.makeSet(b);
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    const rankA = this.rank.get(ra)!;
    const rankB = this.rank.get(rb)!;
    if (rankA < rankB) {
      this.parent.set(ra, rb);
    } else if (rankA > rankB) {
      this.parent.set(rb, ra);
    } else {
      this.parent.set(rb, ra);
      this.rank.set(ra, rankA + 1);
    }
  }

  components(): T[][] {
    const groups = new Map<T, T[]>();
    for (const x of this.parent.keys()) {
      const root = this.find(x);
      let list = groups.get(root);
      if (!list) {
        list = [];
        groups.set(root, list);
      }
      list.push(x);
    }
    return [...groups.values()];
  }
}

// ─── clusterSymbols ───────────────────────────────────────────────────────────

export interface ClusterOptions extends GraphAnalysisOptions {
  /** Maximum non-overlapping line count per cluster. Default: 500. */
  maxLinesPerCluster?: number;
  /** Minimum line count below which undersized clusters fold into neighbors. Default: 30. */
  minClusterLines?: number;
  /** Prevent merges that would introduce cycles in the condensed cluster DAG. Default: true. */
  preserveAcyclicity?: boolean;
}

export interface SymbolCluster {
  /** Cluster index (0-based, ordered deterministically by size descending). */
  id: number;
  /** Symbol IDs belonging to this cluster. */
  symbolIds: number[];
  /** Total non-overlapping line count across all symbols in the cluster. */
  totalLines: number;
  /** File IDs that have at least one symbol in this cluster. */
  fileIds: number[];
  /** Cluster IDs this cluster depends on (outbound edges). */
  dependsOn: number[];
  /** Number of internal edges (edges within the cluster). */
  internalEdges: number;
  /** Number of external edges (edges crossing cluster boundaries). */
  externalEdges: number;
  /** Dominant language ecosystem of the symbols in this cluster. */
  ecosystem?: LanguageEcosystem;
}

interface SymbolRowInfo extends LineSpan {
  id: number;
  name: string;
  language: string;
  filePath: string;
  ecosystem: LanguageEcosystem;
}

function dominantEcosystem(members: readonly SymbolRowInfo[]): LanguageEcosystem {
  const counts = new Map<LanguageEcosystem, number>();
  for (const member of members) {
    counts.set(member.ecosystem, (counts.get(member.ecosystem) ?? 0) + 1);
  }
  let best: LanguageEcosystem = members[0]?.ecosystem ?? 'unknown';
  let bestCount = -1;
  for (const [ecosystem, count] of counts) {
    if (count > bestCount || (count === bestCount && ecosystem.localeCompare(best) < 0)) {
      best = ecosystem;
      bestCount = count;
    }
  }
  return best;
}

function sharedDirPrefixDepth(membersA: readonly SymbolRowInfo[], membersB: readonly SymbolRowInfo[]): number {
  let maxDepth = 0;
  for (const a of membersA) {
    const partsA = a.filePath.replace(/\\/g, '/').split('/').slice(0, -1);
    for (const b of membersB) {
      const partsB = b.filePath.replace(/\\/g, '/').split('/').slice(0, -1);
      let depth = 0;
      const len = Math.min(partsA.length, partsB.length);
      while (depth < len && partsA[depth] === partsB[depth]) {
        depth++;
      }
      if (depth > maxDepth) maxDepth = depth;
    }
  }
  return maxDepth;
}

/**
 * Returns true if contracting nodes `rootA` and `rootB` in `adj` would
 * introduce a directed cycle (i.e. `rootA` can reach `rootB` via another
 * node, or `rootB` can reach `rootA` via another node).
 */
function wouldMergeCreateCycle(
  rootA: number,
  rootB: number,
  adj: Map<number, Set<number>>,
): boolean {
  const canReachIndirectly = (start: number, target: number): boolean => {
    const startNeighbors = adj.get(start);
    if (!startNeighbors || startNeighbors.size === 0) return false;
    const visited = new Set<number>([start]);
    const queue: number[] = [];
    for (const next of startNeighbors) {
      if (next === target) continue; // direct edge is absorbed by merge
      visited.add(next);
      queue.push(next);
    }
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      const neighbors = adj.get(curr);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (next === target) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  };

  return canReachIndirectly(rootA, rootB) || canReachIndirectly(rootB, rootA);
}

/**
 * Partition the symbol call graph into bounded-size coherent clusters.
 *
 * Algorithm:
 * 1. Contract SCCs (mutually dependent symbols → same cluster)
 * 2. Merge same-file symbols into one cluster per file (respecting maxLines & acyclicity)
 * 3. Greedy merge by edge weight (respecting maxLines & acyclicity)
 * 4. Fold undersized clusters into their heaviest-edge neighbor
 */
export function clusterSymbols(
  db: Database.Database,
  options: ClusterOptions = {},
): SymbolCluster[] {
  const maxLines = options.maxLinesPerCluster ?? 500;
  const minClusterLines = options.minClusterLines ?? 30;
  const preserveAcyclicity = options.preserveAcyclicity ?? true;

  // Load all symbols with exact line spans and language metadata
  const symWhere: string[] = [];
  const symParams: Array<string | number> = [];
  appendFileScopeConditions(symWhere, symParams, 'f', options, true);
  const symWhereSql = symWhere.length > 0 ? `WHERE ${symWhere.join(' AND ')}` : '';

  const rawSymbolRows = db
    .prepare(
      `SELECT s.id, s.file_id AS fileId, s.name, s.start_line AS startLine, s.end_line AS endLine,
              f.language AS language, f.path AS filePath
         FROM effective_symbols s
         JOIN effective_files f ON f.id = s.file_id
        ${symWhereSql}`,
    )
    .all(...symParams) as Array<Omit<SymbolRowInfo, 'ecosystem'>>;

  if (rawSymbolRows.length === 0) return [];

  const symbolRows: SymbolRowInfo[] = rawSymbolRows.map((row) => ({
    ...row,
    ecosystem: getLanguageEcosystem(row.language),
  }));

  const symbolById = new Map<number, SymbolRowInfo>();
  for (const s of symbolRows) symbolById.set(s.id, s);

  const edges = loadSymbolEdges(db, options);
  const validEdges = edges.filter(e => symbolById.has(e.source) && symbolById.has(e.target));

  // Step 1: SCC contraction — compute SCCs from already-loaded validEdges
  const edgeAdj = new Map<number, number[]>();
  const edgeNodes = new Set<number>();
  for (const { source, target } of validEdges) {
    edgeNodes.add(source);
    edgeNodes.add(target);
    let list = edgeAdj.get(source);
    if (!list) {
      list = [];
      edgeAdj.set(source, list);
    }
    list.push(target);
  }
  const sccs = findStronglyConnectedComponents(edgeNodes, edgeAdj, { includeSelfLoops: true });
  const clusterOf = new Map<number, number>(); // symbol → initial cluster id
  let nextCluster = 0;

  for (const scc of sccs) {
    const cid = nextCluster++;
    for (const sid of scc) {
      if (symbolById.has(sid)) clusterOf.set(sid, cid);
    }
  }
  for (const s of symbolRows) {
    if (!clusterOf.has(s.id)) {
      clusterOf.set(s.id, nextCluster++);
    }
  }

  // Track live cluster members and live directed adjacency across merges
  const clusterMembers = new Map<number, SymbolRowInfo[]>();
  const clusterAdj = new Map<number, Set<number>>();
  const clusterRevAdj = new Map<number, Set<number>>();
  const clusterUf = new UnionFind<number>();

  for (const s of symbolRows) {
    const cid = clusterOf.get(s.id)!;
    clusterUf.makeSet(cid);
    let members = clusterMembers.get(cid);
    if (!members) {
      members = [];
      clusterMembers.set(cid, members);
      clusterAdj.set(cid, new Set());
      clusterRevAdj.set(cid, new Set());
    }
    members.push(s);
  }

  for (const { source, target } of validEdges) {
    const ca = clusterUf.find(clusterOf.get(source)!);
    const cb = clusterUf.find(clusterOf.get(target)!);
    if (ca === cb) continue;
    clusterAdj.get(ca)!.add(cb);
    clusterRevAdj.get(cb)!.add(ca);
  }

  const canMerge = (a: number, b: number): boolean => {
    const rootA = clusterUf.find(a);
    const rootB = clusterUf.find(b);
    if (rootA === rootB) return false;
    const membersA = clusterMembers.get(rootA)!;
    const membersB = clusterMembers.get(rootB)!;
    if (computeNonOverlappingLines([...membersA, ...membersB]) > maxLines) {
      return false;
    }
    if (preserveAcyclicity && wouldMergeCreateCycle(rootA, rootB, clusterAdj)) {
      return false;
    }
    return true;
  };

  const mergeRoots = (a: number, b: number): number => {
    const rootA = clusterUf.find(a);
    const rootB = clusterUf.find(b);
    if (rootA === rootB) return rootA;

    clusterUf.union(rootA, rootB);
    const newRoot = clusterUf.find(rootA);
    const absorbed = newRoot === rootA ? rootB : rootA;

    // Merge member lists
    const keptMembers = clusterMembers.get(newRoot)!;
    const absorbedMembers = clusterMembers.get(absorbed)!;
    keptMembers.push(...absorbedMembers);
    clusterMembers.delete(absorbed);

    // Rewire outbound edges: absorbed → t becomes newRoot → t
    const absorbedOut = clusterAdj.get(absorbed)!;
    const newOut = clusterAdj.get(newRoot)!;
    for (const t of absorbedOut) {
      clusterRevAdj.get(t)?.delete(absorbed);
      if (t !== newRoot) {
        newOut.add(t);
        clusterRevAdj.get(t)?.add(newRoot);
      }
    }
    newOut.delete(absorbed);
    newOut.delete(newRoot);
    clusterAdj.delete(absorbed);

    // Rewire inbound edges: f → absorbed becomes f → newRoot
    const absorbedIn = clusterRevAdj.get(absorbed)!;
    const newIn = clusterRevAdj.get(newRoot)!;
    for (const f of absorbedIn) {
      clusterAdj.get(f)?.delete(absorbed);
      if (f !== newRoot) {
        clusterAdj.get(f)?.add(newRoot);
        newIn.add(f);
      }
    }
    newIn.delete(absorbed);
    newIn.delete(newRoot);
    clusterRevAdj.delete(absorbed);

    return newRoot;
  };

  // Step 2: Same-file merge — merge clusters whose symbols share a file
  const fileToClusterIds = new Map<number, Set<number>>();
  for (const s of symbolRows) {
    const cid = clusterOf.get(s.id)!;
    let set = fileToClusterIds.get(s.fileId);
    if (!set) {
      set = new Set();
      fileToClusterIds.set(s.fileId, set);
    }
    set.add(cid);
  }

  for (const clusterIds of fileToClusterIds.values()) {
    const ids = [...clusterIds];
    for (let i = 1; i < ids.length; i++) {
      if (canMerge(ids[0]!, ids[i]!)) {
        mergeRoots(ids[0]!, ids[i]!);
      }
    }
  }

  // Step 3: Greedy merge by inter-cluster edge weight
  const crossEdgeWeights = new Map<string, number>();
  for (const { source, target } of validEdges) {
    const ca = clusterUf.find(clusterOf.get(source)!);
    const cb = clusterUf.find(clusterOf.get(target)!);
    if (ca === cb) continue;
    const key = ca < cb ? `${ca}:${cb}` : `${cb}:${ca}`;
    crossEdgeWeights.set(key, (crossEdgeWeights.get(key) ?? 0) + 1);
  }

  const sortedPairs = [...crossEdgeWeights.entries()].sort((a, b) => b[1] - a[1]);
  for (const [key] of sortedPairs) {
    const [aStr, bStr] = key.split(':');
    const ca = Number(aStr);
    const cb = Number(bStr);
    if (canMerge(ca, cb)) {
      mergeRoots(ca, cb);
    }
  }

  // Step 4: Fold undersized clusters (< minClusterLines) into heaviest direct
  // neighbor, or fall back to same-ecosystem affinity folding (never folding
  // across different ecosystems without an explicit edge).
  const clusterEcosystem = new Map<number, LanguageEcosystem>();
  for (const [root, members] of clusterMembers) {
    clusterEcosystem.set(root, dominantEcosystem(members));
  }

  for (const root of [...clusterMembers.keys()]) {
    const currentRoot = clusterUf.find(root);
    const members = clusterMembers.get(currentRoot);
    if (!members) continue;
    const totalLines = computeNonOverlappingLines(members);
    if (totalLines >= minClusterLines) continue;

    // Count undirected edge weight to each live neighbor
    const neighborWeights = new Map<number, number>();
    for (const { source, target } of validEdges) {
      const cs = clusterUf.find(clusterOf.get(source)!);
      const ct = clusterUf.find(clusterOf.get(target)!);
      if (cs === currentRoot && ct !== currentRoot) {
        neighborWeights.set(ct, (neighborWeights.get(ct) ?? 0) + 1);
      } else if (ct === currentRoot && cs !== currentRoot) {
        neighborWeights.set(cs, (neighborWeights.get(cs) ?? 0) + 1);
      }
    }

    let bestNeighbor: number | undefined;
    let bestWeight = 0;
    for (const [neighbor, weight] of neighborWeights) {
      if (weight > bestWeight && canMerge(currentRoot, neighbor)) {
        bestWeight = weight;
        bestNeighbor = neighbor;
      }
    }

    // No explicit edge connects this undersized cluster to a mergeable neighbor:
    // consider affinity folding only into clusters of the same language ecosystem.
    if (bestNeighbor === undefined) {
      const currentEco = clusterEcosystem.get(currentRoot) ?? dominantEcosystem(members);
      let bestSharedDepth = -1;
      let bestLines = Number.POSITIVE_INFINITY;
      for (const [candidateRoot, candidateMembers] of clusterMembers) {
        if (candidateRoot === currentRoot) continue;
        const candidateEco = clusterEcosystem.get(candidateRoot) ?? dominantEcosystem(candidateMembers);
        if (candidateEco !== currentEco) continue;
        if (!canMerge(currentRoot, candidateRoot)) continue;

        const sharedDepth = sharedDirPrefixDepth(members, candidateMembers);
        const candidateLines = computeNonOverlappingLines(candidateMembers);
        if (
          sharedDepth > bestSharedDepth
          || (sharedDepth === bestSharedDepth && candidateLines < bestLines)
          || (sharedDepth === bestSharedDepth && candidateLines === bestLines && (bestNeighbor === undefined || candidateRoot < bestNeighbor))
        ) {
          bestSharedDepth = sharedDepth;
          bestLines = candidateLines;
          bestNeighbor = candidateRoot;
        }
      }
    }

    if (bestNeighbor !== undefined) {
      const mergedRoot = mergeRoots(currentRoot, bestNeighbor);
      const mergedMembers = clusterMembers.get(mergedRoot);
      if (mergedMembers) {
        clusterEcosystem.set(mergedRoot, dominantEcosystem(mergedMembers));
      }
    }
  }

  // Build sorted final entries and assign deterministic sequential IDs 0..N-1
  const entries = [...clusterMembers.entries()].map(([root, members]) => {
    const symbolIds = members.map(m => m.id).sort((a, b) => a - b);
    const fileIds = [...new Set(members.map(m => m.fileId))].sort((a, b) => a - b);
    const totalLines = computeNonOverlappingLines(members);
    const ecosystem = dominantEcosystem(members);
    return { root, symbolIds, fileIds, totalLines, ecosystem };
  });

  entries.sort((a, b) =>
    b.totalLines - a.totalLines || (a.symbolIds[0] ?? 0) - (b.symbolIds[0] ?? 0),
  );

  const rootToFinalId = new Map<number, number>();
  for (let i = 0; i < entries.length; i++) {
    rootToFinalId.set(entries[i]!.root, i);
  }

  const results: SymbolCluster[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const memberSet = new Set(entry.symbolIds);
    let internalEdges = 0;
    let externalEdges = 0;
    const dependsOnSet = new Set<number>();

    for (const { source, target } of validEdges) {
      const sIn = memberSet.has(source);
      const tIn = memberSet.has(target);
      if (sIn && tIn) {
        internalEdges++;
      } else if (sIn) {
        externalEdges++;
        const targetFinalId = rootToFinalId.get(clusterUf.find(clusterOf.get(target)!));
        if (targetFinalId !== undefined && targetFinalId !== i) {
          dependsOnSet.add(targetFinalId);
        }
      } else if (tIn) {
        externalEdges++;
      }
    }

    results.push({
      id: i,
      symbolIds: entry.symbolIds,
      totalLines: entry.totalLines,
      fileIds: entry.fileIds,
      dependsOn: [...dependsOnSet].sort((a, b) => a - b),
      internalEdges,
      externalEdges,
      ecosystem: entry.ecosystem,
    });
  }

  return results;
}

// ─── buildCodebaseSummary ─────────────────────────────────────────────────────

export interface CodebaseSummaryOptions extends GraphAnalysisOptions {
  /** Maximum non-overlapping lines per module for clustering. Default: 500. */
  maxLinesPerModule?: number;
  /** Prevent merges that would introduce module-level cycles. Default: true. */
  preserveAcyclicity?: boolean;
}

export interface ModuleSummary {
  /** Module index (matches SymbolCluster.id). */
  id: number;
  /** File paths in this module. */
  files: string[];
  /** Total symbol count. */
  symbolCount: number;
  /** Representative symbol names (up to 20). */
  symbols: string[];
  /** Total non-overlapping line span. */
  totalLines: number;
  /** IDs of modules this module depends on. */
  dependsOn: number[];
  /** IDs of modules that depend on this module. */
  dependedOnBy: number[];
}

export interface FileMetrics {
  /** 1-based presentation max line covered by symbols in this file (0 if none). */
  lines: number;
  /** Number of effective symbols in this file. */
  symbolCount: number;
}

export interface CodebaseSummary {
  /** Total indexed files. */
  totalFiles: number;
  /** Total indexed symbols. */
  totalSymbols: number;
  /** Total resolved edges. */
  totalEdges: number;
  /** Total lines across indexed files (sum of per-file max symbol lines). */
  totalLines: number;
  /** Per-file line and symbol count metrics keyed by file path. */
  fileMetrics: Record<string, FileMetrics>;
  /** Modules grouped by clustering. */
  modules: ModuleSummary[];
  /** Connected component groups (module IDs). */
  connectedComponents: number[][];
  /** Strongly connected component groups (module IDs). */
  cyclicGroups: number[][];
}

/**
 * Produces a condensed dependency summary of the codebase — the "30-second
 * architecture overview."
 *
 * Combines symbol clustering with inter-module edge analysis, per-file metrics,
 * and SCC/CC detection at the module level.
 */
export function buildCodebaseSummary(
  db: Database.Database,
  options: CodebaseSummaryOptions = {},
): CodebaseSummary {
  const fileWhere: string[] = [];
  const fileParams: Array<string | number> = [];
  appendFileScopeConditions(fileWhere, fileParams, 'f', options, true);
  const fileWhereSql = fileWhere.length > 0 ? `WHERE ${fileWhere.join(' AND ')}` : '';

  const fileRows = db
    .prepare(`SELECT f.id, f.path FROM effective_files f ${fileWhereSql}`)
    .all(...fileParams) as Array<{ id: number; path: string }>;

  const symbolRows = db
    .prepare(
      `SELECT s.id, s.file_id AS fileId, s.name, s.end_line AS endLine
         FROM effective_symbols s
         JOIN effective_files f ON f.id = s.file_id
        ${fileWhereSql}`,
    )
    .all(...fileParams) as Array<{ id: number; fileId: number; name: string; endLine: number }>;

  const loadedEdges = loadSymbolEdges(db, options);
  const symbolDegree = new Map<number, number>();
  for (const { source, target } of loadedEdges) {
    symbolDegree.set(source, (symbolDegree.get(source) ?? 0) + 1);
    symbolDegree.set(target, (symbolDegree.get(target) ?? 0) + 1);
  }

  const filePathById = new Map<number, string>();
  for (const f of fileRows) filePathById.set(f.id, f.path);

  const symbolNameById = new Map<number, string>();
  const symbolsByFileId = new Map<number, Array<{ endLine: number }>>();
  for (const s of symbolRows) {
    symbolNameById.set(s.id, s.name);
    let list = symbolsByFileId.get(s.fileId);
    if (!list) {
      list = [];
      symbolsByFileId.set(s.fileId, list);
    }
    list.push({ endLine: s.endLine });
  }

  const fileMetrics: Record<string, FileMetrics> = {};
  let totalLines = 0;
  for (const f of fileRows) {
    const syms = symbolsByFileId.get(f.id) ?? [];
    const maxLine = syms.length > 0
      ? storageLineToPresentation(Math.max(...syms.map(s => s.endLine)))
      : 0;
    totalLines += maxLine;
    fileMetrics[f.path] = { lines: maxLine, symbolCount: syms.length };
  }

  // Cluster symbols into modules
  const clusters = clusterSymbols(db, {
    ...options,
    maxLinesPerCluster: options.maxLinesPerModule ?? 500,
  });

  if (clusters.length === 0) {
    return {
      totalFiles: fileRows.length,
      totalSymbols: symbolRows.length,
      totalEdges: loadedEdges.length,
      totalLines,
      fileMetrics,
      modules: [],
      connectedComponents: [],
      cyclicGroups: [],
    };
  }

  // Build reverse dependency map directly from cluster.dependsOn
  const moduleAdj = new Map<number, number[]>();
  const moduleRevAdj = new Map<number, Set<number>>();
  for (const c of clusters) {
    moduleAdj.set(c.id, [...c.dependsOn]);
    moduleRevAdj.set(c.id, new Set());
  }
  for (const c of clusters) {
    for (const dep of c.dependsOn) {
      moduleRevAdj.get(dep)?.add(c.id);
    }
  }

  const modules: ModuleSummary[] = clusters.map(c => ({
    id: c.id,
    files: c.fileIds.map(fid => filePathById.get(fid) ?? `file:${fid}`).sort(),
    symbolCount: c.symbolIds.length,
    symbols: [...c.symbolIds]
      .sort((a, b) => (symbolDegree.get(b) ?? 0) - (symbolDegree.get(a) ?? 0) || a - b)
      .slice(0, 20)
      .map(sid => symbolNameById.get(sid))
      .filter((name): name is string => name !== undefined),
    totalLines: c.totalLines,
    dependsOn: [...c.dependsOn],
    dependedOnBy: [...(moduleRevAdj.get(c.id) ?? [])].sort((a, b) => a - b),
  }));

  const moduleIds = clusters.map(c => c.id);
  const connectedComponents = findUndirectedConnectedComponents(moduleIds, moduleAdj, { minSize: 2 });
  const cyclicGroups = findStronglyConnectedComponents(moduleIds, moduleAdj, { includeSelfLoops: true });

  return {
    totalFiles: fileRows.length,
    totalSymbols: symbolRows.length,
    totalEdges: loadedEdges.length,
    totalLines,
    fileMetrics,
    modules,
    connectedComponents,
    cyclicGroups,
  };
}
