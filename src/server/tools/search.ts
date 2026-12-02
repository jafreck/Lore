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

import type { Database } from '../../db/read-only.js';
import type { EmbeddingProvider } from '../../embeddings/embedder.js';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
  storageLineToPresentation,
} from '../../source-coordinates.js';
import { toIndexedPathPrefix } from '../path-resolution.js';

const queryEmbeddingCache = new Map<string, { vector: number[]; ts: number }>();
const CACHE_MAX_SIZE = 1000;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

export function clearQueryEmbeddingCache(): void {
  queryEmbeddingCache.clear();
}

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

export const toolDef = {
  name: 'lore_search',
  description:
    'Search the knowledge-base index for symbols matching a natural-language or code query. ' +
    'mode="structural" uses BM25 FTS5 (fast, exact-ish). ' +
    'mode="semantic" uses cosine similarity over embedding vectors (requires indexed embeddings). ' +
    'mode="fused" combines both with Reciprocal Rank Fusion (RRF k=60).',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query string.',
      },
      mode: {
        type: 'string',
        enum: ['structural', 'semantic', 'fused'],
        description: 'Search mode (default: "structural").',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of results to return (default 20).',
      },
      path_prefix: {
        type: 'string',
        description: 'Optional source file path prefix filter for symbol results.',
      },
      language: {
        type: 'string',
        description: 'Optional source language filter for symbol results.',
      },
      kind: {
        type: 'string',
        description: 'Optional symbol kind filter for symbol results.',
      },
      branch: {
        type: 'string',
        description: 'Optional branch to filter results. Query-time retrieval uses SQLite-only persisted data.',
      },
    },
    required: ['query'],
  },
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

export interface SearchArgs {
  query: string;
  mode?: 'structural' | 'semantic' | 'fused';
  limit?: number;
  branch?: string;
  path_prefix?: string;
  language?: string;
  kind?: string;
}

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

/** Escape SQL LIKE wildcard characters (`%` and `_`) so they match literally. */
function escapeLikeWildcards(value: string): string {
  return value.replace(/[%_]/g, (ch) => `\\${ch}`);
}

function symbolEnrichmentProjection(db: Database.Database): string {
  let columns = new Set<string>();
  try {
    const rows = db.prepare('PRAGMA table_info(symbols)').all() as Array<{ name: string }>;
    columns = new Set(rows.map((row) => row.name));
  } catch {
    columns = new Set<string>();
  }

  const column = (name: string): string => (
    columns.has(name) ? `s.${name} AS ${name}` : `NULL AS ${name}`
  );

  return [
    column('resolved_type_signature'),
    column('resolved_return_type'),
    column('definition_uri'),
    column('definition_path'),
  ].join(',\n                ');
}

/** Filters for structural/symbol search. */
interface SymbolSearchFilters {
  path_prefix?: string;
  language?: string;
  kind?: string;
}

/** Bound the extra KNN work used to recover rows hidden by join-time filters. */
const MAX_FILTERED_SEMANTIC_CANDIDATES = 4096;

