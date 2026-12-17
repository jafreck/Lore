/** MCP adapter for the metrics query operation. */
import { z } from 'zod';

const inputSchema = {
  limit: z.number().optional().describe('Max symbols to return (default 20, max 200).'),
  min_cyclomatic: z.number().optional().describe('Minimum cyclomatic complexity filter (default 0).'),
  sort_by: z
    .enum(['cyclomatic', 'line_count', 'max_nesting', 'param_count'])
    .optional()
    .describe('Metric to rank by descending (default "cyclomatic").'),
  branch: z.string().optional().describe('Optional branch filter.'),
  path_prefix: z.string().optional().describe('Optional file-path prefix filter (repo-relative or absolute).'),
  language: z.string().optional().describe('Optional source language filter (e.g. "typescript", "python").'),
  unit: z.string().optional().describe('Optional project unit filter (unit_key or repo-relative root_path).'),
};

export const toolDef = {
  name: 'lore_metrics',
  description:
    'Return callable symbols ranked by complexity metrics (cyclomatic complexity, line count, nesting depth, or parameter count). ' +
    'Supports optional `branch`, `path_prefix` (repo-relative or absolute), `min_cyclomatic`, `sort_by`, and `limit` filters.',
  inputSchema,
} as const;

export { getMetrics as handler } from '../../queries/metrics.js';
export type { MetricsArgs, MetricsSortBy, ComplexitySymbolRow, MetricsResult } from '../../queries/metrics.js';
