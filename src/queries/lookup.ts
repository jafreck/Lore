/**
 * @module queries/lookup
 *
 * Query operation: look up symbols by name or files by path.
 */

import type { Database } from '../db/read-only.js';
import type { LookupArgs } from './types.js';
import {
  getSymbolsByName,
  listSymbols,
  type SymbolRow,
} from '../db/queries/symbols.js';
import { semanticSearchSymbols, type SemanticSymbolRow } from '../db/queries/semantic.js';
import type { FileRow } from '../db/queries/files.js';
import {
  escapeLikeWildcards,
  normalizeUnitFilter,
  unitFileExistsClause,
} from '../db/queries/helpers.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { resolveIndexedFile, toIndexedPathPrefix } from '../paths.js';
import { clearQueryEmbeddingCache, embedQuery } from '../embeddings/query-cache.js';

export { clearQueryEmbeddingCache };

// ─── Handler ──────────────────────────────────────────────────────────────────

export type { LookupArgs } from './types.js';

export interface LookupResult {
  results: unknown[];
  mode_used?: string;
}

const SYMBOL_LIMIT = 20;

function symbolKey(row: Pick<SymbolRow, 'id'>): string {
  return `symbol:${row.id}`;
}

function mergeSemanticPreferred(
  exactRows: SymbolRow[],
  semanticRows: SemanticSymbolRow[],
): Array<SymbolRow | SemanticSymbolRow> {
  const seen = new Set(semanticRows.map((row) => symbolKey(row)));
  return [...semanticRows, ...exactRows.filter((row) => !seen.has(symbolKey(row)))];
}

function mergeFused(
  exactRows: SymbolRow[],
  semanticRows: SemanticSymbolRow[],
): Array<SymbolRow | SemanticSymbolRow> {
  const seen = new Set(exactRows.map((row) => symbolKey(row)));
  return [...exactRows, ...semanticRows.filter((row) => !seen.has(symbolKey(row)))];
}

async function semanticLookup(
  db: Database.Database,
  query: string,
  branch: string | undefined,
  filters: Pick<LookupArgs, 'symbol_kind' | 'path_prefix' | 'language' | 'unit'>,
  embedder: EmbeddingProvider,
): Promise<SemanticSymbolRow[] | null> {
  try {
    const queryVector = await embedQuery(embedder, query);
    if (!queryVector) return null;
    return semanticSearchSymbols(db, {
      queryVector,
      branch,
      kind: filters.symbol_kind,
      pathPrefix: filters.path_prefix,
      language: filters.language,
      unit: filters.unit,
      limit: SYMBOL_LIMIT,
    });
  } catch {
    return null;
  }
}

function semanticRowMatchesFilters(
  row: SemanticSymbolRow,
  args: Pick<LookupArgs, 'symbol_kind' | 'path_prefix' | 'language'>,
): boolean {
  if (args.symbol_kind !== undefined && row.kind !== args.symbol_kind) return false;
  if (args.path_prefix !== undefined && !row.file_path.startsWith(args.path_prefix)) return false;
  const rowLanguage = row.file_language
    ?? (row as SemanticSymbolRow & { language?: string }).language;
  if (args.language !== undefined && rowLanguage !== args.language) return false;
  return true;
}

