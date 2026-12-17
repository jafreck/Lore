/**
 * @module queries/metrics
 *
 * Query operation: rank callable symbols by complexity metrics (`cyclomatic`,
 * `line_count`, `max_nesting`, or `param_count`) populated by `MetricsStage`.
 */

import type { Database } from '../db/read-only.js';
import type { MetricsArgs } from './types.js';
import {
  clampLimit,
  escapeLikeWildcards,
  normalizeUnitFilter,
  unitFileExistsClause,
} from '../db/queries/helpers.js';
import { presentSymbolSpan } from '../source-coordinates.js';
import { toIndexedPathPrefix } from '../paths.js';

// ─── Handler ──────────────────────────────────────────────────────────────────

export type MetricsSortBy = NonNullable<MetricsArgs['sort_by']>;

export type { MetricsArgs } from './types.js';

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
export function getMetrics(db: Database.Database, args: MetricsArgs = {}): MetricsResult {
  const minCyclomatic = Math.max(0, args.min_cyclomatic ?? 0);
  const limit = clampLimit(args.limit, 20, 200);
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
  if (args.language !== undefined) {
    where.push('f.language = ?');
    params.push(args.language);
  }
  if (args.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(args.unit);
    where.push(unitFileExistsClause('f'));
    params.push(normalizedUnit, normalizedUnit);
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

  const symbols = storedSymbols.map(presentSymbolSpan);

  return { symbols };
}
