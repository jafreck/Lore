import type Database from 'better-sqlite3';
import { toIndexedPathPrefix } from '../../paths.js';
import { fileMatchesUnit, getFileById, listFilesByScope, type FileRow } from './files.js';
import { appendFileScope } from './helpers.js';

export interface CatalogFileScope {
  branch?: string;
  language?: string;
  unit?: string;
  pathPrefix?: string;
}

export function catalogFileMatchesScope(db: Database.Database, id: number, scope: CatalogFileScope): boolean {
  const file = getFileById(db, id, scope.branch);
  if (!file || (scope.language !== undefined && file.language !== scope.language)) return false;
  if (scope.unit !== undefined && !fileMatchesUnit(db, file.id, scope.unit)) return false;
  if (scope.pathPrefix !== undefined) {
    const prefix = toIndexedPathPrefix(db, scope.pathPrefix, scope.branch);
    if (prefix && !file.path.startsWith(prefix)) return false;
  }
  return true;
}

export function listCatalogFiles(
  db: Database.Database,
  options: CatalogFileScope & { limit?: number; offset?: number } = {},
  cap = true,
): FileRow[] {
  const limit = options.limit === undefined ? 1000 : Math.floor(options.limit);
  const offset = Math.max(0, options.offset ?? 0);
  if (limit === 0 || (cap && limit < 0)) return [];
  const scope = {
    branch: options.branch,
    language: options.language,
    unit: options.unit,
    pathPrefix: toIndexedPathPrefix(db, options.pathPrefix, options.branch),
  };
  if (cap) return listFilesByScope(db, { ...scope, limit: Math.min(Math.max(0, limit), 10_000), offset });
  if (limit <= 10_000 && limit >= 0) return listFilesByScope(db, { ...scope, limit, offset });

  const where: string[] = [];
  const params: Array<string | number> = [];
  appendFileScope(where, params, 'f', scope);
  return db.prepare(
    `SELECT f.id, f.path, f.branch, f.language, f.size_bytes, f.last_hash, f.indexed_at
       FROM effective_files f ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY f.path, f.branch LIMIT ? OFFSET ?`,
  ).all(...params, limit, offset) as FileRow[];
}
