/**
 * Keep the FTS5 symbol index synchronized with the effective symbol layer.
 *
 * Baseline builds rebuild the derived index in one bulk pass. Overlay updates
 * delete only symbols made ineffective by the update and replace rows for the
 * changed files, leaving every unrelated FTS row untouched.
 */

import type { Database } from '../../db/schema.js';
import type { BaselineDerivedInput, OverlayDerivedInput } from '../../services/contracts.js';
import {
  SQLITE_PARAMETER_BATCH,
  uniqueIds,
} from '../../db/queries/helpers.js';
import { deleteRowsByIds, type DerivedInvalidation } from './types.js';

interface FtsSourceRow {
  id: number;
  name: string;
  kind: string;
  signature: string | null;
  doc_comment: string | null;
  resolved_type_signature: string | null;
  resolved_return_type: string | null;
}

/**
 * Split camelCase, PascalCase, snake_case, kebab-case, and qualified identifiers
 * into space-separated searchable tokens so natural-language and partial-word
 * FTS5 queries match code identifiers cleanly.
 */
export function splitIdentifierTokens(text: string): string {
  if (!text) return '';
  const expanded = text
    // Split acronyms followed by PascalCase word: HTTPServer -> HTTP Server
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    // Split camelCase boundary: parseConfig -> parse Config
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    // Split underscores, hyphens, dots, slashes, and colons
    .replace(/[_\-./:]+/gu, ' ');

  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of expanded.split(/\s+/u)) {
    const clean = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/gu, '');
    if (clean.length < 2) continue;
    const lower = clean.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      tokens.push(clean);
    }
  }
  return tokens.join(' ');
}

function buildFtsSignatureText(row: FtsSourceRow): string {
  const parts = [
    row.resolved_type_signature ?? '',
    row.resolved_return_type ?? '',
    row.signature ?? '',
    row.doc_comment ?? '',
    row.name,
    splitIdentifierTokens(row.name),
  ].filter((part) => part.length > 0);
  return parts.join('\n');
}

export function rebuildFts(db: Database.Database, input: BaselineDerivedInput): void {
  const rows = db
    .prepare(
      `SELECT s.id, s.name, s.kind, s.signature, s.doc_comment,
              s.resolved_type_signature, s.resolved_return_type
         FROM symbols s
         JOIN files f ON f.id = s.file_id
        WHERE f.branch = ? AND f.layer = 'baseline' AND f.generation = ?
        ORDER BY s.id`,
    )
    .all(input.branch, input.generation) as FtsSourceRow[];

  // Candidate baseline symbol IDs are globally unique. Insert/replace their
  // rows without deleting the active generation, which remains queryable by
  // concurrent readers until the promotion pointer changes.
  const insert = db.prepare(
    'INSERT OR REPLACE INTO symbols_fts(rowid, name, signature, kind) VALUES (?, ?, ?, ?)',
  );
  for (const [index, row] of rows.entries()) {
    if ((index & 255) === 0) input.control.checkpoint();
    insert.run(row.id, row.name, buildFtsSignatureText(row), row.kind);
  }
}

export function refreshOverlayFts(
  db: Database.Database,
  input: OverlayDerivedInput,
  invalidation: DerivedInvalidation,
): void {
  const staleIds = invalidation.staleSymbolIds;
  const changedPaths = invalidation.changedPaths;
  const rows: FtsSourceRow[] = [];

  for (let offset = 0; offset < changedPaths.length; offset += SQLITE_PARAMETER_BATCH) {
    input.control.checkpoint();
    const batch = changedPaths.slice(offset, offset + SQLITE_PARAMETER_BATCH);
    const placeholders = batch.map(() => '?').join(', ');
    rows.push(...db.prepare(
      `SELECT s.id,
              s.name,
              s.kind,
              s.signature,
              s.doc_comment,
              s.resolved_type_signature,
              s.resolved_return_type
         FROM effective_symbols s
         JOIN effective_files f ON f.id = s.file_id
        WHERE f.branch = ? AND f.path IN (${placeholders})
        ORDER BY s.id`,
    ).all(input.branch, ...batch) as FtsSourceRow[]);
  }

  const currentIds = uniqueIds(rows.map((row) => row.id));
  deleteFtsRows(db, staleIds);
  // Existing IDs can be enriched in place, so replace their searchable text
  // even when they were not in the stale-ID set.
  deleteFtsRows(db, currentIds);
  const insert = db.prepare(
    'INSERT INTO symbols_fts(rowid, name, signature, kind) VALUES (?, ?, ?, ?)',
  );
  for (const row of rows) insert.run(row.id, row.name, buildFtsSignatureText(row), row.kind);
}

export function deleteFtsRows(db: Database.Database, ids: readonly number[]): void {
  deleteRowsByIds(db, 'symbols_fts', 'rowid', ids);
}
