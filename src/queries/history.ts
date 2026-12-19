/**
 * @module queries/history
 *
 * Query operation: query commit history by file, commit SHA, author, or recency.
 */

import type { Database } from '../db/read-only.js';
import type { HistoryArgs } from './types.js';
import { clampLimit } from '../db/queries/helpers.js';
import {
  enrichCommitsWithContext,
  getCommitBySha,
  listRecentCommits,
  listCommitsByFile,
  listCommitsByAuthor,
  listCommitsByRef,
  hasCommitEmbeddings,
  listCommitsBySemanticQuery,
  type CommitEnrichmentOptions,
  type CommitWithFiles,
} from '../db/queries/commits.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { getIndexRootDir, isAbsoluteLikePath, toRepoRelativePath } from '../paths.js';
import { embedQuery, type QueryEmbedding } from '../embeddings/query-cache.js';

// ─── Handler ──────────────────────────────────────────────────────────────────

export type { HistoryArgs } from './types.js';

export { enrichCommitsWithContext, type CommitEnrichmentOptions, type CommitWithFiles };

export interface HistoryResult {
  mode: string;
  mode_used?: string;
  results: CommitWithFiles[];
  count: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;

/** Handle a lore_history tool invocation against the open read-only database. */
export async function getHistory(
  db: Database.Database,
  args: HistoryArgs,
  embedder?: EmbeddingProvider,
): Promise<HistoryResult> {
  return getHistoryWithEmbedding(db, args, embedder, embedQuery);
}

/** Internal service seam; free-function callers retain the shared default cache. */
export async function getHistoryWithEmbedding(
  db: Database.Database,
  args: HistoryArgs,
  embedder: EmbeddingProvider | undefined,
  embed: QueryEmbedding,
): Promise<HistoryResult> {
  const limit = clampLimit(args.limit, DEFAULT_LIMIT, MAX_LIMIT);

  switch (args.mode) {
    case 'file': {
      const rawPath = args.query?.trim() ?? '';
      if (!rawPath) {
        const rows = listRecentCommits(db, limit);
        return { mode: 'file', results: rows, count: rows.length };
      }
      let rows = listCommitsByFile(db, rawPath, limit);
      if (rows.length === 0 && isAbsoluteLikePath(rawPath)) {
        const rootDir = getIndexRootDir(db);
        const relPath = toRepoRelativePath(rawPath, rootDir);
        if (relPath && relPath !== rawPath) {
          rows = listCommitsByFile(db, relPath, limit);
        }
      }
      return { mode: 'file', results: rows, count: rows.length };
    }

    case 'commit': {
      const sha = args.query?.trim() ?? '';
      if (!sha) {
        return { mode: 'commit', results: [], count: 0 };
      }
      const commit = getCommitBySha(db, sha);
      if (!commit) {
        return { mode: 'commit', results: [], count: 0 };
      }
      const [result] = enrichCommitsWithContext(db, [commit]);
      if (!result) {
        throw new Error('Failed to enrich commit context.');
      }
      return { mode: 'commit', results: [result], count: 1 };
    }

    case 'author': {
      const author = args.query?.trim() ?? '';
      const rows = author
        ? listCommitsByAuthor(db, author, limit)
        : listRecentCommits(db, limit);
      return { mode: 'author', results: rows, count: rows.length };
    }

    case 'ref': {
      const ref = args.query?.trim() ?? '';
      const rows = listCommitsByRef(db, ref, limit);
      return { mode: 'ref', results: rows, count: rows.length };
    }

    case 'semantic': {
      const query = args.query?.trim() ?? '';
      if (!query) {
        const rows = listRecentCommits(db, limit);
        return { mode: 'semantic', mode_used: 'recent (fallback: empty query)', results: rows, count: rows.length };
      }
      if (!embedder) {
        const rows = listRecentCommits(db, limit);
        return { mode: 'semantic', mode_used: 'recent (fallback: no query-time embedder)', results: rows, count: rows.length };
      }
      if (!hasCommitEmbeddings(db)) {
        const rows = listRecentCommits(db, limit);
        return { mode: 'semantic', mode_used: 'recent (fallback: no embeddings)', results: rows, count: rows.length };
      }
      try {
        const queryVector = await embed(embedder, query);
        if (!queryVector) {
          const rows = listRecentCommits(db, limit);
          return { mode: 'semantic', mode_used: 'recent (fallback: empty embedding)', results: rows, count: rows.length };
        }
        const rows = listCommitsBySemanticQuery(db, queryVector, limit);
        return { mode: 'semantic', mode_used: 'semantic', results: rows, count: rows.length };
      } catch {
        const rows = listRecentCommits(db, limit);
        return { mode: 'semantic', mode_used: 'recent (fallback: embedding error)', results: rows, count: rows.length };
      }
    }

    case 'recent': {
      const rows = listRecentCommits(db, limit);
      return { mode: 'recent', results: rows, count: rows.length };
    }
  }
}
