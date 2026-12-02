/**
 * @module lore-server/path-resolution
 *
 * Shared path normalization helpers for MCP tools.
 *
 * Lore indexes files using canonical absolute paths (`files.path`) while Git
 * history (`commit_files.file_path`) uses repo-relative paths and agents often
 * query with repo-relative paths. These helpers bridge both representations
 * using the recorded `index_runs.root_dir` (with a safe fallback when a test
 * database has no `index_runs` records).
 */

import { realpathSync } from 'node:fs';
import { isAbsolute, posix, resolve } from 'node:path';
import type { Database } from '../db/read-only.js';
import { getFileByPath, type FileRow } from '../db/queries/files.js';
import { escapeLikeWildcards, filesTable } from '../db/queries/helpers.js';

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
export function getIndexRootDir(db: Database.Database, branch?: string): string | undefined {
  try {
    const hasTable = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'index_runs' LIMIT 1")
      .get() as { ok: number } | undefined;
    if (hasTable?.ok !== 1) return undefined;

    if (branch !== undefined) {
      const branchRow = db
        .prepare(
          `SELECT root_dir
             FROM index_runs
            WHERE branch = ? AND root_dir IS NOT NULL AND length(trim(root_dir)) > 0
            ORDER BY (status = 'completed') DESC, started_at DESC, rowid DESC
            LIMIT 1`,
        )
        .get(branch) as { root_dir: string } | undefined;
      if (branchRow?.root_dir) return branchRow.root_dir;
    }

    const row = db
      .prepare(
        `SELECT root_dir
           FROM index_runs
          WHERE root_dir IS NOT NULL AND length(trim(root_dir)) > 0
          ORDER BY (status = 'completed') DESC, started_at DESC, rowid DESC
          LIMIT 1`,
      )
      .get() as { root_dir: string } | undefined;
    return row?.root_dir;
  } catch {
    return undefined;
  }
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
    const ft = filesTable(db);
    const suffixPattern = `%/${escapeLikeWildcards(normalizedRel)}`;
    const matches = (
      branch !== undefined
        ? db
            .prepare(
              `SELECT * FROM ${ft}
                WHERE branch = ? AND path LIKE ? ESCAPE '\\'
                ORDER BY indexed_at DESC, id DESC
                LIMIT 2`,
            )
            .all(branch, suffixPattern)
        : db
            .prepare(
              `SELECT * FROM ${ft}
                WHERE path LIKE ? ESCAPE '\\'
                ORDER BY indexed_at DESC, id DESC
                LIMIT 2`,
            )
            .all(suffixPattern)
    ) as FileRow[];
    if (matches.length === 1) {
      return matches[0];
    }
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

  if (isAbsoluteLikePath(trimmed)) {
    return trimmed;
  }

  const ft = filesTable(db);
  const directPattern = `${escapeLikeWildcards(trimmed)}%`;
  const directHit = (
    branch !== undefined
      ? db
          .prepare(`SELECT 1 AS ok FROM ${ft} WHERE branch = ? AND path LIKE ? ESCAPE '\\' LIMIT 1`)
          .get(branch, directPattern)
      : db
          .prepare(`SELECT 1 AS ok FROM ${ft} WHERE path LIKE ? ESCAPE '\\' LIMIT 1`)
          .get(directPattern)
  ) as { ok: number } | undefined;
  if (directHit?.ok === 1) {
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
      const pattern = `${escapeLikeWildcards(candidatePrefix)}%`;
      const hit = (
        branch !== undefined
          ? db
              .prepare(`SELECT 1 AS ok FROM ${ft} WHERE branch = ? AND path LIKE ? ESCAPE '\\' LIMIT 1`)
              .get(branch, pattern)
          : db
              .prepare(`SELECT 1 AS ok FROM ${ft} WHERE path LIKE ? ESCAPE '\\' LIMIT 1`)
              .get(pattern)
      ) as { ok: number } | undefined;
      if (hit?.ok === 1) {
        return candidatePrefix;
      }
    }
    return `${rootCandidates[0]!}/${normalizedRel}${hasTrailingSlash ? '/' : ''}`;
  }

  return trimmed;
}
