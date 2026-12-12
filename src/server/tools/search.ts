/**
 * @module lore-server/tools/search
 *
 * MCP tool: multi-modal knowledge-base search.
 *
 * Modes:
 *  - "structural"  — BM25 full-text search via FTS5 (symbols_fts).
 *  - "semantic"    — cosine similarity via sqlite-vec vec0 tables (requires embeddings).
 *  - "fused"       — Reciprocal Rank Fusion (k=60) combining structural + semantic.
 *
 * Semantic and fused modes fall back to structural-only when no EmbeddingProvider
 * is supplied, clearly indicating the degradation in `mode_used`.
 */

import { z } from 'zod';
import type { Database } from '../../db/read-only.js';
import { escapeLikeWildcards } from '../../db/queries/helpers.js';
import { semanticSearchSymbols, type SemanticSymbolRow } from '../../db/queries/semantic.js';
import type { EmbeddingProvider } from '../../embeddings/embedder.js';
import { normalizeUnitFilter, unitFileExistsClause } from '../../resolution/graph-analysis.js';
import { presentSymbolSpan } from '../../source-coordinates.js';
import { toIndexedPathPrefix } from '../path-resolution.js';
import { clearQueryEmbeddingCache, embedQuery } from '../query-embedding-cache.js';

export { clearQueryEmbeddingCache };

// ─── Observability ────────────────────────────────────────────────────────────

/**
 * Observation emitted after every `lore_search` invocation.
 * Consumers can use this to log, collect metrics, or detect search-quality issues.
 */
export interface SearchObservation {
  /** ISO-8601 timestamp when the search completed. */
  timestamp: string;
  /** The raw query string sent by the caller. */
  query: string;
  /** The mode the caller requested (defaults to 'structural'). */
  requestedMode: 'structural' | 'semantic' | 'fused';
  /** The mode that was actually used (may differ due to fallback). */
  modeUsed: string;
  /** Number of results returned. */
  resultCount: number;
  /** Best (lowest distance / highest BM25) score among results, or `null` if empty. */
  topScore: number | null;
  /** Wall-clock milliseconds for the entire handler call. */
  latencyMs: number;
  /** Branch filter applied, if any. */
  branch?: string;
}

/** Callback invoked after each search completes. Fire-and-forget — errors are swallowed. */
export type SearchObserver = (observation: SearchObservation) => void;

// ─── Tool definition ──────────────────────────────────────────────────────────

