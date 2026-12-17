/** MCP adapter for the blame query operation. */
import { z } from 'zod';

const inputSchema = {
  path: z.string().optional().describe('File path (repo-relative or absolute) as stored in the knowledge-base index.'),
  line: z.number().optional().describe('Single line number to blame (1-based).'),
  start_line: z.number().optional().describe('Range start line (1-based, inclusive).'),
  end_line: z.number().optional().describe('Range end line (1-based, inclusive). Defaults to start_line.'),
  ref: z.string().optional().describe('Git ref to blame against (default: HEAD).'),
  branch: z.string().optional().describe('Optional indexed branch to disambiguate file lookup.'),
  mode: z.enum(['blame', 'history', 'ownership']).optional().describe('Query mode (default: "blame").'),
  symbol: z.string().optional().describe('Optional symbol name to resolve to an indexed file + line range.'),
  scope: z
    .enum(['file', 'directory'])
    .optional()
    .describe('Ownership mode scope. If omitted, inferred from `path`.'),
};

export const toolDef = {
  name: 'lore_blame',
  description:
    'Return git blame metadata for a file line/range, full line-range history, ' +
    'or ownership aggregates. Supports symbol-based range targeting and accepts repo-relative or absolute paths.',
  inputSchema,
} as const;

export { getBlame as handler, buildCommitContextMap, clearGitRootCache, computeChurnForScope, computeRiskSignals, expandRenamePathVariants, normalizePathForMatch, pathMatchesScope, sortedCommits } from '../../queries/blame.js';
export type { BlameArgs, BlameMode, ResolvedBlameSymbol, BlameResult, BlameHistoryResult, OwnershipAuthor, BlameOwnershipResult, BlameHistoryEntry, BlameLine, BlameRiskSignals } from '../../queries/blame.js';
