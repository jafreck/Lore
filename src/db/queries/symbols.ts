/**
 * @module lore-server/db/queries/symbols
 *
 * Symbol lookup, listing, and range resolution queries.
 */

import type Database from 'better-sqlite3';
import { escapeLikeWildcards, filesTable, symbolsTable } from './helpers.js';
import {
  nullableStorageCharacterToPresentation,
  nullableStorageLineToPresentation,
  storageLineToPresentation,
} from '../../source-coordinates.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SymbolRow {
  id: number;
  file_id: number;
  name: string;
  kind: string;
  /** 1-based inclusive source line. */
  start_line: number;
  /** 1-based UTF-16 source character, or null when unavailable. */
  start_character: number | null;
  /** 1-based inclusive source line. */
  end_line: number;
  /** 1-based UTF-16 half-open range endpoint, or null when unavailable. */
  end_character: number | null;
  /** 1-based symbol-name selection line, or null when unavailable. */
  selection_line: number | null;
  /** 1-based UTF-16 symbol-name selection character, or null when unavailable. */
  selection_character: number | null;
  signature: string | null;
  doc_comment: string | null;
  resolved_type_signature?: string | null;
  resolved_return_type?: string | null;
  definition_uri?: string | null;
  definition_path?: string | null;
  is_exported?: number | null;
  parent_symbol_id?: number | null;
  parent_name?: string | null;
  file_path?: string | null;
  file_branch?: string | null;
}

export interface SymbolRangeLookupOptions {
  path?: string;
  branch?: string;
}

export interface SymbolRangeMatch {
  symbol_id: number;
  symbol_name: string;
  symbol_kind: string;
  file_id: number;
  file_path: string;
  branch: string;
  start_line: number;
  start_character: number | null;
  end_line: number;
  end_character: number | null;
  selection_line: number | null;
  selection_character: number | null;
}

export type SymbolRangeResolution =
  | {
    outcome: 'resolved';
    match: SymbolRangeMatch;
  }
  | {
    outcome: 'missing';
    symbol: string;
    path?: string;
    branch?: string;
  }
  | {
    outcome: 'ambiguous';
    symbol: string;
    path?: string;
    branch?: string;
    candidates: SymbolRangeMatch[];
  };

export type SymbolMatchMode = 'exact' | 'prefix' | 'contains';

export interface SymbolLookupOptions {
  branch?: string;
  matchMode?: SymbolMatchMode;
  kind?: string;
  pathPrefix?: string;
  language?: string;
}

export interface ListSymbolsOptions {
  branch?: string;
  kind?: string;
  pathPrefix?: string;
  language?: string;
  /** Maximum rows to return. Defaults to `100`; pass `null` to return all matching symbols. */
  limit?: number | null;
  offset?: number;
}

export interface ExternalSymbolRow {
  id: number;
  dependency_ecosystem: string;
  source_type: string;
  source_ref: string;
  package_name: string;
  package_version: string | null;
  symbol_name: string;
  symbol_kind: string;
  signature: string;
  doc_comment: string | null;
  resolved_type_signature: string | null;
  resolved_return_type: string | null;
  definition_uri: string | null;
  definition_path: string | null;
}

// ─── Private helpers ──────────────────────────────────────────────────────────

function normalizeSymbolLookupOptions(branchOrOptions?: string | SymbolLookupOptions): SymbolLookupOptions {
  if (typeof branchOrOptions === 'string') {
    return { branch: branchOrOptions };
  }
  return branchOrOptions ?? {};
}

function buildNameMatch(name: string, mode: SymbolMatchMode): { clause: string; value: string } {
  if (mode === 'prefix') {
    return { clause: `s.name LIKE ? ESCAPE '\\' COLLATE NOCASE`, value: `${escapeLikeWildcards(name)}%` };
  }
  if (mode === 'contains') {
    return { clause: `s.name LIKE ? ESCAPE '\\' COLLATE NOCASE`, value: `%${escapeLikeWildcards(name)}%` };
  }
  return { clause: 's.name = ? COLLATE NOCASE', value: name };
}

