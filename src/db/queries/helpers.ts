/**
 * @module lore-server/db/queries/helpers
 *
 * Shared helpers used by all domain-focused query modules.
 */

import type Database from 'better-sqlite3';

/** Escape SQL LIKE wildcard and escape characters so they match literally. */
export function escapeLikeWildcards(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Hard ceiling applied to all result-set limits to prevent OOM on unbounded queries. */
export const MAX_RESULT_LIMIT = 10_000;
export const SQLITE_PARAMETER_BATCH = 400;

export interface FileScope {
  branch?: string;
  language?: string;
  unit?: string;
  pathPrefix?: string;
}

export function batches<T>(items: readonly T[], size = SQLITE_PARAMETER_BATCH): T[][] {
  if (!Number.isSafeInteger(size) || size < 1) throw new Error('SQLite batch size must be a positive integer');
  const result: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) result.push(items.slice(offset, offset + size));
  return result;
}

export function uniqueIds(ids: readonly number[]): number[] {
  return [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
}

export function placeholders(items: readonly unknown[]): string {
  return items.map(() => '?').join(', ');
}

/** Build one safe predicate set for effective file aliases, without interpolating caller data. */
export function fileScope(fileAlias: string, options: FileScope = {}): { clauses: string[]; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (options.branch !== undefined) { clauses.push(`${fileAlias}.branch = ?`); params.push(options.branch); }
  if (options.language !== undefined) { clauses.push(`${fileAlias}.language = ?`); params.push(options.language); }
  if (options.unit !== undefined) {
    const unit = normalizeUnitFilter(options.unit);
    clauses.push(unitFileExistsClause(fileAlias)); params.push(unit, unit);
  }
  if (options.pathPrefix !== undefined) {
    clauses.push(`${fileAlias}.path LIKE ? ESCAPE '\\'`); params.push(`${escapeLikeWildcards(options.pathPrefix)}%`);
  }
  return { clauses, params };
}

export function appendFileScope(where: string[], params: Array<string | number>, alias: string, options: FileScope): void {
  const scope = fileScope(alias, options);
  where.push(...scope.clauses);
  params.push(...scope.params);
}

/** Scope both endpoints for directory/edge analyses; branch applies only to source. */
export function edgeFileScope(source: string, target: string, options: FileScope): { clauses: string[]; params: Array<string | number> } {
  const from = fileScope(source, { branch: options.branch, language: options.language, unit: options.unit });
  const to = fileScope(target, { language: options.language, unit: options.unit });
  return { clauses: [...from.clauses, ...to.clauses], params: [...from.params, ...to.params] };
}

/** Clamp an optional numeric value to an inclusive integer range `[min, max]`. */
export function clampInt(
  value: number | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return defaultValue;
  return Math.min(Math.max(min, Math.floor(value)), max);
}

/**
 * Clamp a caller-supplied limit to `[1, maxLimit]` (default ceiling `MAX_RESULT_LIMIT`).
 * When no limit is given, `defaultLimit` is used (default: 1 000).
 */
export function clampLimit(
  limit: number | undefined,
  defaultLimit = 1000,
  maxLimit = MAX_RESULT_LIMIT,
): number {
  return clampInt(limit, defaultLimit, 1, maxLimit);
}

/** Return true when a table or virtual table with `name` exists in `sqlite_master`. */
export function hasTable(db: Database.Database, name: string): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = ? LIMIT 1",
    )
    .get(name) as { ok: number } | undefined;
  return row?.ok === 1;
}

export function hasSymbolEmbeddingsTable(db: Database.Database): boolean {
  return hasTable(db, 'symbol_embeddings');
}

export function hasCommitEmbeddingsTable(db: Database.Database): boolean {
  return hasTable(db, 'commit_embeddings');
}

export function normalizeUnitFilter(unit: string): string {
  let normalized = unit.trim().replace(/\\/gu, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized === '' ? '.' : normalized;
}

export function unitFileExistsClause(fileAlias: string): string {
  return `EXISTS (SELECT 1 FROM effective_project_units u WHERE u.id = ${fileAlias}.unit_id AND (u.unit_key = ? OR u.root_path = ?))`;
}