function matchesSemanticFilters(
  row: SearchResultItem,
  branch?: string,
  filters?: SymbolSearchFilters,
): boolean {
  if (branch !== undefined && row.branch !== branch) return false;
  if (filters?.path_prefix && !row.file_path.startsWith(filters.path_prefix)) return false;
  if (filters?.language && row.language !== filters.language) return false;
  if (filters?.kind && row.kind !== filters.kind) return false;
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
  if (filters?.kind) { extraClauses.push('s.kind = ?'); extraParams.push(filters.kind); }
  const extraSql = extraClauses.length > 0 ? ` AND ${extraClauses.join(' AND ')}` : '';
  const enrichmentProjection = symbolEnrichmentProjection(db);
  const ftsSql = `SELECT 'symbol' AS result_type,
                s.id AS symbol_id, s.name, s.kind, f.path AS file_path, f.language,
                s.start_line, s.start_character, s.end_line, s.end_character,
                s.selection_line, s.selection_character,
                ${enrichmentProjection},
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
                ${enrichmentProjection},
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

function hasVirtualTable(db: Database.Database, name: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = ? LIMIT 1",
    )
    .get(name) as { present: number } | undefined;
  return row?.present === 1;
}

function semanticSymbolSearch(
  db: Database.Database,
  queryVector: number[],
  limit: number,
  branch?: string,
  filters?: SymbolSearchFilters,
): SearchSymbolResult[] {
  if (!hasVirtualTable(db, 'symbol_embeddings')) {
    return [];
  }

  const extraClauses: string[] = [];
  const extraParams: Array<string | number> = [];
  if (branch !== undefined) { extraClauses.push('f.branch = ?'); extraParams.push(branch); }
  if (filters?.path_prefix) { extraClauses.push(`f.path LIKE ? ESCAPE '\\'`); extraParams.push(`${escapeLikeWildcards(filters.path_prefix)}%`); }
  if (filters?.language) { extraClauses.push('f.language = ?'); extraParams.push(filters.language); }
  if (filters?.kind) { extraClauses.push('s.kind = ?'); extraParams.push(filters.kind); }
  const extraSql = extraClauses.length > 0 ? ` AND ${extraClauses.join(' AND ')}` : '';

  const enrichment = symbolEnrichmentProjection(db);
  const sql = `SELECT 'symbol' AS result_type,
              s.id AS symbol_id, s.name, s.kind, f.path AS file_path, f.language,
              s.start_line, s.start_character, s.end_line, s.end_character,
              s.selection_line, s.selection_character,
              ${enrichment},
              distance AS score,
              f.branch AS branch
         FROM symbol_embeddings
         JOIN effective_symbols s ON s.id = symbol_embeddings.rowid
         JOIN effective_files   f ON f.id   = s.file_id
        WHERE embedding MATCH ?
          AND k = ?${extraSql}
        ORDER BY distance
        LIMIT ?`;
  try {
    const statement = db.prepare(sql);
    const filtered = branch !== undefined
      || !!filters?.path_prefix
      || !!filters?.language
      || !!filters?.kind;
    const candidateCap = filtered
      ? Math.max(limit, MAX_FILTERED_SEMANTIC_CANDIDATES)
      : limit;
    let candidateLimit = limit;

    while (true) {
      const candidateRows = statement.all(
        JSON.stringify(queryVector),
        candidateLimit,
        ...extraParams,
        limit,
      ) as SearchSymbolResult[];
      const rows = candidateRows
        .filter((row) => matchesSemanticFilters(row, branch, filters))
        .slice(0, limit);

      if (!filtered || rows.length >= limit || candidateLimit >= candidateCap) {
        return rows.map(presentSearchSymbol);
      }

      candidateLimit = Math.min(candidateCap, candidateLimit * 2);
    }
  } catch {
    return [];
  }
}

function presentSearchSymbol(row: SearchSymbolResult): SearchSymbolResult {
  return {
    ...row,
    start_line: storageLineToPresentation(row.start_line),
    start_character: nullableStorageCharacterToPresentation(row.start_character),
    end_line: storageLineToPresentation(row.end_line),
    end_character: nullableStorageCharacterToPresentation(row.end_character),
    selection_line: nullableStorageLineToPresentation(row.selection_line),
    selection_character: nullableStorageCharacterToPresentation(row.selection_character),
  };
}

/**
 * Post-filter semantic results to enforce path/kind criteria that vec0 KNN
 * may not fully apply at the SQL level.
 */
function postFilterSemanticResults(
  results: SearchResultItem[] | null,
  branch?: string,
  filters?: SymbolSearchFilters,
): SearchResultItem[] | null {
  if (!results || !filters) return results;
  const filtered = results.filter((row) => matchesSemanticFilters(row, branch, filters));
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
): Promise<SearchResultItem[] | null> {
  try {
    const cacheKey = query;
    const now = Date.now();
    const cached = queryEmbeddingCache.get(cacheKey);
    let queryVec: number[] | undefined;
    if (cached && now - cached.ts < CACHE_TTL_MS) {
      queryVec = cached.vector;
    } else {
      const [embedded] = await embedder.embed([query]);
      if (!embedded) return null;
      queryVec = embedded;
      // Evict oldest if at capacity
      if (queryEmbeddingCache.size >= CACHE_MAX_SIZE) {
        const oldestKey = queryEmbeddingCache.keys().next().value;
        if (oldestKey !== undefined) queryEmbeddingCache.delete(oldestKey);
      }
      queryEmbeddingCache.set(cacheKey, { vector: queryVec, ts: now });
    }

    const rows = semanticSymbolSearch(db, queryVec, limit, branch, filters);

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
    kind: args.kind,
  };

  const structural = structuralSearch(db, args.query, limit, args.branch, filters);

  let result: SearchResult;

  if (mode === 'structural') {
    result = { results: structural, mode_used: 'structural' };
  } else if (!embedder) {
    // No query-time embedder available — callers can detect this degradation.
    result = { results: structural, mode_used: 'structural (no query-time embedder)' };
  } else {
    let semantic = await semanticSearch(db, args.query, limit, embedder, args.branch, filters);
    // Defense-in-depth: vec0 KNN may return candidates outside the requested scope.
    semantic = postFilterSemanticResults(semantic, args.branch, filters);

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
