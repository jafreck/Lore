/**
 * @module paths
 *
 * Shared path normalization and effective-index anchors for library and MCP consumers.
 *
 * Lore indexes files using canonical absolute paths (`files.path`) while Git
 * history (`commit_files.file_path`) uses repo-relative paths and agents often
 * query with repo-relative paths. These helpers bridge both representations
 * using the recorded `index_runs.root_dir` (with a safe fallback when a test
 * database has no `index_runs` records).
 */

import { realpathSync } from 'node:fs';
import { isAbsolute, posix, resolve } from 'node:path';
import type { Database } from './db/read-only.js';
import {
  findUniqueFileByPathSuffix,
  getFileById,
  getFileByPath,
  hasFileMatchingPathPrefix,
  listSampleFilePaths,
  type FileRow,
} from './db/queries/files.js';
import { getSymbolById, getSymbolsByName, resolveSymbolRangeByName, type SymbolRow, type SymbolRangeResolution } from './db/queries/symbols.js';
import { hasTable } from './db/queries/helpers.js';

/** Normalize path separators to POSIX `/` and strip trailing slashes (except root `/`). */
function toPosix(value: string): string {
  const normalized = value.replace(/\\/gu, '/');
  if (normalized.length > 1) {
    return normalized.replace(/\/+$/u, '');
  }
  return normalized;
}

/**
 * Return both the recorded root and its canonical realpath (when available on
 * disk and distinct, e.g. macOS `/var/folders/...` → `/private/var/folders/...`).
 */
function expandRootCandidates(rootDir?: string): string[] {
  if (!rootDir) return [];
  const candidates = [toPosix(rootDir)];
  try {
    const canonical = toPosix(realpathSync(rootDir));
    if (canonical && !candidates.includes(canonical)) {
      candidates.push(canonical);
    }
  } catch {
    // Root may not exist on disk (e.g. unit test fixture or relocated DB).
  }
  return candidates;
}

/** True when a path looks absolute (POSIX `/...` or Windows drive `C:/...`). */
export function isAbsoluteLikePath(filePath: string): boolean {
  return isAbsolute(filePath) || filePath.startsWith('/') || /^[A-Za-z]:[/\\]/u.test(filePath);
}

/**
 * Read the most recent recorded index root directory from `index_runs` on an
 * already-open database connection.
 */
