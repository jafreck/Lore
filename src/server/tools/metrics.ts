/**
 * @module lore-server/tools/metrics
 *
 * MCP tool: rank callable symbols by complexity metrics (`cyclomatic`,
 * `line_count`, `max_nesting`, or `param_count`) populated by `MetricsStage`.
 */

import type { Database } from '../../db/read-only.js';
import { escapeLikeWildcards } from '../../db/queries/helpers.js';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
  storageLineToPresentation,
} from '../../source-coordinates.js';
import { toIndexedPathPrefix } from '../path-resolution.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

export const toolDef = {
  name: 'lore_metrics',
  description:
    'Return callable symbols ranked by complexity metrics (cyclomatic complexity, line count, nesting depth, or parameter count). ' +
    'Supports optional `branch`, `path_prefix` (repo-relative or absolute), `min_cyclomatic`, `sort_by`, and `limit` filters.',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {
        type: 'number',
        description: 'Max symbols to return (default 20, max 200).',
      },
      min_cyclomatic: {
        type: 'number',
        description: 'Minimum cyclomatic complexity filter (default 0).',
      },
      sort_by: {
        type: 'string',
        enum: ['cyclomatic', 'line_count', 'max_nesting', 'param_count'],
        description: 'Metric to rank by descending (default "cyclomatic").',
      },
      branch: {
        type: 'string',
        description: 'Optional branch filter.',
      },
      path_prefix: {
        type: 'string',
        description: 'Optional file-path prefix filter (repo-relative or absolute).',
      },
    },
    required: [],
  },
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

export type MetricsSortBy = 'cyclomatic' | 'line_count' | 'max_nesting' | 'param_count';

export interface MetricsArgs {
  limit?: number;
  min_cyclomatic?: number;
  sort_by?: MetricsSortBy;
  branch?: string;
  path_prefix?: string;
}

export interface ComplexitySymbolRow {
  id: number;
  file_id: number;
  file_path: string;
  name: string;
  kind: string;
  start_line: number;
  start_character: number | null;
  end_line: number;
  end_character: number | null;
  selection_line: number | null;
  selection_character: number | null;
  signature: string | null;
  doc_comment: string | null;
  line_count: number;
  param_count: number;
  cyclomatic: number;
  max_nesting: number;
}

export interface MetricsResult {
  symbols: ComplexitySymbolRow[];
}

const SORT_COLUMNS: Record<MetricsSortBy, string> = {
  cyclomatic: 'sm.cyclomatic',
  line_count: 'sm.line_count',
  max_nesting: 'sm.max_nesting',
  param_count: 'sm.param_count',
};

/** Return symbols ranked by complexity metrics. */
export function handler(db: Database.Database, args: MetricsArgs = {}): MetricsResult {
  const minCyclomatic = Math.max(0, args.min_cyclomatic ?? 0);
  const limit = Math.min(Math.max(1, args.limit ?? 20), 200);
  const sortColumn = SORT_COLUMNS[args.sort_by ?? 'cyclomatic'] ?? 'sm.cyclomatic';

  const where: string[] = ['sm.cyclomatic >= ?'];
  const params: Array<string | number> = [minCyclomatic];

  if (args.branch !== undefined) {
    where.push('f.branch = ?');
    params.push(args.branch);
  }
  const resolvedPrefix = toIndexedPathPrefix(db, args.path_prefix, args.branch);
  if (resolvedPrefix !== undefined) {
    where.push(`f.path LIKE ? ESCAPE '\\'`);
    params.push(`${escapeLikeWildcards(resolvedPrefix)}%`);
  }

  const storedSymbols = db
    .prepare(
      `SELECT s.*,
              f.path AS file_path,
              sm.line_count,
              sm.param_count,
              sm.cyclomatic,
              sm.max_nesting
         FROM effective_symbol_metrics sm
         JOIN effective_symbols s ON s.id = sm.symbol_id
         JOIN effective_files f ON f.id = s.file_id
        WHERE ${where.join(' AND ')}
        ORDER BY ${sortColumn} DESC, sm.cyclomatic DESC, s.id ASC
        LIMIT ?`,
    )
    .all(...params, limit) as ComplexitySymbolRow[];

  const symbols = storedSymbols.map((symbol) => ({
    ...symbol,
    start_line: storageLineToPresentation(symbol.start_line),
    start_character: nullableStorageCharacterToPresentation(symbol.start_character),
    end_line: storageLineToPresentation(symbol.end_line),
    end_character: nullableStorageCharacterToPresentation(symbol.end_character),
    selection_line: nullableStorageLineToPresentation(symbol.selection_line),
    selection_character: nullableStorageCharacterToPresentation(symbol.selection_character),
  }));

  return { symbols };
}