const inputSchema = {
  query: z.string().describe('Search query string.'),
  mode: z.enum(['structural', 'semantic', 'fused']).optional().describe('Search mode (default: "structural").'),
  limit: z.number().optional().describe('Maximum number of results to return (default 20).'),
  path_prefix: z.string().optional().describe('Optional source file path prefix filter for symbol results.'),
  language: z.string().optional().describe('Optional source language filter for symbol results.'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (matches unit_key or root_path) for symbol results.'),
  kind: z.string().optional().describe('Optional symbol kind filter for symbol results.'),
  branch: z
    .string()
    .optional()
    .describe('Optional branch to filter results. Query-time retrieval uses SQLite-only persisted data.'),
};

export const toolDef = {
  name: 'lore_search',
  description:
    'Search the knowledge-base index for symbols matching a natural-language or code query. ' +
    'mode="structural" uses BM25 FTS5 (fast, exact-ish). ' +
    'mode="semantic" uses cosine similarity over embedding vectors (requires indexed embeddings). ' +
    'mode="fused" combines both with Reciprocal Rank Fusion (RRF k=60).',
  inputSchema,
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

export type SearchArgs = z.infer<z.ZodObject<typeof inputSchema>>;

export interface SearchResult {
  results: SearchResultItem[];
  mode_used: string;
}

export interface SearchSymbolResult {
  result_type: 'symbol';
  symbol_id: number;
  name: string;
  kind: string;
  file_path: string;
  language: string;
  start_line: number;
  start_character: number | null;
  end_line: number;
  end_character: number | null;
  selection_line: number | null;
  selection_character: number | null;
  score: number;
  branch: string;
}


export type SearchResultItem = SearchSymbolResult;

/**
 * Build ordered FTS5 MATCH expressions for a user query.
 *
 * Every individual term is double-quoted so FTS5 operators (`OR`, `NOT`, `*`,
 * `+`, `-`, `^`, `(`, `)`) and symbol names like `operator+` or `T*` never
 * cause syntax errors.
 *
 * - Single-term queries try an exact token match first, then a prefix match
 *   (`"term"*`) for alphanumeric tokens if exact yields no hits.
 * - Multi-word queries split on whitespace and try conjunctive (`AND`) first
 *   for precision, falling back to disjunctive (`OR`, ranked by BM25) when AND
 *   returns no rows.
 */
function buildFts5Queries(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const quote = (term: string): string => `"${term.replace(/"/g, '""')}"`;

  // If the caller explicitly wrapped the entire query in double quotes, honor phrase intent.
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1).trim();
    return inner ? [quote(inner)] : [];
  }

  const terms = trimmed.split(/\s+/u).filter((t) => t.length > 0);
  if (terms.length <= 1) {
    const term = terms[0] ?? trimmed;
    const queries = [quote(term)];
    if (/^[A-Za-z0-9_]+$/u.test(term) && term.length >= 2) {
      queries.push(`${quote(term)}*`);
    }
    return queries;
  }

  const quotedTerms = terms.map(quote);
  return [
    quotedTerms.join(' AND '),
    quotedTerms.join(' OR '),
  ];
}

const SYMBOL_ENRICHMENT_COLUMNS =
  's.resolved_type_signature, s.resolved_return_type, s.definition_uri, s.definition_path';

