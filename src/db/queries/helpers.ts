/**
 * @module lore-server/db/queries/helpers
 *
 * Shared helpers used by all domain-focused query modules.
 */

import type Database from 'better-sqlite3';

/** Escape SQL LIKE wildcard characters (`%` and `_`) so they match literally. */
export function escapeLikeWildcards(value: string): string {
  return value.replace(/[%_]/g, (ch) => `\\${ch}`);
}

/** Hard ceiling applied to all result-set limits to prevent OOM on unbounded queries. */
export const MAX_RESULT_LIMIT = 10_000;

/**
 * Clamp a caller-supplied limit to the hard ceiling.
 * When no limit is given, `defaultLimit` is used (default: 1 000).
 */
export function clampLimit(limit: number | undefined, defaultLimit = 1000): number {
  if (limit === undefined) return defaultLimit;
  return Math.min(Math.max(1, limit), MAX_RESULT_LIMIT);
}

export function hasSymbolEmbeddingsTable(db: Database.Database): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = 'symbol_embeddings' LIMIT 1",
    )
    .get() as { ok: number } | undefined;
  return row?.ok === 1;
}

export function hasCommitEmbeddingsTable(db: Database.Database): boolean {
  const row = db
    .prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = 'commit_embeddings' LIMIT 1",
    )
    .get() as { ok: number } | undefined;
  return row?.ok === 1;
}
