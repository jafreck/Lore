/**
 * @module lore-server/tools/lookup
 *
 * MCP tool: look up symbols by name or files by path.
 */

import { z } from 'zod';
import type { Database } from '../../db/read-only.js';
import {
  getSymbolsByName,
  listSymbols,
  presentSymbolRow,
  type SymbolRow,
} from '../../db/queries/symbols.js';
import { semanticSearchSymbols, type SemanticSymbolRow } from '../../db/queries/semantic.js';
import type { FileRow } from '../../db/queries/files.js';
import { escapeLikeWildcards } from '../../db/queries/helpers.js';
import type { EmbeddingProvider } from '../../embeddings/embedder.js';
import { normalizeUnitFilter, unitFileExistsClause } from '../../resolution/graph-analysis.js';
import { resolveIndexedFile, toIndexedPathPrefix } from '../path-resolution.js';
import { clearQueryEmbeddingCache, embedQuery } from '../query-embedding-cache.js';

export { clearQueryEmbeddingCache };

// ─── Tool definition ──────────────────────────────────────────────────────────

const inputSchema = {
  kind: z.enum(['symbol', 'file']).describe('Whether to look up a symbol or a file.'),
  query: z
    .string()
    .describe(
      'Symbol name or file path (repo-relative or absolute) to look up. Pass empty string "" to browse/list.',
    ),
  mode: z
    .enum(['exact', 'semantic', 'fused'])
    .optional()
    .describe('For kind="symbol", choose exact, semantic, or fused retrieval mode (default: "exact").'),
  branch: z.string().optional().describe('Optional branch to filter results.'),
  match_mode: z
    .enum(['exact', 'prefix', 'contains'])
    .optional()
    .describe('For kind="symbol": name matching mode. Defaults to "exact" (case-insensitive).'),
  symbol_kind: z
    .string()
    .optional()
    .describe('For kind="symbol": optional symbol kind filter (for example "function" or "class").'),
  path_prefix: z
    .string()
    .optional()
    .describe('Optional indexed file-path prefix filter (repo-relative or absolute).'),
  language: z.string().optional().describe('Optional indexed file language filter.'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (matches unit_key or root_path).'),
  limit: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Maximum rows to return (default 20 for browsing/listing).'),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Rows to skip before returning results (default 0).'),
};

