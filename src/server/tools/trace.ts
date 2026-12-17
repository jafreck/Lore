/** MCP adapter for the trace query operation. */
import { z } from 'zod';

const inputSchema = {
  from: z.number().optional().describe('Symbol ID to start the trace from (forward trace).'),
  from_name: z
    .string()
    .optional()
    .describe('Symbol name to start the trace from. Use `from_path`, `from_unit`, or `language` to disambiguate if multiple symbols share the name.'),
  from_path: z.string().optional().describe('Optional file path (repo-relative or absolute) to disambiguate `from_name`.'),
  from_unit: z
    .string()
    .optional()
    .describe('Optional project unit (unit_key or repo-relative root_path) to disambiguate `from_name` across multiple compilation units in the same language without restricting cross-unit trace traversal.'),
  to: z
    .number()
    .optional()
    .describe(
      'Optional target symbol ID. When provided, returns the shortest call path from `from` to `to` instead of a full forward trace.',
    ),
  to_name: z.string().optional().describe('Optional target symbol name. Use `to_path`, `to_unit`, or `language` to disambiguate if needed.'),
  to_path: z.string().optional().describe('Optional file path (repo-relative or absolute) to disambiguate `to_name`.'),
  to_unit: z
    .string()
    .optional()
    .describe('Optional project unit (unit_key or repo-relative root_path) to disambiguate `to_name` across multiple compilation units in the same language without restricting cross-unit trace traversal.'),
  depth: z.number().min(1).max(10).optional().describe('Max call depth to trace (default 5, max 10).'),
  max_nodes: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Maximum number of nodes to include in a forward trace (default 50, max 200).'),
  max_source_lines: z
    .number()
    .optional()
    .describe(
      'Max source lines per step (default 50). Larger functions are truncated with a comment indicating remaining lines.',
    ),
  branch: z.string().optional().describe('Optional branch name to filter symbols and call edges.'),
  language: z
    .string()
    .optional()
    .describe(
      'Optional source language (e.g. "typescript", "python", "go"). Disambiguates `from_name`/`to_name` and scopes traced callees to that language\'s ecosystem while allowing cross-unit calls.',
    ),
};

export const toolDef = {
  name: 'lore_trace',
  description:
    'Trace an execution path from an entry point (symbol ID or symbol name) and ' +
    'return an ordered call sequence with source code for each step. Designed for ' +
    'reasoning about data flow, config propagation, and side effects. ' +
    'Use `language` to separate polyglot ecosystems, and `from_path`/`to_path` or `from_unit`/`to_unit` ' +
    'to disambiguate duplicate symbol names across multiple compilation units in the same language without clipping cross-unit calls. ' +
    'Use `max_nodes` to bound forward traces on high-fan-out entry points.',
  inputSchema,
} as const;

export { traceCalls as handler } from '../../queries/trace.js';
export type { TraceArgs, TraceStep, TraceResult } from '../../queries/trace.js';
