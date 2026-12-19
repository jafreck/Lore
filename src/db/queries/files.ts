/**
 * @module lore-server/db/queries/files
 *
 * File lookup and listing queries.
 */

import type Database from 'better-sqlite3';
import { appendFileScope, clampLimit, escapeLikeWildcards, fileScope, MAX_RESULT_LIMIT, type FileScope } from './helpers.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface FileRow {
  id: number;
  path: string;
  branch: string;
  language: string;
  size_bytes: number;
  last_hash: string | null;
  indexed_at: number;
}

export interface OverlayStructuralGaps {
  total: number;
  paths: string[];
}

/** Count overlay snapshots without symbols; deletion selectors are not snapshots. */
export function readOverlayStructuralGaps(
  db: Database.Database,
  branch?: string,
  sampleLimit = 10,
): OverlayStructuralGaps {
  const where = `f.layer = 'overlay'${branch !== undefined ? ' AND f.branch = ?' : ''}
    AND NOT EXISTS (SELECT 1 FROM effective_symbols s WHERE s.file_id = f.id)`;
  const params = branch !== undefined ? [branch] : [];
  const total = (db.prepare(`SELECT COUNT(*) AS count FROM effective_files f WHERE ${where}`)
    .get(...params) as { count: number }).count;
  if (sampleLimit <= 0) return { total, paths: [] };
  const rows = db.prepare(
    `SELECT f.path FROM effective_files f WHERE ${where} ORDER BY f.path LIMIT ?`,
  ).all(...params, clampLimit(sampleLimit, 10, 100)) as Array<{ path: string }>;
  return { total, paths: rows.map((row) => row.path) };
}

// ─── Private helpers ──────────────────────────────────────────────────────────

function branchCondition(branch: string | undefined): { clause: string; params: string[] } {
  return branch !== undefined
    ? { clause: 'branch = ?', params: [branch] }
    : { clause: '', params: [] };
}

