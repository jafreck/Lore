/**
 * @module query/selector
 *
 * Path normalization, deterministic symbol resolution with structured
 * disambiguation, and SQLite row mappers.
 */

import * as fs from 'node:fs';
import { isAbsolute, posix, relative, sep } from 'node:path';
import type { Database } from '../db/schema.js';
import {
  AmbiguousSymbolError,
  FileNotFoundError,
  SymbolNotFoundError,
  type EdgeKind,
  type EdgeRecord,
  type FileImportRecord,
  type FileRecord,
  type SymbolCandidate,
  type SymbolKind,
  type SymbolRecord,
  type SymbolRef,
  type UnitRecord,
  type UnitStatus,
} from '../types.js';

export interface DbSymbolRow {
  id: string;
  scip_id: string;
  file_path: string;
  name: string;
  qualified_name: string;
  kind: string;
  parent_id: string | null;
  start_line: number;
  start_col: number;
  end_line: number;
  end_col: number;
  selection_line: number;
  selection_col: number;
  signature: string | null;
  documentation: string | null;
  is_exported: number;
}

export interface DbFileRow {
  path: string;
  language: string;
  unit_id: string | null;
  hash: string;
  size_bytes: number;
  line_count: number;
  source?: string;
  scip_indexed: number;
}

export interface DbUnitRow {
  id: string;
  root_path: string;
  ecosystem: string;
  manifest_path: string | null;
  manifest_hash: string | null;
  indexer: string | null;
  status: string;
  error: string | null;
}

export interface DbEdgeJoinRow {
  kind: string;
  source_id: string | null;
  source_name: string | null;
  source_file: string;
  target_id: string;
  target_name: string;
  target_file: string | null;
  target_scip_id: string | null;
  target_is_external: number;
  line: number | null;
  col: number | null;
  roles: number;
}

export interface DbImportRow {
  source_file: string;
  target_file: string | null;
  raw_specifier: string;
  external_package: string | null;
  line: number | null;
}

export function mapSymbol(row: DbSymbolRow): SymbolRecord {
  return {
    id: row.id,
    scipId: row.scip_id,
    filePath: row.file_path,
    name: row.name,
    qualifiedName: row.qualified_name,
    kind: row.kind as SymbolKind,
    parentId: row.parent_id,
    startLine: row.start_line,
    startCol: row.start_col,
    endLine: row.end_line,
    endCol: row.end_col,
    selectionLine: row.selection_line,
    selectionCol: row.selection_col,
    signature: row.signature,
    documentation: row.documentation,
    isExported: row.is_exported === 1,
  };
}

export function toCandidate(sym: Pick<SymbolRecord, 'id' | 'name' | 'qualifiedName' | 'kind' | 'filePath' | 'selectionLine'>): SymbolCandidate {
  return {
    id: sym.id,
    name: sym.name,
    qualifiedName: sym.qualifiedName,
    kind: sym.kind,
    filePath: sym.filePath,
    line: sym.selectionLine,
  };
}

export function mapFile(row: DbFileRow): FileRecord {
  return {
    path: row.path,
    language: row.language,
    unitId: row.unit_id,
    hash: row.hash,
    sizeBytes: row.size_bytes,
    lineCount: row.line_count,
    scipIndexed: row.scip_indexed === 1,
  };
}

export function mapUnit(row: DbUnitRow): UnitRecord {
  return {
    id: row.id,
    rootPath: row.root_path,
    ecosystem: row.ecosystem,
    manifestPath: row.manifest_path,
    manifestHash: row.manifest_hash ?? null,
    indexer: row.indexer,
    status: row.status as UnitStatus,
    error: row.error,
  };
}

export function mapEdge(row: DbEdgeJoinRow, hop?: number): EdgeRecord {
  return {
    kind: row.kind as EdgeKind,
    sourceId: row.source_id,
    sourceName: row.source_name,
    sourceFile: row.source_file,
    targetId: row.target_id,
    targetName: row.target_name,
    targetFile: row.target_file,
    targetScipId: row.target_scip_id,
    targetIsExternal: row.target_is_external === 1,
    line: row.line,
    col: row.col,
    roles: row.roles,
    ...(hop !== undefined ? { hop } : {}),
  };
}

export function mapImport(row: DbImportRow): FileImportRecord {
  return {
    sourceFile: row.source_file,
    targetFile: row.target_file,
    rawSpecifier: row.raw_specifier,
    externalPackage: row.external_package,
    line: row.line,
  };
}

/**
 * Normalize a caller-supplied path (repo-relative or absolute) to a canonical
 * repo-relative POSIX path matching `files.path`.
 */
export function normalizeQueryPath(inputPath: string, rootDir: string | null): string {
  const trimmed = inputPath.trim();
  if (!trimmed) return '';
  if (isAbsolute(trimmed) && rootDir) {
    let baseRoot = rootDir;
    let candidate = trimmed;
    try {
      candidate = fs.realpathSync(trimmed);
      try { baseRoot = fs.realpathSync(rootDir); } catch { /* use lexical rootDir */ }
    } catch { /* use lexical */ }
    const rel = relative(baseRoot, candidate);
    if (rel === '') return '';
    if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      return rel.split(sep).join('/');
    }
  }
  const normalized = posix.normalize(trimmed.replace(/\\/gu, '/')).replace(/^\.\//u, '').replace(/\/+$/u, '');
  return normalized === '.' ? '' : normalized;
}