export function getIndexRootDir(
  db: Database.Database,
  branch?: string,
  options: { fallbackToGlobal?: boolean } = {},
): string | undefined {
  try {
    if (!hasTable(db, 'index_runs')) return undefined;

    if (branch !== undefined) {
      const branchRow = db
        .prepare(
          `SELECT root_dir
             FROM index_runs
            WHERE branch = ? AND root_dir IS NOT NULL AND length(trim(root_dir)) > 0
            ORDER BY (status IN ('succeeded', 'degraded')) DESC, started_at DESC, rowid DESC
            LIMIT 1`,
        )
        .get(branch) as { root_dir: string } | undefined;
      if (branchRow?.root_dir) return branchRow.root_dir;
      if (options.fallbackToGlobal === false) return undefined;
    }

    const row = db
      .prepare(
        `SELECT root_dir
           FROM index_runs
          WHERE root_dir IS NOT NULL AND length(trim(root_dir)) > 0
          ORDER BY (status IN ('succeeded', 'degraded')) DESC, started_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get() as { root_dir: string } | undefined;
    return row?.root_dir;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective repository root directory from `index_runs`, falling
 * back to inferring the common ancestor from `samplePaths` (or up to 500
 * indexed `effective_files` paths when `samplePaths` is omitted).
 */
export function resolveEffectiveRootDir(
  db: Database.Database,
  branch?: string,
  samplePaths?: Iterable<string>,
): string | undefined {
  const recorded = getIndexRootDir(db, branch);
  if (recorded) return recorded;

  return inferCommonRootFromPaths(samplePaths ?? listSampleFilePaths(db, branch));
}

export interface SymbolDisambiguationCandidate {
  id: number;
  name: string;
  kind: string;
  file: string;
}

export interface ResolveUniqueSymbolOptions {
  name: string;
  path?: string;
  branch?: string;
  language?: string;
  unit?: string;
  /** Custom error message when no matching symbol is found. */
  notFoundMessage?: string;
  /** Custom error message formatter when multiple symbols match. */
  ambiguousMessage?: (count: number, candidates: SymbolDisambiguationCandidate[]) => string;
  /** Custom error message formatter when multiple symbols match globally, but none match the requested language/unit. */
  ambiguousScopeMismatchMessage?: (
    count: number,
    scopeDescription: string,
    candidates: SymbolDisambiguationCandidate[],
  ) => string;
}

export interface SymbolAnchorOptions extends Omit<ResolveUniqueSymbolOptions, 'name'> {
  id?: number;
  name?: string;
  idNotFoundMessage?: string;
}

/** Shared explicit-ID/name/path/branch/unit anchor policy for query operations. */
export function resolveSymbolAnchor(db: Database.Database, options: SymbolAnchorOptions): SymbolRow | undefined {
  if (options.id !== undefined) {
    const symbol = getSymbolById(db, options.id);
    if (!symbol) throw new Error(options.idNotFoundMessage ?? `No symbol found with id ${options.id}`);
    return symbol;
  }
  const name = options.name?.trim();
  return name ? resolveUniqueSymbol(db, { ...options, name }) : undefined;
}

/** Resolve a symbol's stored range without throwing away ambiguity details. */
export function resolveSymbolRangeAnchor(
  db: Database.Database,
  options: { name: string; path?: string; branch?: string },
): SymbolRangeResolution {
  const path = options.path?.trim();
  const resolved = path ? resolveIndexedFile(db, path, options.branch)?.path ?? path : undefined;
  return resolveSymbolRangeByName(db, options.name, { path: resolved, branch: options.branch });
}

/**
 * Resolve a symbol name (optionally constrained to an indexed file path and
 * branch) to a single `SymbolRow`, throwing a clear error if missing or
 * ambiguous. When multiple symbols match and `language` or `unit` is provided,
 * those filters are used to disambiguate the target symbol.
 */
export function resolveUniqueSymbol(
  db: Database.Database,
  options: ResolveUniqueSymbolOptions,
): SymbolRow {
  const { name, path, branch, language, unit } = options;
  const resolvedFile = path?.trim() ? resolveIndexedFile(db, path, branch) : undefined;
  let symbols = getSymbolsByName(db, name, { branch, matchMode: 'exact' });
  if (path?.trim()) {
    symbols = resolvedFile ? symbols.filter((s) => s.file_id === resolvedFile.id) : [];
  }
  if (symbols.length > 1 && (language !== undefined || unit !== undefined)) {
    let narrowed = getSymbolsByName(db, name, { branch, language, unit, matchMode: 'exact' });
    if (path?.trim()) {
      narrowed = resolvedFile ? narrowed.filter((s) => s.file_id === resolvedFile.id) : [];
    }
    if (narrowed.length === 1) {
      return narrowed[0]!;
    }
    if (narrowed.length > 1) {
      symbols = narrowed;
    } else {
      const candidates: SymbolDisambiguationCandidate[] = symbols.slice(0, 10).map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        file: s.file_path ?? getFileById(db, s.file_id, branch)?.path ?? '',
      }));
      const scopeDescription = [
        ...(unit !== undefined ? [`unit "${unit}"`] : []),
        ...(language !== undefined ? [`language "${language}"`] : []),
      ].join(' / ');
      throw new Error(
        options.ambiguousScopeMismatchMessage
          ? options.ambiguousScopeMismatchMessage(symbols.length, scopeDescription, candidates)
          : `Ambiguous symbol "${name}" (${symbols.length} matches, none in ${scopeDescription}). Provide a file path or symbol ID to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
      );
    }
  }
  if (symbols.length === 0) {
    const pathHint = path ? ` in "${path}"` : '';
    throw new Error(options.notFoundMessage ?? `No symbol found matching "${name}"${pathHint}`);
  }
  if (symbols.length > 1) {
    const candidates: SymbolDisambiguationCandidate[] = symbols.slice(0, 10).map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      file: s.file_path ?? getFileById(db, s.file_id, branch)?.path ?? '',
    }));
    throw new Error(
      options.ambiguousMessage
        ? options.ambiguousMessage(symbols.length, candidates)
        : `Ambiguous symbol "${name}" (${symbols.length} matches). Provide a file path or symbol ID to disambiguate. Candidates: ${JSON.stringify(candidates)}`,
    );
  }
  return symbols[0]!;
}

/**
 * Infer a common directory ancestor across absolute paths when `index_runs`
 * does not record a root directory. Returns `undefined` when paths are already
 * relative or have no meaningful shared prefix.
 */
export function inferCommonRootFromPaths(paths: Iterable<string>): string | undefined {
  let commonSegments: string[] | null = null;
  let sawAbsolute = false;

  for (const rawPath of paths) {
    if (!isAbsoluteLikePath(rawPath)) return undefined;
    sawAbsolute = true;
    const normalized = toPosix(rawPath);
    const parts = normalized.split('/');
    // Drop the filename segment so we only intersect directories.
    const dirSegments = parts.slice(0, Math.max(1, parts.length - 1));
    if (commonSegments === null) {
      commonSegments = dirSegments;
    } else {
      let i = 0;
      const limit = Math.min(commonSegments.length, dirSegments.length);
      while (i < limit && commonSegments[i] === dirSegments[i]) {
        i++;
      }
      commonSegments = commonSegments.slice(0, i);
    }
    if (commonSegments.length <= 1) break;
  }

  if (!sawAbsolute || !commonSegments || commonSegments.length <= 1) {
    return undefined;
  }

  // For POSIX paths, segments start with '' (leading '/'), so joining gives '/a/b'.
  const joined = commonSegments.join('/');
  return joined.length > 1 ? joined : undefined;
}

