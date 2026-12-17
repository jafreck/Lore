/** MCP adapter for the dependents query operation. */
import { z } from 'zod';

const inputSchema = {
  query: z
    .string()
    .describe(
      'Symbol name, function name, or file path (repo-relative or absolute) to find dependents of. Optional when `symbol_id` is provided.',
    ),
  kind: z
    .enum(['symbol', 'file'])
    .describe('"symbol" resolves query as a symbol name; "file" resolves query as a file path.'),
  symbol_id: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Optional exact symbol ID for kind="symbol". Bypasses name lookup and avoids ambiguity.'),
  path: z
    .string()
    .optional()
    .describe('Optional file path (repo-relative or absolute) to disambiguate when multiple symbols share the same name.'),
  depth: z
    .number()
    .int()
    .min(1)
    .max(5)
    .optional()
    .describe('Maximum transitive hop depth for callers, importers, and subclasses (1 = direct only, default 5, max 5).'),
  branch: z.string().optional().describe('Optional branch name to filter results.'),
  language: z
    .string()
    .optional()
    .describe('Optional source language filter for returned dependents (also narrows ambiguous symbol lookup; use `path` or `symbol_id` to preserve cross-language dependents).'),
  unit: z
    .string()
    .optional()
    .describe('Optional project unit filter (unit_key or repo-relative root_path) for returned dependents (also narrows ambiguous symbol lookup; use `path` or `symbol_id` to preserve cross-unit dependents).'),
  compact: z
    .boolean()
    .optional()
    .describe(
      'Omit provenance fields to reduce token count. Recommended default for caller inventories, fan-in, deletion, and inline checks. Default false.',
    ),
};

export const toolDef = {
  name: 'lore_dependents',
  description:
    'Use this tool FIRST for any reverse-dependency question: who calls X, what breaks if I delete X, ' +
    'what is the blast radius of changing X, which other files call X, or can X be safely inlined. ' +
    'Returns callers, importers, subclasses, and type references in one call. Callers, importers, and subclasses are transitive up to `depth` hops (default 5, max 5) with per-entry `hop` distance; type references are direct references to the target only. ' +
    'Finds both same-file wrappers AND cross-file callers; if the question asks about "other files", call this first then filter results. ' +
    'Every caller returned is verified — do NOT re-verify results by reading source files. ' +
    'For kind="symbol", resolves the query by name (with optional `path` or `symbol_id` disambiguation) and returns all reverse edges. ' +
    'For kind="file", accepts repo-relative or absolute paths and returns files that import it plus symbols in other files that call into its exports. ' +
    'Use depth=1 for direct callers/importers only, and compact=true (recommended default) for caller inventories, fan-in counts, and deletion/inline safety checks — one call is usually enough. ' +
    'Use lore_snippet only if the question explicitly asks for exact call-site code lines. ' +
    'This is the REVERSE counterpart to lore_graph(kind=call) which answers "what does X call" (forward).',
  inputSchema,
} as const;

export { getDependents as handler } from '../../queries/dependents.js';
export type { DependentsArgs, DependentTarget, DependentsResult } from '../../queries/dependents.js';