function applySymbolFilters(where: string[], params: Array<string | number>, options: SymbolLookupOptions): void {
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
}

const EXTERNAL_SYMBOL_COLUMNS = `id, dependency_ecosystem, source_type, source_ref,
  package_name, package_version, symbol_name, symbol_kind, signature, doc_comment,
  resolved_type_signature, resolved_return_type, definition_uri, definition_path`;

export function presentSymbolRow<T extends SymbolRow>(row: T): T {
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

// ─── Public API ───────────────────────────────────────────────────────────────

/** Fetch a single symbol by primary key.  Returns `undefined` if not found. */
export function getSymbolById(db: Database.Database, id: number): SymbolRow | undefined {
  const row = db
    .prepare(
      `SELECT s.*, sp.name AS parent_name, f.path AS file_path, f.branch AS file_branch FROM ${symbolsTable(db)} s JOIN ${filesTable(db)} f ON f.id = s.file_id LEFT JOIN ${symbolsTable(db)} sp ON sp.id = s.parent_symbol_id WHERE s.id = ?`
    )
    .get(id) as SymbolRow | undefined;
  return row ? presentSymbolRow(row) : undefined;
}

/** List symbol range candidates with optional path/branch filters for disambiguation. */
export function listSymbolRangesByName(
  db: Database.Database,
  name: string,
  options: SymbolRangeLookupOptions = {},
): SymbolRangeMatch[] {
  const where = ['s.name = ? COLLATE NOCASE'];
  const params: Array<string | number> = [name];

  if (options.path !== undefined) {
    where.push('f.path = ?');
    params.push(options.path);
  }
  if (options.branch !== undefined) {
    where.push('f.branch = ?');
    params.push(options.branch);
  }

  const rows = db
    .prepare(
      `SELECT s.id AS symbol_id,
              s.name AS symbol_name,
              s.kind AS symbol_kind,
              s.file_id,
              f.path AS file_path,
              f.branch,
              s.start_line,
              s.start_character,
              s.end_line,
              s.end_character,
              s.selection_line,
              s.selection_character
         FROM ${symbolsTable(db)} s
         JOIN ${filesTable(db)} f ON f.id = s.file_id
        WHERE ${where.join(' AND ')}
        ORDER BY f.path ASC, f.branch ASC, s.start_line ASC, s.end_line ASC, s.id ASC`,
    )
    .all(...params) as SymbolRangeMatch[];
  return rows.map((row) => ({
    ...row,
    start_line: storageLineToPresentation(row.start_line),
    start_character: nullableStorageCharacterToPresentation(row.start_character),
    end_line: storageLineToPresentation(row.end_line),
    end_character: nullableStorageCharacterToPresentation(row.end_character),
    selection_line: nullableStorageLineToPresentation(row.selection_line),
    selection_character: nullableStorageCharacterToPresentation(row.selection_character),
  }));
}

/**
 * Resolve a symbol name to a concrete file and line range.
 * Returns deterministic ambiguity details instead of selecting an arbitrary match.
 */
export function resolveSymbolRangeByName(
  db: Database.Database,
  name: string,
  options: SymbolRangeLookupOptions = {},
): SymbolRangeResolution {
  const candidates = listSymbolRangesByName(db, name, options);
  if (candidates.length === 1) {
    const match = candidates[0];
    if (!match) {
      throw new Error('Expected a single symbol range candidate.');
    }
    return { outcome: 'resolved', match };
  }
  if (candidates.length === 0) {
    return {
      outcome: 'missing',
      symbol: name,
      path: options.path,
      branch: options.branch,
    };
  }
  return {
    outcome: 'ambiguous',
    symbol: name,
    path: options.path,
    branch: options.branch,
    candidates,
  };
}

/** Fetch all symbols whose name matches the given string using the requested match mode. */
export function getSymbolsByName(db: Database.Database, name: string, branch?: string): SymbolRow[];
export function getSymbolsByName(db: Database.Database, name: string, options?: SymbolLookupOptions): SymbolRow[];
export function getSymbolsByName(
  db: Database.Database,
  name: string,
  branchOrOptions?: string | SymbolLookupOptions,
): SymbolRow[] {
  const options = normalizeSymbolLookupOptions(branchOrOptions);
  const matchMode = options.matchMode ?? 'exact';
  const { clause, value } = buildNameMatch(name, matchMode);
  const where: string[] = [clause];
  const params: Array<string | number> = [value];
  applySymbolFilters(where, params, options);

  const rows = db
    .prepare(
      `SELECT s.*, sp.name AS parent_name, f.path AS file_path, f.branch AS file_branch
       FROM ${symbolsTable(db)} s
       JOIN ${filesTable(db)} f ON s.file_id = f.id
      LEFT JOIN ${symbolsTable(db)} sp ON sp.id = s.parent_symbol_id
       WHERE ${where.join(' AND ')}`,
    )
    .all(...params) as SymbolRow[];
  return rows.map(presentSymbolRow);
}

/** Return symbols with optional filters and pagination controls. */
export function listSymbols(db: Database.Database, limit?: number, branch?: string): SymbolRow[];
export function listSymbols(db: Database.Database, options?: ListSymbolsOptions): SymbolRow[];
export function listSymbols(
  db: Database.Database,
  limitOrOptions: number | ListSymbolsOptions = 100,
  branch?: string,
): SymbolRow[] {
  const options: ListSymbolsOptions = typeof limitOrOptions === 'number'
    ? { limit: limitOrOptions, branch }
    : (limitOrOptions ?? {});
  const where: string[] = [];
  const params: Array<string | number> = [];
  applySymbolFilters(where, params, options);
  const limit = options.limit === undefined ? 100 : options.limit;
  const offset = options.offset ?? 0;
  let paginationClause = '';
  if (limit === null) {
    if (offset > 0) {
      paginationClause = 'LIMIT -1 OFFSET ?';
      params.push(offset);
    }
  } else {
    paginationClause = 'LIMIT ? OFFSET ?';
    params.push(limit, offset);
  }

  const rows = db
    .prepare(
      `SELECT s.*, sp.name AS parent_name, f.path AS file_path, f.branch AS file_branch
       FROM ${symbolsTable(db)} s
       JOIN ${filesTable(db)} f ON s.file_id = f.id
      LEFT JOIN ${symbolsTable(db)} sp ON sp.id = s.parent_symbol_id
       ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY f.path ASC, f.branch ASC, s.name COLLATE NOCASE ASC, s.kind ASC, s.start_line ASC, s.end_line ASC, s.id ASC
       ${paginationClause}`,
    )
    .all(...params) as SymbolRow[];
  return rows.map(presentSymbolRow);
}

/** Fetch external symbols whose exported name exactly matches (case-insensitive). */
export function getExternalSymbolsByName(
  db: Database.Database,
  name: string,
): ExternalSymbolRow[] {
  return db
    .prepare(
      `SELECT ${EXTERNAL_SYMBOL_COLUMNS}
         FROM external_symbols
         WHERE symbol_name = ? COLLATE NOCASE
         ORDER BY dependency_ecosystem ASC, package_name ASC, package_version ASC, symbol_kind ASC, signature ASC`,
    )
    .all(name) as ExternalSymbolRow[];
}

/** Fetch external symbols whose exported name contains the query fragment. */
export function searchExternalSymbolsByName(
  db: Database.Database,
  nameQuery: string,
  limit = 100,
): ExternalSymbolRow[] {
  return db
    .prepare(
      `SELECT ${EXTERNAL_SYMBOL_COLUMNS}
         FROM external_symbols
         WHERE symbol_name LIKE ? ESCAPE '\\' COLLATE NOCASE
         ORDER BY dependency_ecosystem ASC, package_name ASC, package_version ASC, symbol_kind ASC, signature ASC
         LIMIT ?`,
    )
    .all(`%${escapeLikeWildcards(nameQuery)}%`, limit) as ExternalSymbolRow[];
}
