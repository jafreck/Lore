/**
 * @module queries/lookup
 *
 * Query operation: look up symbols by name or files by path.
 */

import type { Database } from '../db/read-only.js';
import type { LookupArgs } from './types.js';
import { listCatalogFiles } from '../db/queries/catalog.js';
import {
  getSymbolsByName,
  listSymbols,
  type SymbolRow,
} from '../db/queries/symbols.js';
import { semanticSearchSymbols, type SemanticSymbolRow } from '../db/queries/semantic.js';
import { fileMatchesUnit } from '../db/queries/files.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { resolveIndexedFile, toIndexedPathPrefix } from '../paths.js';
import { clearQueryEmbeddingCache, embedQuery, type QueryEmbedding } from '../embeddings/query-cache.js';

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
  embed: QueryEmbedding,
): Promise<SemanticSymbolRow[] | null> {
  try {
    const queryVector = await embed(embedder, query);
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
  return lookupWithEmbedding(db, args, embedder, embedQuery);
}

/** Internal service seam; free-function callers retain the shared default cache. */
export async function lookupWithEmbedding(
  db: Database.Database,
  args: LookupArgs,
  embedder: EmbeddingProvider | undefined,
  embed: QueryEmbedding,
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
    const semanticRows = await semanticLookup(db, query, args.branch, semanticFilters, embedder, embed);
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
    if (args.unit !== undefined && !fileMatchesUnit(db, row.id, args.unit)) return { results: [] };
    return { results: [row] };
  }
  return {
    results: listCatalogFiles(db, {
      branch: args.branch,
      pathPrefix: resolvedPathPrefix,
      language: args.language,
      unit: args.unit,
      limit: args.limit ?? SYMBOL_LIMIT,
      offset: args.offset ?? 0,
    }, false),
  };
}
