/**
 * Keep the FTS5 symbol index synchronized with the effective symbol layer.
 *
 * Baseline builds rebuild the derived index in one bulk pass. Overlay updates
 * delete only symbols made ineffective by the update and replace rows for the
 * changed files, leaving every unrelated FTS row untouched.
 */

import type { Database } from '../../db/schema.js';
import type { PipelineContext, PipelineStage } from '../pipeline.js';

interface FtsSourceRow {
  id: number;
  name: string;
  kind: string;
  signature: string | null;
  doc_comment: string | null;
  resolved_type_signature: string | null;
  resolved_return_type: string | null;
}

const SQLITE_PARAMETER_BATCH = 400;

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

export class FtsRefreshStage implements PipelineStage {
  readonly name = 'fts-refresh';

  async execute(context: PipelineContext, mode: 'build' | 'update'): Promise<void> {
    if (mode === 'build' || context.layer === 'baseline') {
      rebuildFts(context.db);
      return;
    }
    refreshOverlayFts(context);
  }
}

function rebuildFts(db: Database.Database): void {
  const rows = db
    .prepare(
      `SELECT s.id, s.name, s.kind, s.signature, s.doc_comment,
              s.resolved_type_signature, s.resolved_return_type
         FROM effective_symbols s
        ORDER BY s.id`,
    )
    .all() as FtsSourceRow[];

  db.transaction(() => {
    // Candidate baseline symbol IDs are globally unique. Insert/replace their
    // rows without deleting the active generation, which remains queryable by
    // concurrent readers until the promotion pointer changes.
    const insert = db.prepare(
      'INSERT INTO symbols_fts(rowid, name, signature, kind) VALUES (?, ?, ?, ?)',
    );
    for (const row of rows) {
      insert.run(row.id, row.name, buildFtsSignatureText(row), row.kind);
    }
  })();
}

function refreshOverlayFts(context: PipelineContext): void {
  const staleIds = uniqueIds(context.staleSymbolIds);
  const changedPaths = [...new Set(context.changedSourcePaths)];
  const rows: FtsSourceRow[] = [];

  for (let offset = 0; offset < changedPaths.length; offset += SQLITE_PARAMETER_BATCH) {
    const batch = changedPaths.slice(offset, offset + SQLITE_PARAMETER_BATCH);
    const placeholders = batch.map(() => '?').join(', ');
    rows.push(...context.db.prepare(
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
    ).all(context.branch, ...batch) as FtsSourceRow[]);
  }

  const currentIds = uniqueIds(rows.map((row) => row.id));
  context.db.transaction(() => {
    deleteFtsRows(context.db, staleIds);
    // Existing IDs can be enriched in place, so replace their searchable text
    // even when they were not in the stale-ID set.
    deleteFtsRows(context.db, currentIds);
    const insert = context.db.prepare(
      'INSERT INTO symbols_fts(rowid, name, signature, kind) VALUES (?, ?, ?, ?)',
    );
    for (const row of rows) insert.run(row.id, row.name, buildFtsSignatureText(row), row.kind);
  })();
}

function deleteFtsRows(db: Database.Database, ids: readonly number[]): void {
  for (let offset = 0; offset < ids.length; offset += SQLITE_PARAMETER_BATCH) {
    const batch = ids.slice(offset, offset + SQLITE_PARAMETER_BATCH);
    db.prepare(
      `DELETE FROM symbols_fts WHERE rowid IN (${batch.map(() => '?').join(', ')})`,
    ).run(...batch);
  }
}

function uniqueIds(ids: readonly number[]): number[] {
  return [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
}
