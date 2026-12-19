/**
 * @module indexer/stages/stage-helpers
 *
 * Shared low-level helpers used across indexer pipeline stages.
 */

import type { Database } from '../../db/schema.js';
import { SQLITE_PARAMETER_BATCH, uniqueIds } from '../../db/queries/helpers.js';

export { SQLITE_PARAMETER_BATCH, uniqueIds };

/** Delete rows matching `ids` in bounded SQLite parameter chunks. */
export function deleteRowsByIds(
  db: Database.Database,
  table: 'symbols_fts' | 'symbol_metrics' | 'symbol_embeddings' | 'commit_embeddings',
  idColumn: 'rowid' | 'symbol_id',
  ids: readonly number[],
  batchSize = SQLITE_PARAMETER_BATCH,
): void {
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    const batch = ids.slice(offset, offset + batchSize);
    if (batch.length === 0) continue;
    db.prepare(
      `DELETE FROM ${table} WHERE ${idColumn} IN (${batch.map(() => '?').join(', ')})`,
    ).run(...batch);
  }
}
