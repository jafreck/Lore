/**
 * @module lore-server/db
 *
 * Read-only SQLite connection wrapper and freshness metadata for Lore consumers.
 * Query functions live in domain-focused modules under `./queries/`.
 */

import Database from 'better-sqlite3';
import { createRequire } from 'node:module';
import { assertLoreSchemaCompatible } from './schema-info.js';

const esmRequire = createRequire(import.meta.url);

// Re-export the Database type so callers don't need to import better-sqlite3 directly.
export type { Database };

// ─── Connection helpers ───────────────────────────────────────────────────────

export interface OpenReadOnlyOptions {
  /** Allow schema inspection of an incompatible database without accepting it for queries. */
  allowIncompatibleSchema?: boolean;
  /** Consumer name included in compatibility errors. */
  consumer?: string;
}

/**
 * Opens the knowledge-base database at `path` in read-only mode and rejects an
 * incompatible schema before returning it to a query consumer.
 */
export function openReadOnly(
  path: string,
  options: OpenReadOnlyOptions = {},
): Database.Database {
  const db = new Database(path, { readonly: true });
  try {
    if (!options.allowIncompatibleSchema) {
      assertLoreSchemaCompatible(db, options.consumer ?? 'Lore read-only consumer');
    }
    db.pragma('foreign_keys = ON');

    // Load sqlite-vec extension so vec0 virtual tables (symbol_embeddings) can
    // be queried for semantic / fused search.
    try {
      const sqliteVec = esmRequire('sqlite-vec') as { load(db: Database.Database): void };
      sqliteVec.load(db);
    } catch {
      // sqlite-vec not available — vec0 tables won't be queryable.
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// ─── Freshness metadata ───────────────────────────────────────────────────────

/** Freshness info describing the data source for a query result. */
export interface FreshnessInfo {
  /** 'baseline' = all data from last full SCIP build.
      'mixed'    = some files use overlay data. */
  source: 'baseline' | 'mixed';
  /** Seconds since the baseline was last rebuilt. */
  baseline_age_s: number;
  /** Number of dirty files in the index. */
  dirty_file_count: number;
}

/**
 * Compute freshness metadata for the current database state.
 * Call this to include with MCP tool responses.
 */
export function getFreshness(db: Database.Database): FreshnessInfo {
  let dirtyCount = 0;
  try {
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM dirty_files').get() as { cnt: number } | undefined;
    dirtyCount = row?.cnt ?? 0;
  } catch (e: unknown) {
    // dirty_files table may not exist in old databases
    if (e instanceof Error && e.message.includes('no such table')) {
      dirtyCount = 0;
    } else {
      throw e;
    }
  }

  let baselineAgeS = 0;
  try {
    const row = db.prepare(
      "SELECT MAX(indexed_at) AS latest FROM effective_files WHERE layer = 'baseline'",
    ).get() as { latest: number | null } | undefined;
    if (row?.latest) {
      baselineAgeS = Math.max(0, Math.floor(Date.now() / 1000) - row.latest);
    }
  } catch (e: unknown) {
    // layer column may not exist in old databases
    if (e instanceof Error && (e.message.includes('no such table') || e.message.includes('no such column'))) {
      baselineAgeS = 0;
    } else {
      throw e;
    }
  }

  const source: FreshnessInfo['source'] = dirtyCount === 0 ? 'baseline' : 'mixed';
  return { source, baseline_age_s: baselineAgeS, dirty_file_count: dirtyCount };
}
