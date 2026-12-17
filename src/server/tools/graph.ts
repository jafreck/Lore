/** MCP adapter for the graph query operation. */
import { z } from 'zod';

const inputSchema = {
  kind: z
    .enum(['call', 'import', 'inheritance', 'type_dependency'])
    .describe(
      '"call" returns symbol → callee edges; "import" returns file → imported-file edges; ' +
        '"inheritance" returns symbol → base-symbol edges; ' +
        '"type_dependency" returns symbol → referenced-type edges.',
    ),
  source_id: z
    .number()
    .optional()
    .describe(
      'Optional. If provided, only edges whose source matches this id are returned (outbound edges).',
    ),
  source_name: z
    .string()
    .optional()
    .describe(
      'Optional. Symbol name (or file path for kind="import") to anchor outbound traversal without needing a prior lookup for source_id.',
    ),
  source_path: z
    .string()
    .optional()
    .describe(
      'Optional file path (repo-relative or absolute) to disambiguate `source_name` for symbol graphs.',
    ),
  target_id: z
    .number()
    .optional()
    .describe(
      'Optional. If provided, only edges whose target matches this id are returned (inbound edges). ' +
        'For kind="call": find all callers of a symbol. For kind="import": find all importers of a file. ' +
        'For kind="inheritance": find all classes that extend/implement a base. ' +
        'For kind="type_dependency": find all symbols that reference a type.',
    ),
  target_name: z
    .string()
    .optional()
    .describe(
      'Optional. Symbol name (or file path for kind="import") to anchor inbound traversal without needing a prior lookup for target_id.',
    ),
  target_path: z
    .string()
    .optional()
    .describe(
      'Optional file path (repo-relative or absolute) to disambiguate `target_name` for symbol graphs.',
    ),
  depth: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('Maximum transitive hop depth when anchored (1 = direct edges only, default 5, max 5).'),
  compact: z
    .boolean()
    .optional()
    .describe(
      'If true, omit provenance fields (line, character, resolution_method, definition_path/line/character) ' +
        'from edge records. IDs, names, hop, and call_kind/ref_kind are preserved. Default false.',
    ),
  branch: z.string().optional().describe('Optional branch name to filter edges by source branch.'),
  language: z
    .string()
    .optional()
    .describe('Optional source language filter (e.g. "typescript", "python"); also narrows ambiguous anchor names (use `source_path`/`target_path` or IDs for cross-language edges).'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (unit_key or repo-relative root_path); also narrows ambiguous anchor names (use `source_path`/`target_path` or IDs for cross-unit edges).'),
  mode: z
    .enum(['structural', 'semantic'])
    .optional()
    .describe('Query mode. "structural" (default) returns edges only; "semantic" also returns related nodes.'),
  query: z
    .string()
    .optional()
    .describe(
      'Natural-language text query for semantic mode (embedded automatically when a query-time embedder is available).',
    ),
  query_vector: z
    .array(z.number())
    .optional()
    .describe('Precomputed embedding vector used by semantic mode to find related nodes.'),
  semantic_limit: z
    .number()
    .optional()
    .describe('Maximum semantic related nodes to evaluate (default min(limit, 20)).'),
  semantic_max_distance: z
    .number()
    .optional()
    .describe('Optional maximum embedding distance threshold for semantic matches.'),
};

export const toolDef = {
  name: 'lore_graph',
  description:
    'Query call, import, inheritance, or type dependency graph edges stored in the knowledge-base index. ' +
    'Set `kind` to "call", "import", "inheritance", or "type_dependency". ' +
    'Anchor by ID (`source_id`/`target_id`) OR directly by name/path (`source_name`/`target_name` with optional `source_path`/`target_path` for disambiguation). ' +
    'Use `depth` (1..5, default 5) to control transitive expansion — set depth=1 for direct edges only. Anchored edges include their 1-based `hop` distance. ' +
    'Each stored edge includes its resolution provenance when compact=false; use that method to assess confidence. ' +
    'Set compact=true to omit provenance fields (line numbers, resolution details) and reduce token count. ' +
    'Optionally set mode="semantic" with `query` (natural-language text) or `query_vector` to retrieve semantically related symbols alongside edges.',
  inputSchema,
} as const;

export { queryGraph as handler } from '../../queries/graph.js';
export type { GraphArgs, GraphEdge, CompactGraphEdge, GraphResult, GraphSemanticNode } from '../../queries/graph.js';
