/**
 * @module lore-server/db/queries/commits
 *
 * Commit history and statistics queries.
 */

import type Database from 'better-sqlite3';
import { escapeLikeWildcards, hasCommitEmbeddingsTable } from './helpers.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CommitRow {
  sha: string;
  author: string;
  author_email: string;
  timestamp: number;
  message: string;
  parents: string;
}

export interface CommitFileRow {
  commit_sha: string;
  file_path: string;
  change_type: string;
  insertions: number | null;
  deletions: number | null;
}

export interface CommitRefRow {
  commit_sha: string;
  ref_name: string;
  ref_type: string;
}

export interface CommitWithFiles extends CommitRow {
  files?: CommitFileRow[];
  refs?: CommitRefRow[];
}

export interface CommitEnrichmentOptions {
  includeFiles?: boolean;
  includeRefs?: boolean;
}

// ─── Private helpers ──────────────────────────────────────────────────────────

function groupRowsByCommitSha<T extends { commit_sha: string }>(rows: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    let arr = grouped.get(row.commit_sha);
    if (!arr) {
      arr = [];
      grouped.set(row.commit_sha, arr);
    }
    arr.push(row);
  }
  return grouped;
}

function batchListCommitRows<T extends { commit_sha: string }>(
  db: Database.Database,
  table: 'commit_files' | 'commit_refs',
  shas: readonly string[],
  orderBy = '',
): Map<string, T[]> {
  if (shas.length === 0) return new Map();
  const placeholders = shas.map(() => '?').join(', ');
  const rows = db
    .prepare(`SELECT * FROM ${table} WHERE commit_sha IN (${placeholders})${orderBy ? ` ORDER BY ${orderBy}` : ''}`)
    .all(...shas) as T[];
  return groupRowsByCommitSha(rows);
}