function listFilteredFiles(
  db: Database.Database,
  options: {
    branch?: string;
    pathPrefix?: string;
    language?: string;
    unit?: string;
    limit: number;
    offset: number;
  },
): FileRow[] {
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (options.branch !== undefined) {
    where.push('f.branch = ?');
    params.push(options.branch);
  }
  if (options.pathPrefix !== undefined) {
    where.push(`f.path LIKE ? ESCAPE '\\'`);
    params.push(`${escapeLikeWildcards(options.pathPrefix)}%`);
  }
  if (options.language !== undefined) {
    where.push('f.language = ?');
    params.push(options.language);
  }
  if (options.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(options.unit);
    where.push(unitFileExistsClause('f'));
    params.push(normalizedUnit, normalizedUnit);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  return db
    .prepare(
      `SELECT f.id, f.path, f.branch, f.language, f.size_bytes, f.last_hash, f.indexed_at
         FROM effective_files f
         ${whereSql}
        ORDER BY f.path ASC, f.branch ASC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, options.limit, options.offset) as FileRow[];
}

function paginateRows<T>(rows: T[], limit?: number, offset?: number): T[] {
  if (limit === undefined && offset === undefined) return rows;
  const start = Math.max(0, offset ?? 0);
  if (limit === undefined) return rows.slice(start);
  return rows.slice(start, start + Math.max(0, limit));
}

/** Resolve a lookup request against the open read-only database. */
export async function lookup(
  db: Database.Database,
  args: LookupArgs,
  embedder?: EmbeddingProvider,
): Promise<LookupResult> {
  const resolvedPathPrefix = toIndexedPathPrefix(db, args.path_prefix, args.branch);

  if (args.kind === 'symbol') {
    const query = args.query.trim();
    const mode = args.mode ?? 'exact';
    const matchMode = args.match_mode ?? 'exact';
    const symbolLookupOptions = {
      branch: args.branch,
      matchMode,
      kind: args.symbol_kind,
      pathPrefix: resolvedPathPrefix,
      language: args.language,
      unit: args.unit,
    };

    const exactInternalRows: SymbolRow[] = query
      ? getSymbolsByName(db, query, symbolLookupOptions)
      : listSymbols(db, {
        ...symbolLookupOptions,
        limit: args.limit ?? 20,
        offset: args.offset ?? 0,
      });

    const exactRows = query
      ? paginateRows(exactInternalRows, args.limit, args.offset)
      : exactInternalRows;

    if (!query) {
      return { results: exactRows, mode_used: 'exact' };
    }

    if (mode === 'exact') {
      return { results: exactRows, mode_used: 'exact' };
    }
    if (!embedder) {
      return {
        results: exactRows,
        mode_used: 'exact (fallback: no query-time embedder)',
      };
    }

    const semanticFilters = {
      symbol_kind: args.symbol_kind,
      path_prefix: resolvedPathPrefix,
      language: args.language,
      unit: args.unit,
    };
    const semanticRows = await semanticLookup(db, query, args.branch, semanticFilters, embedder);
    if (!semanticRows) {
      return {
        results: exactRows,
        mode_used: 'exact (fallback: no embeddings)',
      };
    }
    const filteredSemanticRows = semanticRows.filter((row) => semanticRowMatchesFilters(row, semanticFilters));

    if (mode === 'semantic') {
      const merged = mergeSemanticPreferred(exactInternalRows, filteredSemanticRows);
      return {
        results: paginateRows(merged, args.limit, args.offset),
        mode_used: 'semantic',
      };
    }

    const merged = mergeFused(exactInternalRows, filteredSemanticRows);
    return {
      results: paginateRows(merged, args.limit, args.offset),
      mode_used: 'fused',
    };
  }

  if (args.query.trim()) {
    const row = resolveIndexedFile(db, args.query, args.branch);
    if (!row) return { results: [] };
    if (args.language !== undefined && row.language !== args.language) return { results: [] };
    if (args.unit !== undefined) {
      const normalizedUnit = normalizeUnitFilter(args.unit);
      const inUnit = db
        .prepare(`SELECT 1 AS ok FROM effective_files f WHERE f.id = ? AND ${unitFileExistsClause('f')} LIMIT 1`)
        .get(row.id, normalizedUnit, normalizedUnit) as { ok: number } | undefined;
      if (!inUnit) return { results: [] };
    }
    return { results: [row] };
  }
  return {
    results: listFilteredFiles(db, {
      branch: args.branch,
      pathPrefix: resolvedPathPrefix,
      language: args.language,
      unit: args.unit,
      limit: args.limit ?? SYMBOL_LIMIT,
      offset: args.offset ?? 0,
    }),
  };
}