export const toolDef = {
  name: 'lore_lookup',
  description:
    'Look up symbols by name or source files by path in the knowledge-base index. ' +
    'Set `kind` to "symbol" or "file". Accepts either repo-relative or absolute paths/prefixes. ' +
    'For kind="symbol", mode="exact" matches names, mode="semantic" prioritizes embedding-nearest symbols, and mode="fused" combines both. ' +
    'Returns an array of matching rows, including persisted enrichment metadata when available.',
  inputSchema,
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

export type LookupArgs = z.infer<z.ZodObject<typeof inputSchema>>;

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

interface UnitFileScope {
  fileIds: Set<number>;
  filePaths: Set<string>;
}

function loadUnitFileScope(
  db: Database.Database,
  unit: string,
  branch?: string,
): UnitFileScope {
  const normalizedUnit = normalizeUnitFilter(unit);
  const where = [unitFileExistsClause('f')];
  const params: Array<string | number> = [normalizedUnit, normalizedUnit];
  if (branch !== undefined) {
    where.push('f.branch = ?');
    params.push(branch);
  }
  const rows = db
    .prepare(`SELECT f.id, f.path FROM effective_files f WHERE ${where.join(' AND ')}`)
    .all(...params) as Array<{ id: number; path: string }>;
  return {
    fileIds: new Set(rows.map((r) => r.id)),
    filePaths: new Set(rows.map((r) => r.path)),
  };
}

function listUnitScopedSymbols(
  db: Database.Database,
  options: {
    branch?: string;
    kind?: string;
    pathPrefix?: string;
    language?: string;
    unit: string;
    limit: number;
    offset: number;
  },
): SymbolRow[] {
  const normalizedUnit = normalizeUnitFilter(options.unit);
  const where: string[] = [unitFileExistsClause('f')];
  const params: Array<string | number> = [normalizedUnit, normalizedUnit];

  if (options.branch !== undefined) {
    where.push('f.branch = ?');
    params.push(options.branch);
  }
  if (options.kind !== undefined) {
    where.push('s.kind = ?');
    params.push(options.kind);
  }
  if (options.pathPrefix !== undefined) {
    where.push(`f.path LIKE ? ESCAPE '\\'`);
    params.push(`${escapeLikeWildcards(options.pathPrefix)}%`);
  }
  if (options.language !== undefined) {
    where.push('f.language = ?');
    params.push(options.language);
  }

  const rows = db
    .prepare(
      `SELECT s.*, sp.name AS parent_name, f.path AS file_path, f.branch AS file_branch
         FROM effective_symbols s
         JOIN effective_files f ON s.file_id = f.id
    LEFT JOIN effective_symbols sp ON sp.id = s.parent_symbol_id
        WHERE ${where.join(' AND ')}
        ORDER BY f.path ASC, f.branch ASC, s.name COLLATE NOCASE ASC, s.kind ASC, s.start_line ASC, s.end_line ASC, s.id ASC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, options.limit, options.offset) as SymbolRow[];
  return rows.map(presentSymbolRow);
}

async function semanticLookup(
  db: Database.Database,
  query: string,
  branch: string | undefined,
  filters: Pick<LookupArgs, 'symbol_kind' | 'path_prefix' | 'language'>,
  embedder: EmbeddingProvider,
  unitScope?: UnitFileScope,
): Promise<SemanticSymbolRow[] | null> {
  try {
    if (unitScope && unitScope.fileIds.size === 0) return null;
    const queryVector = await embedQuery(embedder, query);
    if (!queryVector) return null;
    const candidateLimit = unitScope ? Math.min(4096, Math.max(SYMBOL_LIMIT * 10, 200)) : SYMBOL_LIMIT;
    const rows = semanticSearchSymbols(db, {
      queryVector,
      branch,
      kind: filters.symbol_kind,
      pathPrefix: filters.path_prefix,
      language: filters.language,
      limit: candidateLimit,
    });
    if (!unitScope) return rows;
    return rows
      .filter((row) => (row.file_id !== undefined ? unitScope.fileIds.has(row.file_id) : unitScope.filePaths.has(row.file_path)))
      .slice(0, SYMBOL_LIMIT);
  } catch {
    return null;
  }
}

function semanticRowMatchesFilters(
  row: SemanticSymbolRow,
  args: Pick<LookupArgs, 'symbol_kind' | 'path_prefix' | 'language'>,
  unitScope?: UnitFileScope,
): boolean {
  if (args.symbol_kind !== undefined && row.kind !== args.symbol_kind) return false;
  if (args.path_prefix !== undefined && !row.file_path.startsWith(args.path_prefix)) return false;
  const rowLanguage = row.file_language
    ?? (row as SemanticSymbolRow & { language?: string }).language;
  if (args.language !== undefined && rowLanguage !== args.language) return false;
  if (unitScope && !(row.file_id !== undefined ? unitScope.fileIds.has(row.file_id) : unitScope.filePaths.has(row.file_path))) {
    return false;
  }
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
export async function handler(
  db: Database.Database,
  args: LookupArgs,
  embedder?: EmbeddingProvider,
): Promise<LookupResult> {
  const resolvedPathPrefix = toIndexedPathPrefix(db, args.path_prefix, args.branch);
  const unitScope = args.unit !== undefined ? loadUnitFileScope(db, args.unit, args.branch) : undefined;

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
    };

    const exactInternalRows: SymbolRow[] = query
      ? (() => {
          const rows = getSymbolsByName(db, query, symbolLookupOptions);
          return unitScope ? rows.filter((row) => unitScope.fileIds.has(row.file_id)) : rows;
        })()
      : args.unit !== undefined
        ? listUnitScopedSymbols(db, {
            branch: args.branch,
            kind: args.symbol_kind,
            pathPrefix: resolvedPathPrefix,
            language: args.language,
            unit: args.unit,
            limit: args.limit ?? 20,
            offset: args.offset ?? 0,
          })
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
    };
    const semanticRows = await semanticLookup(db, query, args.branch, semanticFilters, embedder, unitScope);
    if (!semanticRows) {
      return {
        results: exactRows,
        mode_used: 'exact (fallback: no embeddings)',
      };
    }
    const filteredSemanticRows = semanticRows.filter((row) =>
      semanticRowMatchesFilters(row, semanticFilters, unitScope),
    );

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
    if (unitScope && !unitScope.fileIds.has(row.id)) return { results: [] };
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
