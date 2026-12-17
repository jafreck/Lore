/** MCP adapter for the structure query operation. */
import { z } from 'zod';

const inputSchema = {
  analysis: z
    .enum(['cycles', 'layers', 'outliers', 'all'])
    .optional()
    .describe(
      'Which analysis to run. "cycles" detects directory-level import cycles, ' +
        '"layers" detects topological layering violations, ' +
        '"outliers" detects unusually weak/tenuous cross-directory links (directories with far fewer imports than average — not excessive coupling), ' +
        '"all" runs all three. Default: "all".',
    ),
  depth: z
    .number()
    .min(1)
    .max(10)
    .optional()
    .describe(
      'Directory aggregation depth. Controls how many path segments from the repo root ' +
        'are used to group files into directories (e.g., depth=2 maps src/server/tools/graph.ts ' +
        'to src/server). Default: 2.',
    ),
  branch: z.string().optional().describe('Optional branch name to filter file_imports by source file branch.'),
  language: z.string().optional().describe('Optional source language filter (e.g. "typescript", "python").'),
  unit: z.string().optional().describe('Optional project unit filter (unit_key or repo-relative root_path).'),
  limit: z.number().min(1).max(500).optional().describe('Maximum number of results per analysis (default 20).'),
};

export const toolDef = {
  name: 'lore_structure',
  description:
    'Detect structural anomalies in the codebase at the directory level. ' +
    'Aggregates file-level imports into directory-level edges and runs: ' +
    "(A) Tarjan's SCC for import cycle detection, " +
    '(B) DFS back-edge detection for layering violations, ' +
    '(C) outlier detection for unusually weak cross-directory links (low edge counts relative to the mean). ' +
    'Set `analysis` to "cycles", "layers", "outliers", or "all" (default). ' +
    'Use `depth` to control directory aggregation depth (default 2). ' +
    'Use `branch` to filter by source branch.',
  inputSchema,
} as const;

export { getStructure as handler } from '../../queries/structure.js';
export type { StructureArgs, StructureCycle, LayerViolation, OutlierEdge, StructureResult } from '../../queries/structure.js';