/** Filters for structural/symbol search. */
interface SymbolSearchFilters {
  path_prefix?: string;
  language?: string;
  unit?: string;
  kind?: string;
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

function matchesSemanticFilters(
  row: SearchResultItem,
  branch?: string,
  filters?: SymbolSearchFilters,
  unitScope?: UnitFileScope,
): boolean {
  if (branch !== undefined && row.branch !== branch) return false;
  if (filters?.path_prefix && !row.file_path.startsWith(filters.path_prefix)) return false;
  if (filters?.language && row.language !== filters.language) return false;
  if (filters?.kind && row.kind !== filters.kind) return false;
  if (unitScope && !unitScope.filePaths.has(row.file_path)) return false;
  return true;
}

/** Run a structural BM25 FTS5 search and return ranked rows. */
function structuralSearch(
  db: Database.Database,
  query: string,
  limit: number,
  branch?: string,
  filters?: SymbolSearchFilters,
): SearchSymbolResult[] {
  const ftsQueries = buildFts5Queries(query);
  if (ftsQueries.length === 0) return [];

  const extraClauses: string[] = [];
  const extraParams: Array<string | number> = [];
  if (branch !== undefined) { extraClauses.push('f.branch = ?'); extraParams.push(branch); }
  if (filters?.path_prefix) { extraClauses.push(`f.path LIKE ? ESCAPE '\\'`); extraParams.push(`${escapeLikeWildcards(filters.path_prefix)}%`); }
  if (filters?.language) { extraClauses.push('f.language = ?'); extraParams.push(filters.language); }
  if (filters?.unit !== undefined) {
    const normalizedUnit = normalizeUnitFilter(filters.unit);
    extraClauses.push(unitFileExistsClause('f'));
    extraParams.push(normalizedUnit, normalizedUnit);
  }
  if (filters?.kind) { extraClauses.push('s.kind = ?'); extraParams.push(filters.kind); }
  const extraSql = extraClauses.length > 0 ? ` AND ${extraClauses.join(' AND ')}` : '';
  const ftsSql = `SELECT 'symbol' AS result_type,
                s.id AS symbol_id, s.name, s.kind, f.path AS file_path, f.language,
                s.start_line, s.start_character, s.end_line, s.end_character,
                s.selection_line, s.selection_character,
                ${SYMBOL_ENRICHMENT_COLUMNS},
                bm25(symbols_fts) AS score,
                f.branch AS branch
           FROM symbols_fts
           JOIN effective_symbols s ON s.id = symbols_fts.rowid
           JOIN effective_files   f ON f.id   = s.file_id
          WHERE symbols_fts MATCH ?${extraSql}
          ORDER BY score
           LIMIT ?`;
  try {
    const stmt = db.prepare(ftsSql);
    for (const ftsQuery of ftsQueries) {
      const rows = stmt.all(ftsQuery, ...extraParams, limit) as SearchSymbolResult[];
      if (rows.length > 0) {
        return rows.map(presentSearchSymbol);
      }
    }
    return [];
  } catch {
    // FTS5 parse error — fall back to LIKE-based prefix search.
    const likeQuery = `${escapeLikeWildcards(query)}%`;
    const sql = `SELECT 'symbol' AS result_type,
                s.id AS symbol_id, s.name, s.kind, f.path AS file_path, f.language,
                s.start_line, s.start_character, s.end_line, s.end_character,
                s.selection_line, s.selection_character,
                ${SYMBOL_ENRICHMENT_COLUMNS},
                0.0 AS score,
                f.branch AS branch
           FROM effective_symbols s
           JOIN effective_files f ON f.id = s.file_id
          WHERE s.name LIKE ?${extraSql}
           LIMIT ?`;
    const params = [likeQuery, ...extraParams, limit];
    const rows = db.prepare(sql).all(...params) as SearchSymbolResult[];
    return rows.map(presentSearchSymbol);
  }
}

function toSearchSymbolResult(row: SemanticSymbolRow): SearchSymbolResult {
  return {
    result_type: 'symbol',
    symbol_id: row.id,
    name: row.name,
    kind: row.kind,
    file_path: row.file_path,
    language: row.file_language,
    start_line: row.start_line,
    start_character: row.start_character,
    end_line: row.end_line,
    end_character: row.end_character,
    selection_line: row.selection_line,
    selection_character: row.selection_character,
    ...(row.resolved_type_signature !== undefined && { resolved_type_signature: row.resolved_type_signature }),
    ...(row.resolved_return_type !== undefined && { resolved_return_type: row.resolved_return_type }),
    ...(row.definition_uri !== undefined && { definition_uri: row.definition_uri }),
    ...(row.definition_path !== undefined && { definition_path: row.definition_path }),
    score: row.score,
    branch: row.file_branch,
  };
}

function presentSearchSymbol(row: SearchSymbolResult): SearchSymbolResult {
  return presentSymbolSpan(row);
}

/**
 * Post-filter semantic results to enforce path/kind criteria that vec0 KNN
 * may not fully apply at the SQL level.
 */
function postFilterSemanticResults(
  results: SearchResultItem[] | null,
  branch?: string,
  filters?: SymbolSearchFilters,
  unitScope?: UnitFileScope,
): SearchResultItem[] | null {
  if (!results || (!filters && !unitScope)) return results;
  const filtered = results.filter((row) => matchesSemanticFilters(row, branch, filters, unitScope));
  return filtered.length > 0 ? filtered : null;
}

/**
 * Attempt a semantic (cosine) search via the vec0 virtual table.
 * Returns `null` when no embedder is available or the table has no rows.
 */
async function semanticSearch(
  db: Database.Database,
  query: string,
  limit: number,
  embedder: EmbeddingProvider,
  branch?: string,
  filters?: SymbolSearchFilters,
  unitScope?: UnitFileScope,
): Promise<SearchResultItem[] | null> {
  try {
    if (unitScope && unitScope.fileIds.size === 0) return null;
    const queryVec = await embedQuery(embedder, query);
    if (!queryVec) return null;

    const candidateLimit = unitScope ? Math.min(4096, Math.max(limit * 10, 200)) : limit;
    const rawRows = semanticSearchSymbols(db, {
      queryVector: queryVec,
      branch,
      kind: filters?.kind,
      pathPrefix: filters?.path_prefix,
      language: filters?.language,
      limit: candidateLimit,
    });
    const scopedRows = unitScope
      ? rawRows
          .filter((row) => (row.file_id !== undefined ? unitScope.fileIds.has(row.file_id) : unitScope.filePaths.has(row.file_path)))
          .slice(0, limit)
      : rawRows;
    const rows = scopedRows.map(toSearchSymbolResult);

    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

/**
 * Reciprocal Rank Fusion (k=60) over structural and semantic result lists.
 *
 * RRF score = Σ 1/(k + rank_i) for each list i where the item appears.
 * Higher score → better rank.
 */
function rrfFuse(
  structural: SearchSymbolResult[],
  semantic: SearchResultItem[] | null,
  limit: number,
): SearchResultItem[] {
  const k = 60;
  const scores = new Map<string, { item: SearchResultItem; score: number }>();

  const resultKey = (item: SearchResultItem): string => `symbol:${item.symbol_id}`;

  const addList = (list: SearchResultItem[]): void => {
    list.forEach((item, idx) => {
      const key = resultKey(item);
      const existing = scores.get(key);
      const contrib = 1 / (k + idx + 1);
      if (existing) {
        existing.score += contrib;
      } else {
        scores.set(key, { item, score: contrib });
      }
    });
  };

  addList(structural);
  if (semantic) addList(semantic);

  return Array.from(scores.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ item, score }) => ({ ...item, score }));
}

/** Execute a knowledge-base search in the requested mode. */
export async function handler(
  db: Database.Database,
  args: SearchArgs,
  embedder?: EmbeddingProvider,
  observer?: SearchObserver,
): Promise<SearchResult> {
  const start = Date.now();
  const limit = args.limit ?? 20;
  const mode = args.mode ?? 'structural';

  const filters: SymbolSearchFilters = {
    path_prefix: toIndexedPathPrefix(db, args.path_prefix, args.branch),
    language: args.language,
    unit: args.unit,
    kind: args.kind,
  };
  const unitScope = args.unit !== undefined ? loadUnitFileScope(db, args.unit, args.branch) : undefined;

  const structural = structuralSearch(db, args.query, limit, args.branch, filters);

  let result: SearchResult;

  if (mode === 'structural') {
    result = { results: structural, mode_used: 'structural' };
  } else if (!embedder) {
    // No query-time embedder available — callers can detect this degradation.
    result = { results: structural, mode_used: 'structural (no query-time embedder)' };
  } else {
    let semantic = await semanticSearch(db, args.query, limit, embedder, args.branch, filters, unitScope);
    // Defense-in-depth: vec0 KNN may return candidates outside the requested scope.
    semantic = postFilterSemanticResults(semantic, args.branch, filters, unitScope);

    if (mode === 'semantic') {
      result = semantic
        ? { results: semantic, mode_used: 'semantic' }
        : { results: structural, mode_used: 'structural (fallback: no embeddings)' };
    } else {
      // mode === 'fused'
      const fused = rrfFuse(structural, semantic, limit);
      const modeUsed = semantic ? 'fused' : 'structural (fallback: no embeddings)';
      result = { results: fused, mode_used: modeUsed };
    }
  }

  // ── Emit observation ─────────────────────────────────────────────────────
  if (observer) {
    try {
      observer({
        timestamp: new Date().toISOString(),
        query: args.query,
        requestedMode: mode,
        modeUsed: result.mode_used,
        resultCount: result.results.length,
        topScore: result.results.length > 0 ? result.results[0]!.score : null,
        latencyMs: Date.now() - start,
        branch: args.branch,
      });
    } catch {
      // Observer errors must never break search.
    }
  }

  return result;
}