/**
 * Normalize a repo-relative or absolute path prefix for `pathPrefix` filters,
 * preserving whether the caller explicitly requested a directory boundary
 * (trailing `/` or `\`).
 */
export function normalizePathPrefix(inputPath: string, rootDir: string | null): {
  prefix: string;
  dirOnly: boolean;
} {
  const trimmed = inputPath.trim();
  const dirOnly = trimmed.endsWith('/') || trimmed.endsWith('\\');
  const prefix = normalizeQueryPath(trimmed, rootDir);
  return { prefix, dirOnly };
}

/** Escape `%`, `_`, and `\` for SQLite `LIKE ... ESCAPE '\'`. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\_%]/gu, '\\$&');
}

/** Resolve and verify an indexed file's canonical repo-relative path without reading metadata or `source`. */
export function resolveFilePath(db: Database.Database, inputPath: string, rootDir: string | null): string {
  const norm = normalizeQueryPath(inputPath, rootDir);
  const row = db.prepare('SELECT path FROM files WHERE path = ?').get(norm) as { path: string } | undefined;
  if (!row) {
    throw new FileNotFoundError(`File not found in index: "${inputPath}"`);
  }
  return row.path;
}

/** Resolve an indexed file's metadata by repo-relative or absolute path without loading `files.source`. */
export function resolveFileMetadata(db: Database.Database, inputPath: string, rootDir: string | null): DbFileRow {
  const norm = normalizeQueryPath(inputPath, rootDir);
  const row = db.prepare(
    'SELECT path, language, unit_id, hash, size_bytes, line_count, scip_indexed FROM files WHERE path = ?',
  ).get(norm) as DbFileRow | undefined;
  if (!row) {
    throw new FileNotFoundError(`File not found in index: "${inputPath}"`);
  }
  return row;
}

/** Resolve an indexed file including its persisted `source` text by repo-relative or absolute path. */
export function resolveFileRow(db: Database.Database, inputPath: string, rootDir: string | null): DbFileRow {
  const norm = normalizeQueryPath(inputPath, rootDir);
  const row = db.prepare(
    'SELECT path, language, unit_id, hash, size_bytes, line_count, source, scip_indexed FROM files WHERE path = ?',
  ).get(norm) as DbFileRow | undefined;
  if (!row) {
    throw new FileNotFoundError(`File not found in index: "${inputPath}"`);
  }
  return row;
}

/**
 * Deterministically resolve a `SymbolRef` to a single `SymbolRecord`.
 * Throws `SymbolNotFoundError` if absent or `AmbiguousSymbolError` with
 * exact candidates if multiple symbols match.
 */
export function resolveSymbol(db: Database.Database, ref: SymbolRef, rootDir: string | null): SymbolRecord {
  if ('id' in ref) {
    const row = db.prepare('SELECT * FROM symbols WHERE id = ?').get(ref.id) as DbSymbolRow | undefined;
    if (!row) {
      throw new SymbolNotFoundError(`No symbol found with id "${ref.id}"`);
    }
    return mapSymbol(row);
  }

  const name = ref.name.trim();
  if (!name) {
    throw new SymbolNotFoundError('Symbol name must not be empty');
  }
  const normPath = ref.path ? normalizeQueryPath(ref.path, rootDir) : undefined;
  const filters: string[] = [];
  const params: unknown[] = [];

  if (normPath) {
    filters.push('file_path = ?');
    params.push(normPath);
  }
  if (ref.kind) {
    filters.push('kind = ?');
    params.push(ref.kind);
  }
  const extraWhere = filters.length > 0 ? ` AND ${filters.join(' AND ')}` : '';

  const hasQualifier = name.includes('.') || name.includes('::');
  const qualifiedLookup = name.includes('::') ? name.replaceAll('::', '.') : name;
  let rows = hasQualifier
    ? (db.prepare(
        `SELECT * FROM symbols WHERE (qualified_name = ? OR qualified_name = ?)${extraWhere} ORDER BY file_path, selection_line`,
      ).all(name, qualifiedLookup, ...params) as DbSymbolRow[])
    : (db.prepare(
        `SELECT * FROM symbols WHERE name = ?${extraWhere} ORDER BY file_path, selection_line`,
      ).all(name, ...params) as DbSymbolRow[]);

  if (rows.length === 0 && hasQualifier) {
    rows = db.prepare(
      `SELECT * FROM symbols WHERE name = ?${extraWhere} ORDER BY file_path, selection_line`,
    ).all(name, ...params) as DbSymbolRow[];
  }

  if (rows.length === 0) {
    const pathHint = ref.path ? ` in "${ref.path}"` : '';
    const kindHint = ref.kind ? ` (kind: ${ref.kind})` : '';
    throw new SymbolNotFoundError(`No symbol found matching "${name}"${pathHint}${kindHint}`);
  }
  if (rows.length > 1) {
    const candidates = rows.slice(0, 20).map((r) => toCandidate(mapSymbol(r)));
    throw new AmbiguousSymbolError(
      `Ambiguous symbol "${name}" (${rows.length} matches). Disambiguate with \`id\`, \`path\`, or \`kind\`.`,
      candidates,
    );
  }
  return mapSymbol(rows[0]!);
}
