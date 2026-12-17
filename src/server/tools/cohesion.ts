/** MCP adapter for the cohesion query operation. */
import { z } from 'zod';

const inputSchema = {
  depth: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Number of repo-relative directory path segments to group by (default 2).'),
  limit: z.number().optional().describe('Max directories to return (default 20, max 200).'),
  branch: z.string().optional().describe('Optional branch name to filter call edges by source branch.'),
  path_prefix: z
    .string()
    .optional()
    .describe('Optional file-path prefix (repo-relative or absolute) to scope analysis.'),
  language: z.string().optional().describe('Optional source language filter (e.g. "typescript", "python").'),
  unit: z.string().optional().describe('Optional project unit filter (unit_key or repo-relative root_path).'),
};

export const toolDef = {
  name: 'lore_cohesion',
  description:
    'Rank directories by module cohesion — the ratio of internal symbol references to external ones. ' +
    'Directory paths are normalized relative to the indexed repository root before grouping. ' +
    'Use depth to control directory grouping granularity, branch/path_prefix to scope analysis, and limit to cap results. ' +
    'Directories are ordered by cohesion ascending (lowest cohesion first).',
  inputSchema,
} as const;

export { getCohesion as handler } from '../../queries/cohesion.js';
export type { CohesionArgs, DirectoryCohesion, CohesionResult } from '../../queries/cohesion.js';
