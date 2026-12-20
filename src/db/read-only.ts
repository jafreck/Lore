/**
 * @module lore-server/db
 *
 * Read-only SQLite connection wrapper and freshness metadata for Lore consumers.
 * Query functions live in domain-focused modules under `./queries/`.
 */

import Database from 'better-sqlite3';
import { createRequire } from 'node:module';
import { assertLoreSchemaCompatible } from './schema-info.js';
import { readOverlayStructuralGaps } from './queries/files.js';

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
  /** 'baseline' = no dirty selectors, including empty state.
      'mixed'    = some files use overlay data. */
  source: 'baseline' | 'mixed';
  /** Seconds since the baseline was last rebuilt. */
  baseline_age_s: number;
  /** Number of dirty files in the index. */
  dirty_file_count: number;
  /** Effective overlay snapshots that have no structural symbols. */
  overlay_symbol_less_files: number;
  /** Bounded sample of symbol-less overlay paths; not deletion selectors. */
  overlay_symbol_less_paths: string[];
}

/**
 * Compute legacy freshness metadata for the database, or just one branch.
 * The global default remains an aggregate across all branches.
 */
export function getFreshness(db: Database.Database, branch?: string): FreshnessInfo {
  const dirtyRow = db.prepare(
    `SELECT COUNT(*) AS cnt FROM dirty_files${branch !== undefined ? ' WHERE branch = ?' : ''}`,
  ).get(...(branch !== undefined ? [branch] : [])) as { cnt: number } | undefined;
  const dirtyCount = dirtyRow?.cnt ?? 0;

  const baselineRow = db.prepare(
    `SELECT MAX(indexed_at) AS latest FROM effective_files WHERE layer = 'baseline'
     ${branch !== undefined ? 'AND branch = ?' : ''}`,
  ).get(...(branch !== undefined ? [branch] : [])) as { latest: number | null } | undefined;
  const baselineAgeS = baselineRow?.latest
    ? Math.max(0, Math.floor(Date.now() / 1000) - baselineRow.latest)
    : 0;

  const source: FreshnessInfo['source'] = dirtyCount === 0 ? 'baseline' : 'mixed';
  const gaps = readOverlayStructuralGaps(db, branch);
  return {
    source,
    baseline_age_s: baselineAgeS,
    dirty_file_count: dirtyCount,
    overlay_symbol_less_files: gaps.total,
    overlay_symbol_less_paths: gaps.paths,
  };
}
