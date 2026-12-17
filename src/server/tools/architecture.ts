/** MCP adapter for the architecture query operation. */
import { z } from 'zod';

const inputSchema = {
  mode: z
    .enum(['overview', 'clusters', 'cycles', 'components'])
    .optional()
    .describe(
      'Analysis mode: "overview" (default architectural map), "clusters" (bounded symbol clusters), ' +
        '"cycles" (symbol SCCs), or "components" (connected components).',
    ),
  edge_kinds: z
    .enum(['both', 'call', 'type'])
    .optional()
    .describe('Which symbol edges to include: "both" (default), "call", or "type".'),
  scope: z
    .enum(['symbol', 'file'])
    .optional()
    .describe('For mode="components": whether to compute symbol or file connected components (default "symbol").'),
  max_lines_per_module: z
    .number()
    .int()
    .min(10)
    .max(10000)
    .optional()
    .describe('Maximum non-overlapping lines per module/cluster (default 500).'),
  branch: z.string().optional().describe('Optional branch name to scope the analysis.'),
  language: z.string().optional().describe('Optional source language filter (e.g. "typescript", "python").'),
  unit: z.string().optional().describe('Optional project unit filter (unit_key or repo-relative root_path).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Maximum items to return per list (default 30, max 200).'),
};

export const toolDef = {
  name: 'lore_architecture',
  description:
    'Get a high-level architectural map and graph analysis of the codebase. ' +
    'Use mode="overview" (default) FIRST when orienting in an unfamiliar codebase: returns totals, language and directory breakdowns, ' +
    'clustered functional modules with inter-module dependencies, architectural hub symbols (highest fan-in), entry points, connected components, and cyclic module groups. ' +
    'Use mode="clusters" for bounded symbol clusters with human-readable symbol names and file paths, ' +
    'mode="cycles" for symbol-level call/type strongly connected components, or ' +
    'mode="components" for file- or symbol-level undirected connected components.',
  inputSchema,
} as const;

export { getArchitecture as handler } from '../../queries/architecture.js';
export type { ArchitectureArgs, ArchitectureMode, ArchitectureSymbolRef, ArchitectureHub, ArchitectureEntryPoint, ArchitectureDirectorySummary, ArchitectureUnitSummary, ArchitectureModule, ArchitectureOverviewResult, ArchitectureClusterEntry, ArchitectureClustersResult, ArchitectureCycleEntry, ArchitectureCyclesResult, ArchitectureComponentsResult, ArchitectureResult } from '../../queries/architecture.js';
