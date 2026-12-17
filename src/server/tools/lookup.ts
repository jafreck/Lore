/** MCP adapter for the lookup query operation. */
import { z } from 'zod';

const inputSchema = {
  kind: z.enum(['symbol', 'file']).describe('Whether to look up a symbol or a file.'),
  query: z
    .string()
    .describe(
      'Symbol name or file path (repo-relative or absolute) to look up. Pass empty string "" to browse/list.',
    ),
  mode: z
    .enum(['exact', 'semantic', 'fused'])
    .optional()
    .describe('For kind="symbol", choose exact, semantic, or fused retrieval mode (default: "exact").'),
  branch: z.string().optional().describe('Optional branch to filter results.'),
  match_mode: z
    .enum(['exact', 'prefix', 'contains'])
    .optional()
    .describe('For kind="symbol": name matching mode. Defaults to "exact" (case-insensitive).'),
  symbol_kind: z
    .string()
    .optional()
    .describe('For kind="symbol": optional symbol kind filter (for example "function" or "class").'),
  path_prefix: z
    .string()
    .optional()
    .describe('Optional indexed file-path prefix filter (repo-relative or absolute).'),
  language: z.string().optional().describe('Optional indexed file language filter.'),
  unit: z.string().optional().describe('Optional project unit filter (unit_key or repo-relative root_path).'),
  limit: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Maximum rows to return (default 20 for browsing/listing).'),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Rows to skip before returning results (default 0).'),
};

export const toolDef = {
  name: 'lore_lookup',
  description:
    'Look up symbols by name or source files by path in the knowledge-base index. ' +
    'Set `kind` to "symbol" or "file". Accepts either repo-relative or absolute paths/prefixes. ' +
    'For kind="symbol", mode="exact" matches names, mode="semantic" prioritizes embedding-nearest symbols, and mode="fused" combines both. ' +
    'Returns an array of matching rows, including persisted enrichment metadata when available.',
  inputSchema,
} as const;

export { lookup as handler, clearQueryEmbeddingCache } from '../../queries/lookup.js';
export type { LookupArgs, LookupResult } from '../../queries/lookup.js';