export function expandRenamePathVariants(path: string): string[] {
  if (!path.includes('=>')) {
    return [path];
  }

  const braceMatch = path.match(/^(.*)\{([^{}]+)\s=>\s([^{}]+)\}(.*)$/);
  if (braceMatch) {
    const [, prefix, oldSegment, newSegment, suffix] = braceMatch;
    if (prefix != null && oldSegment != null && newSegment != null && suffix != null) {
      return [`${prefix}${oldSegment}${suffix}`, `${prefix}${newSegment}${suffix}`];
    }
  }

  const split = path.split(/\s=>\s/, 2);
  if (split.length === 2 && split[0] && split[1]) {
    return [split[0].trim(), split[1].trim()];
  }

  return [path];
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Fetch a single commit by its SHA (full or prefix match). */
export function getCommitBySha(db: Database.Database, sha: string): CommitRow | undefined {
  // Exact match first
  const exact = db.prepare('SELECT * FROM commits WHERE sha = ?').get(sha);
  if (exact) return exact as CommitRow;

  // Prefix match — check for ambiguity
  const prefixMatches = db
    .prepare(
      `SELECT * FROM commits WHERE sha LIKE ? ESCAPE '\\' ORDER BY sha ASC LIMIT 2`,
    )
    .all(`${escapeLikeWildcards(sha)}%`);

  if (prefixMatches.length === 1) return prefixMatches[0] as CommitRow;
  if (prefixMatches.length > 1) return undefined; // Ambiguous prefix
  return undefined; // No match
}

/** Return the most recent commits ordered by timestamp DESC, limited to `limit` rows. */
export function listRecentCommits(db: Database.Database, limit = 50): CommitRow[] {
  return db
    .prepare('SELECT * FROM commits ORDER BY timestamp DESC, sha ASC LIMIT ?')
    .all(limit) as CommitRow[];
}

/** Return commits that touched the given file path, ordered by timestamp DESC. */
export function listCommitsByFile(db: Database.Database, filePath: string, limit = 50): CommitRow[] {
  const touchedRows = db
    .prepare(
      `SELECT DISTINCT commit_sha, file_path
       FROM commit_files
       WHERE file_path = ? OR file_path LIKE '%=>%'`,
    )
    .all(filePath) as Array<{ commit_sha: string; file_path: string }>;

  const matchingShas = Array.from(
    new Set(
      touchedRows
        .filter((row) => expandRenamePathVariants(row.file_path).includes(filePath))
        .map((row) => row.commit_sha),
    ),
  );

  if (matchingShas.length === 0) {
    return [];
  }

  const placeholders = matchingShas.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT c.* FROM commits c
       WHERE c.sha IN (${placeholders})
       ORDER BY c.timestamp DESC, c.sha ASC
       LIMIT ?`,
    )
    .all(...matchingShas, limit) as CommitRow[];
}

/** Return commits filtered by author name or email, ordered by timestamp DESC. */
export function listCommitsByAuthor(db: Database.Database, author: string, limit = 50): CommitRow[] {
  const pattern = `%${escapeLikeWildcards(author)}%`;
  return db
    .prepare(
      `SELECT * FROM commits
       WHERE author LIKE ? ESCAPE '\\' OR author_email LIKE ? ESCAPE '\\'
       ORDER BY timestamp DESC, sha ASC
       LIMIT ?`,
    )
    .all(pattern, pattern, limit) as CommitRow[];
}

/** Enrich commit rows with touched files and refs metadata in batched queries. */
export function enrichCommitsWithContext(
  db: Database.Database,
  commits: CommitRow[],
  options: CommitEnrichmentOptions = {},
): CommitWithFiles[] {
  const includeFiles = options.includeFiles ?? true;
  const includeRefs = options.includeRefs ?? true;

  const shas = commits.map((c) => c.sha);
  const filesMap = includeFiles
    ? batchListCommitRows<CommitFileRow>(db, 'commit_files', shas)
    : undefined;
  const refsMap = includeRefs
    ? batchListCommitRows<CommitRefRow>(db, 'commit_refs', shas, 'ref_type ASC, ref_name ASC')
    : undefined;

  return commits.map((commit) => ({
    ...commit,
    ...(filesMap ? { files: filesMap.get(commit.sha) ?? [] } : {}),
    ...(refsMap ? { refs: refsMap.get(commit.sha) ?? [] } : {}),
  }));
}

/** Return commits associated with a branch/tag ref name or prefix. */
export function listCommitsByRef(db: Database.Database, refQuery: string, limit = 50): CommitRow[] {
  const exact = refQuery;
  const wildcard = `%${escapeLikeWildcards(refQuery)}%`;
  if (!refQuery) {
    return db
      .prepare(
        `SELECT DISTINCT c.* FROM commits c
         JOIN commit_refs cr ON cr.commit_sha = c.sha
         ORDER BY c.timestamp DESC, c.sha ASC
         LIMIT ?`,
      )
      .all(limit) as CommitRow[];
  }
  return db
    .prepare(
      `SELECT DISTINCT c.* FROM commits c
       JOIN commit_refs cr ON cr.commit_sha = c.sha
       WHERE cr.ref_name = ? OR cr.ref_name LIKE ? ESCAPE '\\'
       ORDER BY c.timestamp DESC, c.sha ASC
       LIMIT ?`,
    )
    .all(exact, wildcard, limit) as CommitRow[];
}

/** Whether commit semantic vectors are queryable and contain at least one row. */
export function hasCommitEmbeddings(db: Database.Database): boolean {
  if (!hasCommitEmbeddingsTable(db)) {
    return false;
  }
  try {
    const row = db.prepare('SELECT 1 AS ok FROM commit_embeddings LIMIT 1').get() as { ok: number } | undefined;
    return row?.ok === 1;
  } catch {
    return false;
  }
}

/** Return commits ranked by commit-message vector distance (ascending). */
export function listCommitsBySemanticQuery(
  db: Database.Database,
  queryVector: number[],
  limit = 50,
): CommitRow[] {
  if (queryVector.length === 0 || !hasCommitEmbeddings(db)) {
    return [];
  }

  return db
    .prepare(
      `SELECT c.*
         FROM commit_embeddings ce
         JOIN commits c ON c.rowid = ce.rowid
        WHERE ce.embedding MATCH ?
          AND k = ?
        ORDER BY distance, c.timestamp DESC, c.sha ASC`,
    )
    .all(JSON.stringify(queryVector), limit) as CommitRow[];
}
