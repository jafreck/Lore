/** MCP adapter for the search query operation. */
import { z } from 'zod';

const inputSchema = {
  query: z.string().describe('Search query string.'),
  mode: z.enum(['structural', 'semantic', 'fused']).optional().describe('Search mode (default: "structural").'),
  limit: z.number().optional().describe('Maximum number of results to return (default 20).'),
  path_prefix: z.string().optional().describe('Optional source file path prefix filter for symbol results.'),
  language: z.string().optional().describe('Optional source language filter for symbol results.'),
  unit: z.string().optional().describe('Optional project unit filter (unit_key or repo-relative root_path).'),
  kind: z.string().optional().describe('Optional symbol kind filter for symbol results.'),
  branch: z
    .string()
    .optional()
    .describe('Optional branch to filter results. Query-time retrieval uses SQLite-only persisted data.'),
};

export const toolDef = {
  name: 'lore_search',
  description:
    'Search the knowledge-base index for symbols matching a natural-language or code query. ' +
    'mode="structural" uses BM25 FTS5 (fast, exact-ish). ' +
    'mode="semantic" uses cosine similarity over embedding vectors (requires indexed embeddings). ' +
    'mode="fused" combines both with Reciprocal Rank Fusion (RRF k=60).',
  inputSchema,
} as const;

export { searchSymbols as handler, clearQueryEmbeddingCache } from '../../queries/search.js';
export type { SearchArgs, SearchObservation, SearchObserver, SearchResult, SearchSymbolResult, SearchResultItem } from '../../queries/search.js';