/**
 * Convert an indexed file path to a canonical POSIX repo-relative path using
 * `rootDir` when available. Already-relative paths are normalized cleanly.
 */
export function toRepoRelativePath(filePath: string, rootDir?: string): string {
  const posixPath = toPosix(filePath);
  const roots = expandRootCandidates(rootDir);
  for (const posixRoot of roots) {
    if (posixPath === posixRoot) {
      return '.';
    }
    if (posixPath.startsWith(`${posixRoot}/`)) {
      return posixPath.slice(posixRoot.length + 1);
    }
  }
  if (roots.length > 0 && isAbsoluteLikePath(filePath)) {
    try {
      const canonicalFile = toPosix(realpathSync(filePath));
      for (const posixRoot of roots) {
        if (canonicalFile === posixRoot) {
          return '.';
        }
        if (canonicalFile.startsWith(`${posixRoot}/`)) {
          return canonicalFile.slice(posixRoot.length + 1);
        }
      }
    } catch {
      // File may not exist on disk in synthetic tests.
    }
  }
  return posixPath.replace(/^\.\//u, '');
}

/**
 * Resolve a file path to a directory grouping label at `depth` repo-relative
 * directory segments. Always strips the filename so files are never treated as
 * directories; root-level files map to `"."`.
 */
export function resolveDirectorySegment(
  filePath: string,
  depth: number,
  rootDir?: string,
): string {
  const relativePath = toRepoRelativePath(filePath, rootDir).replace(/^\/+/u, '');
  const segments = relativePath.split('/').filter((segment) => segment.length > 0);
  const dirSegments = segments.slice(0, Math.min(depth, Math.max(0, segments.length - 1)));
  return dirSegments.length > 0 ? dirSegments.join('/') : '.';
}

/**
 * Resolve a user- or agent-supplied path (either exact indexed path or
 * repo-relative path) to the matching `FileRow` in `effective_files`.
 */
export function resolveIndexedFile(
  db: Database.Database,
  inputPath: string,
  branch?: string,
): FileRow | undefined {
  const trimmed = inputPath.trim();
  if (!trimmed) return undefined;

  const exact = getFileByPath(db, trimmed, branch);
  if (exact) return exact;

  const normalizedRel = posix.normalize(trimmed.replace(/\\/gu, '/')).replace(/^\.\//u, '');
  if (!isAbsoluteLikePath(trimmed) && normalizedRel && !normalizedRel.startsWith('..')) {
    const rootDir = getIndexRootDir(db, branch);
    for (const rootCandidate of expandRootCandidates(rootDir)) {
      const candidate = resolve(rootCandidate, normalizedRel);
      const byRoot = getFileByPath(db, candidate, branch);
      if (byRoot) return byRoot;

      const posixCandidate = `${rootCandidate}/${normalizedRel}`;
      if (posixCandidate !== candidate) {
        const byPosixRoot = getFileByPath(db, posixCandidate, branch);
        if (byPosixRoot) return byPosixRoot;
      }
    }

    // Fallback for DBs with absolute paths but no index_runs row: accept a
    // unique '/<relPath>' suffix match only when unambiguous.
    return findUniqueFileByPathSuffix(db, normalizedRel, branch);
  }

  return undefined;
}

/**
 * Resolve a caller-supplied `path_prefix` (either absolute or repo-relative)
 * into a prefix that matches stored `effective_files.path` values.
 */
export function toIndexedPathPrefix(
  db: Database.Database,
  inputPrefix: string | undefined,
  branch?: string,
): string | undefined {
  if (inputPrefix === undefined) return undefined;
  const trimmed = inputPrefix.trim();
  if (!trimmed) return undefined;

  if (isAbsoluteLikePath(trimmed) || hasFileMatchingPathPrefix(db, trimmed, branch)) {
    return trimmed;
  }

  const hasTrailingSlash = trimmed.endsWith('/') || trimmed.endsWith('\\');
  const normalizedRel = posix.normalize(trimmed.replace(/\\/gu, '/')).replace(/^\.\//u, '').replace(/\/+$/u, '');
  if (!normalizedRel || normalizedRel === '.' || normalizedRel.startsWith('..')) {
    return trimmed;
  }

  const rootDir = getIndexRootDir(db, branch);
  const rootCandidates = expandRootCandidates(rootDir);
  if (rootCandidates.length > 0) {
    // Prefer whichever root candidate actually matches stored effective_files paths
    for (const base of rootCandidates) {
      const candidatePrefix = `${base}/${normalizedRel}${hasTrailingSlash ? '/' : ''}`;
      if (hasFileMatchingPathPrefix(db, candidatePrefix, branch)) {
        return candidatePrefix;
      }
    }
    return `${rootCandidates[0]!}/${normalizedRel}${hasTrailingSlash ? '/' : ''}`;
  }

  return trimmed;
}
