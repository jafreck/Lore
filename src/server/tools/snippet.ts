/** MCP adapter for the snippet query operation. */
import { z } from 'zod';

const inputSchema = {
  path: z
    .string()
    .optional()
    .describe(
      'File path (repo-relative or absolute) as stored in the knowledge-base index. Optional when `symbol_id` is provided.',
    ),
  symbol_id: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Optional indexed symbol ID to resolve file path and line bounds directly without needing `path`.'),
  start_line: z.number().optional().describe('First line to include (1-based, inclusive).  Defaults to 1.'),
  end_line: z.number().optional().describe('Last line to include (1-based, inclusive).  Defaults to end-of-file.'),
  symbol: z
    .string()
    .optional()
    .describe('Optional symbol name to resolve snippet bounds from indexed symbol metadata.'),
  branch: z.string().optional().describe('Optional branch to disambiguate the file path.'),
};

export const toolDef = {
  name: 'lore_snippet',
  description:
    'Return source lines from indexed snapshots for a file path (repo-relative or absolute) or a symbol_id recorded in the index. ' +
    'Provide `symbol_id` to extract a specific symbol directly, or provide `path` with optional `symbol` or `start_line`/`end_line` (1-based, inclusive).',
  inputSchema,
} as const;

export { getSnippet as handler } from '../../queries/snippet.js';
export type { SnippetArgs, SnippetContainingSymbol, SnippetResult } from '../../queries/snippet.js';
