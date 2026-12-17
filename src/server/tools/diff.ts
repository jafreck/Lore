/** MCP adapter for the diff query operation. */
import { z } from 'zod';

const inputSchema = {
  old_branch: z.string().describe('The baseline branch to diff from.'),
  new_branch: z
    .string()
    .optional()
    .describe('The target branch to diff to. Defaults to the most recently indexed branch.'),
  path_prefix: z
    .string()
    .optional()
    .describe('Limit results to files whose path starts with this prefix (repo-relative or absolute).'),
  kind: z.string().optional().describe('Limit results to symbols of this kind (e.g. "function", "class").'),
  language: z.string().optional().describe('Optional source language filter (e.g. "typescript", "python").'),
  unit: z.string().optional().describe('Optional project unit filter (unit_key or repo-relative root_path).'),
  exported_only: z
    .boolean()
    .optional()
    .describe('When true (default), compare only exported symbols (`is_exported = 1`). Set false to compare all symbols.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe('Max entries per result array (default 50, max 500).'),
};

export const toolDef = {
  name: 'lore_diff',
  description:
    'Compare symbols between two indexed branches. ' +
    'Returns added, removed, and signature-changed symbols. By default compares exported symbols (`is_exported = 1`, populated by SCIP/LSP indexing); ' +
    'set `exported_only: false` to compare all symbols across branches.',
  inputSchema,
} as const;

export { diffSymbols as handler } from '../../queries/diff.js';
export type { DiffArgs, DiffEntry, ChangedEntry, DiffSummaryCategory, DiffResult } from '../../queries/diff.js';
