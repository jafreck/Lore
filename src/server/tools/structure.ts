/**
 * @module lore-server/tools/structure
 *
 * MCP tool: detect structural anomalies in the codebase at the directory level.
 *
 * Analyses:
 *   - **cycles**: Directory-level import cycles via Tarjan's SCC.
 *   - **layers**: Layering violations via DFS back-edge detection.
 *   - **outliers**: Unusually weak/tenuous cross-directory links by edge-count statistics.
 */

import { z } from 'zod';
import type { Database } from '../../db/read-only.js';
import {
  findStronglyConnectedComponents,
  normalizeUnitFilter,
  unitFileExistsClause,
} from '../../resolution/graph-analysis.js';
import {
  resolveEffectiveRootDir,
  resolveDirectorySegment,
  toRepoRelativePath,
} from '../path-resolution.js';

/** Hard ceiling on the number of file-import edges fetched from the DB. */
const MAX_EDGES = 10_000;

// ─── Tool definition ──────────────────────────────────────────────────────────

const inputSchema = {
  analysis: z
    .enum(['cycles', 'layers', 'outliers', 'all'])
    .optional()
    .describe(
      'Which analysis to run. "cycles" detects directory-level import cycles, ' +
        '"layers" detects topological layering violations, ' +
        '"outliers" detects unusually weak/tenuous cross-directory links (directories with far fewer imports than average — not excessive coupling), ' +
        '"all" runs all three. Default: "all".',
    ),
  depth: z
    .number()
    .min(1)
    .max(10)
    .optional()
    .describe(
      'Directory aggregation depth. Controls how many path segments from the repo root ' +
        'are used to group files into directories (e.g., depth=2 maps src/server/tools/graph.ts ' +
        'to src/server). Default: 2.',
    ),
  branch: z.string().optional().describe('Optional branch name to filter file_imports by source file branch.'),
  language: z
    .string()
    .optional()
    .describe('Optional source language filter (keeps import edges where source or target file matches).'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (matches unit_key or root_path; keeps import edges where source or target file matches).'),
  limit: z.number().min(1).max(500).optional().describe('Maximum number of results per analysis (default 20).'),
};

export const toolDef = {
  name: 'lore_structure',
  description:
    'Detect structural anomalies in the codebase at the directory level. ' +
    'Aggregates file-level imports into directory-level edges and runs: ' +
    "(A) Tarjan's SCC for import cycle detection, " +
    '(B) DFS back-edge detection for layering violations, ' +
    '(C) outlier detection for unusually weak cross-directory links (low edge counts relative to the mean). ' +
    'Set `analysis` to "cycles", "layers", "outliers", or "all" (default). ' +
    'Use `depth` to control directory aggregation depth (default 2). ' +
    'Use `branch` to filter by source branch.',
  inputSchema,
} as const;

// ─── Types ────────────────────────────────────────────────────────────────────

export type StructureArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export interface StructureCycle {
  directories: string[];
  edge_count: number;
}

export interface LayerViolation {
  from_dir: string;
  to_dir: string;
  from_rank: number;
  to_rank: number;
  edge_count: number;
  sample_files: string[];
}

export interface OutlierEdge {
  from_dir: string;
  to_dir: string;
  edge_count: number;
  reverse_edge_count: number;
  sample_files: string[];
}

export interface StructureResult {
  cycles?: StructureCycle[];
  layer_violations?: LayerViolation[];
  outliers?: OutlierEdge[];
  truncated?: boolean;
  languages_sampled?: Record<string, number>;
}

// ─── Directory graph construction ─────────────────────────────────────────────

interface DirEdge {
  from_dir: string;
  to_dir: string;
  count: number;
  sample_files: string[];
}

interface DirGraph {
  /** All unique directory nodes. */
  directories: Set<string>;
  /** Adjacency: from_dir → to_dir → DirEdge */
  adjacency: Map<string, Map<string, DirEdge>>;
  /** True when the DB query hit MAX_EDGES and results may be incomplete. */
  truncated: boolean;
  /** Language edge counts observed in the sampled edges. */
  languagesSampled: Record<string, number>;
}

/**
 * Build a directory-level graph by aggregating file_imports edges.
 * Each file is mapped to its repo-relative directory prefix at the given depth,
 * and edges between distinct directories are deduplicated with counts.
 */
function buildDirGraph(
  db: Database.Database,
  depth: number,
  branch?: string,
  language?: string,
  unit?: string,
): DirGraph {
  const conditions: string[] = ['fi.resolved_id IS NOT NULL'];
  const params: Array<string | number> = [];

  if (branch !== undefined) {
    conditions.push('f_src.branch = ?');
    params.push(branch);
  }
  if (language !== undefined) {
    conditions.push('(f_src.language = ? OR f_dst.language = ?)');
    params.push(language, language);
  }
  if (unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(unit);
    conditions.push(`(${unitFileExistsClause('f_src')} OR ${unitFileExistsClause('f_dst')})`);
    params.push(normalizedUnit, normalizedUnit, normalizedUnit, normalizedUnit);
  }

  const whereClause = conditions.join(' AND ');

  const rows = db.prepare(
    `SELECT f_src.path AS src_path, f_dst.path AS dst_path,
            f_src.language AS src_language, f_dst.language AS dst_language
      FROM effective_file_imports fi
      JOIN effective_files f_src ON f_src.id = fi.file_id
      JOIN effective_files f_dst ON f_dst.id = fi.resolved_id
      WHERE ${whereClause}
      ORDER BY fi.file_id, fi.resolved_id
      LIMIT ?`,
  ).all(...params, MAX_EDGES) as Array<{
    src_path: string;
    dst_path: string;
    src_language: string;
    dst_language: string;
  }>;

  const truncated = rows.length >= MAX_EDGES;
  const rootDir = resolveEffectiveRootDir(
    db,
    branch,
    rows.flatMap((row) => [row.src_path, row.dst_path]),
  );

  const directories = new Set<string>();
  const adjacency = new Map<string, Map<string, DirEdge>>();
  const languagesSampled: Record<string, number> = {};

  for (const { src_path, dst_path, src_language, dst_language } of rows) {
    languagesSampled[src_language] = (languagesSampled[src_language] ?? 0) + 1;
    if (dst_language !== src_language) {
      languagesSampled[dst_language] = (languagesSampled[dst_language] ?? 0) + 1;
    }

    const srcDir = resolveDirectorySegment(src_path, depth, rootDir);
    const dstDir = resolveDirectorySegment(dst_path, depth, rootDir);

    directories.add(srcDir);
    directories.add(dstDir);

    // Skip self-loops at the directory level
    if (srcDir === dstDir) continue;

    let targets = adjacency.get(srcDir);
    if (!targets) {
      targets = new Map();
      adjacency.set(srcDir, targets);
    }

    let edge = targets.get(dstDir);
    if (!edge) {
      edge = { from_dir: srcDir, to_dir: dstDir, count: 0, sample_files: [] };
      targets.set(dstDir, edge);
    }

    edge.count++;
    if (edge.sample_files.length < 3) {
      const sample = `${toRepoRelativePath(src_path, rootDir)} → ${toRepoRelativePath(dst_path, rootDir)}`;
      if (!edge.sample_files.includes(sample)) {
        edge.sample_files.push(sample);
      }
    }
  }

  return { directories, adjacency, truncated, languagesSampled };
}

// ─── Analysis A: Tarjan's SCC for directory-level cycles ──────────────────────

function detectDirCycles(graph: DirGraph, limit: number): StructureCycle[] {
  const neighborLists = new Map<string, string[]>();
  for (const [dir, targets] of graph.adjacency) {
    neighborLists.set(dir, [...targets.keys()]);
  }
  const sccs = findStronglyConnectedComponents(graph.directories, neighborLists, {
    includeSelfLoops: true,
  });

  // Convert SCCs to StructureCycle with edge counts
  const cycles: StructureCycle[] = sccs
    .map((scc) => {
      const sccSet = new Set(scc);
      let edgeCount = 0;
      for (const dir of scc) {
        const targets = graph.adjacency.get(dir);
        if (targets) {
          for (const [target, edge] of targets) {
            if (sccSet.has(target)) {
              edgeCount += edge.count;
            }
          }
        }
      }
      return { directories: scc.sort(), edge_count: edgeCount };
    })
    .sort((a, b) => b.edge_count - a.edge_count)
    .slice(0, limit);

  return cycles;
}

// ─── Analysis B: DFS-based layering violations ───────────────────────────────

function detectLayerViolations(graph: DirGraph, limit: number): LayerViolation[] {
  // Assign layers using DFS finish time.  Nodes that finish earlier are more
  // foundational (deeper in the dependency chain).  Back-edges — edges from a
  // node to an ancestor still on the DFS stack — represent layering violations
  // where a downstream directory imports an upstream one.

  const visited = new Set<string>();
  const onStack = new Set<string>();
  const finishRank = new Map<string, number>();
  const violations: LayerViolation[] = [];
  let finishTimer = 0;

  // Compute traditional in-degree (how many dirs import this one) so we can
  // seed the DFS from source nodes (entry points imported by nobody).
  const inDeg = new Map<string, number>();
  for (const dir of graph.directories) inDeg.set(dir, 0);
  for (const targets of graph.adjacency.values()) {
    for (const dst of targets.keys()) {
      inDeg.set(dst, (inDeg.get(dst) ?? 0) + 1);
    }
  }

  // Sort so source nodes (low in-degree) are visited first for determinism.
  const sorted = [...graph.directories].sort(
    (a, b) => (inDeg.get(a) ?? 0) - (inDeg.get(b) ?? 0) || a.localeCompare(b),
  );

  function dfs(v: string): void {
    visited.add(v);
    onStack.add(v);

    const targets = graph.adjacency.get(v);
    if (targets) {
      for (const [w, edge] of targets) {
        if (!visited.has(w)) {
          dfs(w);
        } else if (onStack.has(w)) {
          // Back-edge: v → w where w is an ancestor on the current path.
          violations.push({
            from_dir: v,
            to_dir: w,
            from_rank: -1, // patched after DFS completes
            to_rank: -1,
            edge_count: edge.count,
            sample_files: edge.sample_files,
          });
        }
      }
    }

    onStack.delete(v);
    finishRank.set(v, finishTimer++);
  }

  for (const dir of sorted) {
    if (!visited.has(dir)) {
      dfs(dir);
    }
  }

  // Patch ranks using finish times (lower = more foundational).
  for (const v of violations) {
    v.from_rank = finishRank.get(v.from_dir) ?? -1;
    v.to_rank = finishRank.get(v.to_dir) ?? -1;
  }

  return violations
    .sort((a, b) => b.edge_count - a.edge_count)
    .slice(0, limit);
}

// ─── Analysis C: Outlier detection ────────────────────────────────────────────

function detectOutliers(graph: DirGraph, limit: number): OutlierEdge[] {
  // Collect all directed edges with their counts
  const allEdges: DirEdge[] = [];
  for (const targets of graph.adjacency.values()) {
    for (const edge of targets.values()) {
      allEdges.push(edge);
    }
  }

  if (allEdges.length === 0) return [];

  // Compute mean edge count
  const totalCount = allEdges.reduce((sum, e) => sum + e.count, 0);
  const mean = totalCount / allEdges.length;

  // Compute standard deviation
  const variance = allEdges.reduce((sum, e) => sum + (e.count - mean) ** 2, 0) / allEdges.length;
  const stddev = Math.sqrt(variance);

  // Outliers are edges with unusually low edge counts relative to the rest of
  // the directory import graph.
  // - If all edges have the same count (stddev === 0), there are no outliers.
  // - When mean - stddev > 1, flag edges strictly below (mean - stddev).
  // - In right-skewed graphs where mean - stddev <= 1 (common in power-law
  //   import graphs), singleton edges (count === 1) are weak/tenuous links
  //   whenever the mean edge count is at least 2.
  if (stddev === 0) return [];
  const strictThreshold = mean - stddev;
  const isOutlier = (count: number): boolean =>
    strictThreshold > 1 ? count < strictThreshold : mean >= 2 && count === 1;

  const outliers: OutlierEdge[] = [];

  for (const edge of allEdges) {
    if (!isOutlier(edge.count)) continue;

    // Look up reverse edge count
    const reverseTargets = graph.adjacency.get(edge.to_dir);
    const reverseEdge = reverseTargets?.get(edge.from_dir);
    const reverseCount = reverseEdge?.count ?? 0;

    outliers.push({
      from_dir: edge.from_dir,
      to_dir: edge.to_dir,
      edge_count: edge.count,
      reverse_edge_count: reverseCount,
      sample_files: edge.sample_files,
    });
  }

  return outliers
    .sort((a, b) => a.edge_count - b.edge_count)
    .slice(0, limit);
}

// ─── Handler ──────────────────────────────────────────────────────────────────

/** Analyse directory-level structural anomalies in the codebase. */
export function handler(db: Database.Database, args: StructureArgs): StructureResult {
  const analysis = args.analysis ?? 'all';
  const depth = Math.max(1, Math.min(args.depth ?? 2, 10));
  const limit = Math.max(1, Math.min(args.limit ?? 20, 500));

  const graph = buildDirGraph(db, depth, args.branch, args.language, args.unit);
  const result: StructureResult = {};

  if (graph.truncated) {
    result.truncated = true;
    if (args.language === undefined && args.unit === undefined) {
      const dbLangCount = (
        db
          .prepare(
            args.branch !== undefined
              ? 'SELECT COUNT(DISTINCT language) AS cnt FROM effective_files WHERE branch = ?'
              : 'SELECT COUNT(DISTINCT language) AS cnt FROM effective_files',
          )
          .get(...(args.branch !== undefined ? [args.branch] : [])) as { cnt: number }
      ).cnt;
      if (Object.keys(graph.languagesSampled).length > 1 || dbLangCount > 1) {
        result.languages_sampled = graph.languagesSampled;
      }
    }
  }

  if (analysis === 'cycles' || analysis === 'all') {
    result.cycles = detectDirCycles(graph, limit);
  }

  if (analysis === 'layers' || analysis === 'all') {
    result.layer_violations = detectLayerViolations(graph, limit);
  }

  if (analysis === 'outliers' || analysis === 'all') {
    result.outliers = detectOutliers(graph, limit);
  }

  return result;
}
