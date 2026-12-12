/**
 * @module lore-server/tools/cohesion
 *
 * MCP tool: rank directories by module cohesion — the ratio of internal
 * coupling to external coupling.  Uses Robert Martin's instability metric
 * alongside a simple cohesion ratio.
 */

import { z } from 'zod';
import type { Database } from '../../db/read-only.js';
import { clampLimit, escapeLikeWildcards } from '../../db/queries/helpers.js';
import { normalizeUnitFilter, unitFileExistsClause } from '../../resolution/graph-analysis.js';
import {
  resolveEffectiveRootDir,
  resolveDirectorySegment,
  toIndexedPathPrefix,
} from '../path-resolution.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

const inputSchema = {
  depth: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Number of repo-relative directory path segments to group by (default 2).'),
  limit: z.number().optional().describe('Max directories to return (default 20, max 200).'),
  branch: z.string().optional().describe('Optional branch name to filter call edges by source branch.'),
  path_prefix: z
    .string()
    .optional()
    .describe('Optional file-path prefix (repo-relative or absolute) to scope analysis.'),
  language: z
    .string()
    .optional()
    .describe('Optional source language filter (keeps edges where caller or callee file matches).'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (matches unit_key or root_path; keeps edges where caller or callee file matches).'),
};

export const toolDef = {
  name: 'lore_cohesion',
  description:
    'Rank directories by module cohesion — the ratio of internal symbol references to external ones. ' +
    'Directory paths are normalized relative to the indexed repository root before grouping. ' +
    'Use depth to control directory grouping granularity, branch/path_prefix to scope analysis, and limit to cap results. ' +
    'Directories are ordered by cohesion ascending (lowest cohesion first).',
  inputSchema,
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

export type CohesionArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export interface DirectoryCohesion {
  directory: string;
  file_count: number;
  internal_edges: number;
  external_inbound: number;
  external_outbound: number;
  cohesion: number;
  instability: number;
}

export interface CohesionResult {
  directories: DirectoryCohesion[];
  truncated?: boolean;
  languages_sampled?: Record<string, number>;
}

/** Hard ceiling on the number of symbol-ref edges fetched from the DB. */
const MAX_EDGES = 10_000;

/** Rank directories by module cohesion. */
export function handler(db: Database.Database, args: CohesionArgs): CohesionResult {
  const depth = Math.max(1, args.depth ?? 2);
  const limit = clampLimit(args.limit, 20, 200);

  const conditions: string[] = ['sr.callee_id IS NOT NULL'];
  const params: Array<string | number> = [];

  if (args.branch !== undefined) {
    conditions.push('f_caller.branch = ?');
    params.push(args.branch);
  }
  const resolvedPrefix = toIndexedPathPrefix(db, args.path_prefix, args.branch);
  if (resolvedPrefix !== undefined) {
    const pattern = `${escapeLikeWildcards(resolvedPrefix)}%`;
    conditions.push(`(f_caller.path LIKE ? ESCAPE '\\' OR f_callee.path LIKE ? ESCAPE '\\')`);
    params.push(pattern, pattern);
  }
  if (args.language !== undefined) {
    conditions.push('(f_caller.language = ? OR f_callee.language = ?)');
    params.push(args.language, args.language);
  }
  if (args.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(args.unit);
    conditions.push(`(${unitFileExistsClause('f_caller')} OR ${unitFileExistsClause('f_callee')})`);
    params.push(normalizedUnit, normalizedUnit, normalizedUnit, normalizedUnit);
  }

  // Fetch resolved edges with their caller/callee file paths, capped to MAX_EDGES.
  const rows = db
    .prepare(
      `SELECT f_caller.path AS caller_path,
              f_callee.path AS callee_path,
              f_caller.language AS caller_language,
              f_callee.language AS callee_language
         FROM effective_symbol_refs sr
         JOIN effective_symbols s_caller ON s_caller.id = sr.caller_id
         JOIN effective_files f_caller   ON f_caller.id = s_caller.file_id
         JOIN effective_symbols s_callee ON s_callee.id = sr.callee_id
         JOIN effective_files f_callee   ON f_callee.id = s_callee.file_id
        WHERE ${conditions.join(' AND ')}
        LIMIT ?`,
    )
    .all(...params, MAX_EDGES) as Array<{
      caller_path: string;
      callee_path: string;
      caller_language: string;
      callee_language: string;
    }>;

  const truncated = rows.length >= MAX_EDGES;
  const rootDir = resolveEffectiveRootDir(
    db,
    args.branch,
    rows.flatMap((row) => [row.caller_path, row.callee_path]),
  );

  // Accumulate per-directory counters.
  const dirMap = new Map<
    string,
    { internal: number; inbound: number; outbound: number; files: Set<string> }
  >();

  function getOrCreate(dir: string) {
    let entry = dirMap.get(dir);
    if (!entry) {
      entry = { internal: 0, inbound: 0, outbound: 0, files: new Set() };
      dirMap.set(dir, entry);
    }
    return entry;
  }

  const languagesSampled: Record<string, number> = {};
  for (const row of rows) {
    languagesSampled[row.caller_language] = (languagesSampled[row.caller_language] ?? 0) + 1;
    if (row.callee_language !== row.caller_language) {
      languagesSampled[row.callee_language] = (languagesSampled[row.callee_language] ?? 0) + 1;
    }

    const callerDir = resolveDirectorySegment(row.caller_path, depth, rootDir);
    const calleeDir = resolveDirectorySegment(row.callee_path, depth, rootDir);

    const callerEntry = getOrCreate(callerDir);
    callerEntry.files.add(row.caller_path);

    const calleeEntry = getOrCreate(calleeDir);
    calleeEntry.files.add(row.callee_path);

    if (callerDir === calleeDir) {
      callerEntry.internal++;
    } else {
      callerEntry.outbound++;
      calleeEntry.inbound++;
    }
  }

  // Build result entries, excluding directories with zero total edges.
  const directories: DirectoryCohesion[] = [];

  for (const [dir, data] of dirMap) {
    const totalEdges = data.internal + data.inbound + data.outbound;
    if (totalEdges === 0) continue;

    const cohesionDenom = data.internal + data.outbound;
    const instabilityDenom = data.inbound + data.outbound;

    directories.push({
      directory: dir,
      file_count: data.files.size,
      internal_edges: data.internal,
      external_inbound: data.inbound,
      external_outbound: data.outbound,
      cohesion: cohesionDenom > 0 ? data.internal / cohesionDenom : 0,
      instability: instabilityDenom > 0 ? data.outbound / instabilityDenom : 0,
    });
  }

  // Sort by cohesion ascending (worst first).
  directories.sort((a, b) => a.cohesion - b.cohesion);

  const result: CohesionResult = { directories: directories.slice(0, limit) };
  if (truncated) {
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
      if (Object.keys(languagesSampled).length > 1 || dbLangCount > 1) {
        result.languages_sampled = languagesSampled;
      }
    }
  }
  return result;
}
