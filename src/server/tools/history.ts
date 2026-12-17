/** MCP adapter for the history query operation. */
import { z } from 'zod';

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

export { getHistory as handler, enrichCommitsWithContext } from '../../queries/history.js';
export type { HistoryArgs, HistoryResult, CommitEnrichmentOptions, CommitWithFiles } from '../../queries/history.js';