function combineWhere(...clauses: string[]): string {
  const active = clauses.filter(Boolean);
  return active.length > 0 ? `WHERE ${active.join(' AND ')}` : '';
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Fetch a single file row by primary key. */
export function getFileById(db: Database.Database, id: number, branch?: string): FileRow | undefined {
  const b = branchCondition(branch);
  return db
    .prepare(`SELECT * FROM effective_files ${combineWhere('id = ?', b.clause)}`)
    .get(id, ...b.params) as FileRow | undefined;
}

/** Fetch a single file row by its path. */
export function getFileByPath(db: Database.Database, path: string, branch?: string): FileRow | undefined {
  const b = branchCondition(branch);
  const orderBy = branch !== undefined ? '' : ' ORDER BY indexed_at DESC, id DESC';
  return db
    .prepare(`SELECT * FROM effective_files ${combineWhere('path = ?', b.clause)}${orderBy} LIMIT 1`)
    .get(path, ...b.params) as FileRow | undefined;
}

/**
 * Return all indexed files, optionally filtered and paginated.
 *
 * A hard cap of {@link MAX_RESULT_LIMIT} is applied even when no explicit
 * `limit` is passed, using a default of 1 000 rows to prevent unbounded
 * result sets from consuming excessive memory.  Pass an explicit `limit`
 * to retrieve a different number of rows (still subject to the hard cap).
 */
export function listFiles(db: Database.Database, limit?: number, branch?: string): FileRow[] {
  const b = branchCondition(branch);
  return db
    .prepare(`SELECT * FROM effective_files ${combineWhere(b.clause)} LIMIT ?`)
    .all(...b.params, clampLimit(limit)) as FileRow[];
}

export function listFilesByScope(
  db: Database.Database,
  options: FileScope & { limit?: number; offset?: number; cap?: boolean } = {},
): FileRow[] {
  const limit = options.limit === undefined ? 1000 : Math.floor(options.limit);
  const offset = Math.max(0, options.offset ?? 0);
  const cap = options.cap ?? true;
  if (limit === 0 || (cap && limit < 0)) return [];
  const where: string[] = [];
  const params: Array<string | number> = [];
  appendFileScope(where, params, 'f', options);
  return db.prepare(
    `SELECT f.id, f.path, f.branch, f.language, f.size_bytes, f.last_hash, f.indexed_at
       FROM effective_files f ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY f.path, f.branch LIMIT ? OFFSET ?`,
  ).all(...params, cap ? clampLimit(Math.min(limit, MAX_RESULT_LIMIT)) : limit, offset) as FileRow[];
}

/** Apply catalog scope, including a path prefix, to one effective file. */
export function fileMatchesScope(db: Database.Database, id: number, scope: FileScope): boolean {
  const file = getFileById(db, id, scope.branch);
  if (!file || (scope.language !== undefined && file.language !== scope.language)) return false;
  if (scope.unit !== undefined && !fileMatchesUnit(db, file.id, scope.unit)) return false;
  if (scope.pathPrefix !== undefined && !file.path.startsWith(scope.pathPrefix)) return false;
  return true;
}

/** True when an effective file belongs to a logical project unit. */
export function fileMatchesUnit(db: Database.Database, fileId: number, unit: string): boolean {
  const scope = fileScope('f', { unit });
  return Boolean(db.prepare(
    `SELECT 1 FROM effective_files f WHERE f.id = ? AND ${scope.clauses.join(' AND ')}`,
  ).get(fileId, ...scope.params));
}

/** Return up to `limit` indexed file paths, optionally scoped to `branch`. */
export function listSampleFilePaths(db: Database.Database, branch?: string, limit = 500): string[] {
  const b = branchCondition(branch);
  const rows = db
    .prepare(`SELECT path FROM effective_files ${combineWhere(b.clause)} LIMIT ?`)
    .all(...b.params, limit) as Array<{ path: string }>;
  return rows.map((row) => row.path);
}

/** Return the single file matching `/<suffix>` when unambiguous, else `undefined`. */
export function findUniqueFileByPathSuffix(
  db: Database.Database,
  normalizedRelativePath: string,
  branch?: string,
): FileRow | undefined {
  const b = branchCondition(branch);
  const matches = db
    .prepare(
      `SELECT * FROM effective_files
       ${combineWhere(b.clause, `path LIKE ? ESCAPE '\\'`)}
       ORDER BY indexed_at DESC, id DESC
       LIMIT 2`,
    )
    .all(...b.params, `%/${escapeLikeWildcards(normalizedRelativePath)}`) as FileRow[];
  return matches.length === 1 ? matches[0] : undefined;
}

/** Return true if any indexed file path starts with `prefix`. */
export function hasFileMatchingPathPrefix(
  db: Database.Database,
  prefix: string,
  branch?: string,
): boolean {
  const b = branchCondition(branch);
  const hit = db
    .prepare(
      `SELECT 1 AS ok FROM effective_files
       ${combineWhere(b.clause, `path LIKE ? ESCAPE '\\'`)}
       LIMIT 1`,
    )
    .get(...b.params, `${escapeLikeWildcards(prefix)}%`) as { ok: number } | undefined;
  return hit?.ok === 1;
}

/** Return indexed files matching an exact path or directory prefix. */
export function listFilesByPathPrefix(
  db: Database.Database,
  pathPrefix: string,
  branch?: string,
  limit = 1000,
): FileRow[] {
  const trimmed = pathPrefix.trim();
  if (!trimmed) return [];
  const normalized = trimmed.endsWith('/') && trimmed.length > 1 ? trimmed.slice(0, -1) : trimmed;
  const likePattern = normalized === '/' ? '/%' : `${escapeLikeWildcards(normalized)}/%`;
  const b = branchCondition(branch);
  return db
    .prepare(
      `SELECT * FROM effective_files
       ${combineWhere(b.clause, `(path = ? OR path LIKE ? ESCAPE '\\')`)}
       ORDER BY path ASC, branch ASC
       LIMIT ?`,
    )
    .all(...b.params, normalized, likePattern, limit) as FileRow[];
}
