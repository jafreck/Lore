/**
 * @module indexer/derived-indexes/reverse-deps
 *
 * Build/update the `reverse_deps` table from resolved
 * imports and symbol refs.  Maps "file X is depended on by files Y, Z"
 * for impact-set computation during overlay updates.
 */

import type { Database } from '../../db/schema.js';
import type { BaselineDerivedInput, OverlayDerivedInput } from '../../services/contracts.js';
import type { DerivedInvalidation } from './types.js';

export function rebuildReverseDeps(db: Database.Database, input: BaselineDerivedInput): void {
  // Hidden baseline generations use distinct file IDs, so their derived rows
  // can coexist with the active generation until post-promotion cleanup.
  db.prepare(`
    INSERT OR IGNORE INTO reverse_deps (file_id, dependent_id, dep_kind)
    SELECT fi.resolved_id, fi.file_id, 'import'
    FROM file_imports fi
    JOIN files source ON source.id = fi.file_id
    JOIN files target ON target.id = fi.resolved_id
    WHERE fi.resolved_id IS NOT NULL
      AND source.branch = ? AND source.layer = 'baseline' AND source.generation = ?
      AND target.branch = source.branch AND target.layer = 'baseline' AND target.generation = source.generation
  `).run(input.branch, input.generation);
  db.prepare(`
    INSERT OR IGNORE INTO reverse_deps (file_id, dependent_id, dep_kind)
    SELECT s_callee.file_id, sr.file_id, 'ref'
    FROM symbol_refs sr
    JOIN files source ON source.id = sr.file_id
    JOIN symbols s_callee ON s_callee.id = sr.callee_id
    JOIN files target ON target.id = s_callee.file_id
    WHERE sr.callee_id IS NOT NULL
      AND sr.file_id IS NOT NULL
      AND sr.file_id != s_callee.file_id
      AND source.branch = ? AND source.layer = 'baseline' AND source.generation = ?
      AND target.branch = source.branch AND target.layer = 'baseline' AND target.generation = source.generation
  `).run(input.branch, input.generation);
}

export function refreshOverlayReverseDeps(
  db: Database.Database,
  input: OverlayDerivedInput,
  invalidation: DerivedInvalidation,
): void {
  const changedFiles = invalidation.affectedPaths;
  if (changedFiles.length === 0) return;

  const staleFileIds = new Set<number>();
  const effectiveFileIds = new Set<number>();
  const getRawFileIds = db.prepare('SELECT id FROM files WHERE path = ? AND branch = ?');
  const getEffectiveFileId = db.prepare('SELECT id FROM effective_files WHERE path = ? AND branch = ?');
  for (const [index, path] of changedFiles.entries()) {
    if ((index & 255) === 0) input.control.checkpoint();
    const rows = getRawFileIds.all(path, input.branch) as Array<{ id: number }>;
    for (const row of rows) staleFileIds.add(row.id);
    const effective = getEffectiveFileId.get(path, input.branch) as { id: number } | undefined;
    if (effective) effectiveFileIds.add(effective.id);
  }
  if (staleFileIds.size === 0) return;

  const deleteByFile = db.prepare('DELETE FROM reverse_deps WHERE file_id = ?');
  const deleteByDependent = db.prepare('DELETE FROM reverse_deps WHERE dependent_id = ?');
  for (const fid of staleFileIds) {
    deleteByFile.run(fid);
    deleteByDependent.run(fid);
  }

  const insertFromImports = db.prepare(`
    INSERT OR IGNORE INTO reverse_deps (file_id, dependent_id, dep_kind)
    SELECT fi.resolved_id, fi.file_id, 'import'
    FROM effective_file_imports fi
    JOIN effective_files target ON target.id = fi.resolved_id
    WHERE fi.resolved_id IS NOT NULL AND fi.file_id = ?
  `);
  const insertFromRefs = db.prepare(`
    INSERT OR IGNORE INTO reverse_deps (file_id, dependent_id, dep_kind)
    SELECT s_callee.file_id, sr.file_id, 'ref'
    FROM effective_symbol_refs sr
    JOIN effective_symbols s_callee ON s_callee.id = sr.callee_id
    WHERE sr.callee_id IS NOT NULL AND sr.file_id = ? AND sr.file_id != s_callee.file_id
  `);

  // Reinsert inbound edges from unchanged files and outbound edges from changed files.
  const insertInboundImports = db.prepare(`
    INSERT OR IGNORE INTO reverse_deps (file_id, dependent_id, dep_kind)
    SELECT fi.resolved_id, fi.file_id, 'import'
    FROM effective_file_imports fi
    JOIN effective_files target ON target.id = fi.resolved_id
    WHERE fi.resolved_id IS NOT NULL AND fi.resolved_id = ?
  `);
  const insertInboundRefs = db.prepare(`
    INSERT OR IGNORE INTO reverse_deps (file_id, dependent_id, dep_kind)
    SELECT s_callee.file_id, sr.file_id, 'ref'
    FROM effective_symbol_refs sr
    JOIN effective_symbols s_callee ON s_callee.id = sr.callee_id
    WHERE sr.callee_id IS NOT NULL AND s_callee.file_id = ? AND sr.file_id != s_callee.file_id
  `);

  for (const fid of effectiveFileIds) {
    insertFromImports.run(fid);
    insertFromRefs.run(fid);
    insertInboundImports.run(fid);
    insertInboundRefs.run(fid);
  }
}

export function cleanupReverseDeps(db: Database.Database, fileIds: readonly number[]): void {
  const deleteByFile = db.prepare('DELETE FROM reverse_deps WHERE file_id = ?');
  const deleteByDependent = db.prepare('DELETE FROM reverse_deps WHERE dependent_id = ?');
  for (const id of fileIds) {
    deleteByFile.run(id);
    deleteByDependent.run(id);
  }
}
