/**
 * @module indexer/stages/stage-helpers
 *
 * Shared low-level helpers used across indexer pipeline stages.
 */

import type { Database } from '../../db/schema.js';

export const SQLITE_PARAMETER_BATCH = 400;

/** Deduplicate and retain only positive safe integer IDs. */
export function uniqueIds(ids: readonly number[]): number[] {
  return [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
}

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

export interface FileDeleterOptions {
  /** Also mark cleared target edges as `resolution_method = 'unresolved'` and clear relationship target IDs. */
  requeueTargets?: boolean;
  /** Optional sink collecting symbol IDs deleted from the removed file. */
  staleSymbolIds?: number[];
}

/**
 * Prepare statements to delete a file row and its direct children while
 * detaching incoming references targeting that file's symbols.
 */
export function createFileDeleter(
  db: Database.Database,
  options: FileDeleterOptions = {},
): (fileId: number) => void {
  const selectSymbolsForFile = options.staleSymbolIds
    ? db.prepare('SELECT id FROM symbols WHERE file_id = ?')
    : null;
  const deleteRelationshipsForFile = db.prepare(
    'DELETE FROM symbol_relationships WHERE file_id = ?',
  );
  const deleteTypeRefsForFile = db.prepare('DELETE FROM type_refs WHERE file_id = ?');
  const clearCalleeIdsForFile = db.prepare(
    options.requeueTargets
      ? "UPDATE symbol_refs SET callee_id = NULL, resolution_method = 'unresolved' WHERE callee_id IN (SELECT id FROM symbols WHERE file_id = ?)"
      : 'UPDATE symbol_refs SET callee_id = NULL WHERE callee_id IN (SELECT id FROM symbols WHERE file_id = ?)',
  );
  const clearTypeIdsForFile = db.prepare(
    options.requeueTargets
      ? "UPDATE type_refs SET type_id = NULL, resolution_method = 'unresolved' WHERE type_id IN (SELECT id FROM symbols WHERE file_id = ?)"
      : 'UPDATE type_refs SET type_id = NULL WHERE type_id IN (SELECT id FROM symbols WHERE file_id = ?)',
  );
  const clearRelationshipTargetIdsForFile = options.requeueTargets
    ? db.prepare(
        "UPDATE symbol_relationships SET target_symbol_id = NULL, resolution_method = 'unresolved' WHERE target_symbol_id IN (SELECT id FROM symbols WHERE file_id = ?)",
      )
    : null;
  const deleteSymbolsForFile = db.prepare('DELETE FROM symbols WHERE file_id = ?');
  const deleteImportsForFile = db.prepare('DELETE FROM file_imports WHERE file_id = ?');
  const deleteFile = db.prepare('DELETE FROM files WHERE id = ?');

  return (fileId: number): void => {
    if (selectSymbolsForFile && options.staleSymbolIds) {
      const staleSymbols = selectSymbolsForFile.all(fileId) as Array<{ id: number }>;
      for (const symbol of staleSymbols) options.staleSymbolIds.push(symbol.id);
    }
    deleteRelationshipsForFile.run(fileId);
    deleteTypeRefsForFile.run(fileId);
    clearCalleeIdsForFile.run(fileId);
    clearTypeIdsForFile.run(fileId);
    clearRelationshipTargetIdsForFile?.run(fileId);
    deleteSymbolsForFile.run(fileId);
    deleteImportsForFile.run(fileId);
    deleteFile.run(fileId);
  };
}
