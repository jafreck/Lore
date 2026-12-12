/**
 * @module lore-server/tools/history
 *
 * MCP tool: query commit history by file, commit SHA, author, or recency.
 */

import { z } from 'zod';
import type { Database } from '../../db/read-only.js';
import { clampLimit } from '../../db/queries/helpers.js';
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
} from '../../db/queries/commits.js';
import type { EmbeddingProvider } from '../../embeddings/embedder.js';
import { getIndexRootDir, isAbsoluteLikePath, toRepoRelativePath } from '../path-resolution.js';
import { embedQuery } from '../query-embedding-cache.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

const inputSchema = {
  mode: z.enum(['file', 'commit', 'author', 'ref', 'semantic', 'recent']).describe('Query mode.'),
  query: z
    .string()
    .optional()
    .describe(
      'For mode="file": the file path. ' +
        'For mode="commit": full or partial commit SHA. ' +
        'For mode="author": author name or email substring. ' +
        'For mode="ref": branch/tag ref name or substring (e.g. refs/heads/main, main, v1.2.0). ' +
        'For mode="semantic": natural-language commit search query. ' +
        'Not required for mode="recent".',
    ),
  limit: z.number().optional().describe('Max results to return (default 20, max 200).'),
};

export const toolDef = {
  name: 'lore_history',
  description:
    'Query git commit history indexed in the knowledge base. ' +
    'Supports six modes: "file" (commits that touched a repo-relative or absolute file path), ' +
    '"commit" (look up a commit by full or partial SHA), ' +
    '"author" (commits by a given author name or email), ' +
    '"ref" (commits matching branch/tag refs), ' +
    '"semantic" (semantic commit-message matching), and ' +
    '"recent" (most recent commits). ' +
    'All modes support an optional `limit` parameter (default 20, max 200).',
  inputSchema,
} as const;

// ─── Handler ──────────────────────────────────────────────────────────────────

export type HistoryArgs = z.infer<z.ZodObject<typeof inputSchema>>;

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
export async function handler(
  db: Database.Database,
  args: HistoryArgs,
  embedder?: EmbeddingProvider,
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
        const queryVector = await embedQuery(embedder, query);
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
