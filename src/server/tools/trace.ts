/**
 * @module lore-server/tools/trace
 *
 * MCP tool: trace an execution path from an entry point and return an ordered
 * call sequence with source code inlined — a self-contained reasoning bundle
 * for LLM agents.
 *
 * Entry modes:
 *   1. Symbol ID:   `from=symbolId`
 *   2. Symbol name: `from_name="handleCreateUser"`
 *   3. Point-to-point: `from` + `to` (BFS shortest path)
 */

import type { Database } from '../../db/read-only.js';
import { getSymbolsByName } from '../../db/queries/symbols.js';
import { storageLineToPresentation } from '../../source-coordinates.js';
import { resolveIndexedFile } from '../path-resolution.js';

// ─── Tool definition ──────────────────────────────────────────────────────────

export const toolDef = {
  name: 'lore_trace',
  description:
    'Trace an execution path from an entry point (symbol ID or symbol name) and ' +
    'return an ordered call sequence with source code for each step. Designed for ' +
    'reasoning about data flow, config propagation, and side effects. ' +
    'Use `from_path`/`to_path` (repo-relative or absolute) to disambiguate common symbol names, ' +
    'and `max_nodes` to bound forward traces on high-fan-out entry points.',
  inputSchema: {
    type: 'object',
    properties: {
      from: {
        type: 'number',
        description: 'Symbol ID to start the trace from (forward trace).',
      },
      from_name: {
        type: 'string',
        description:
          'Symbol name to start the trace from. Use `from_path` to disambiguate if multiple symbols share the name.',
      },
      from_path: {
        type: 'string',
        description:
          'Optional file path (repo-relative or absolute) to disambiguate `from_name`.',
      },
      to: {
        type: 'number',
        description:
          'Optional target symbol ID. When provided, returns the shortest call path from `from` to `to` instead of a full forward trace.',
      },
      to_name: {
        type: 'string',
        description: 'Optional target symbol name. Use `to_path` to disambiguate if needed.',
      },
      to_path: {
        type: 'string',
        description:
          'Optional file path (repo-relative or absolute) to disambiguate `to_name`.',
      },
      depth: {
        type: 'number',
        description: 'Max call depth to trace (default 5, max 10).',
        minimum: 1,
        maximum: 10,
      },
      max_nodes: {
        type: 'integer',
        description: 'Maximum number of nodes to include in a forward trace (default 50, max 200).',
        minimum: 1,
        maximum: 200,
      },
      max_source_lines: {
        type: 'number',
        description:
          'Max source lines per step (default 50). Larger functions are truncated with a comment indicating remaining lines.',
      },
      branch: {
        type: 'string',
        description: 'Optional branch name to filter symbols and call edges.',
      },
    },
  },
} as const;

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TraceArgs {
  from?: number;
  from_name?: string;
  from_path?: string;
  to?: number;
  to_name?: string;
  to_path?: string;
  depth?: number;
  max_nodes?: number;
  max_source_lines?: number;
  branch?: string;
}

export interface TraceStep {
  depth: number;
  symbol_id: number;
  name: string;
  kind: string;
  file_path: string;
  start_line: number;
  end_line: number;
  signature?: string;
  source: string;
  call_line?: number;
  resolution_method?: string;
}

export interface TraceResult {
  entry: string;
  steps: TraceStep[];
  truncated: boolean;
  total_nodes: number;
}

// ─── Internal DB row types ────────────────────────────────────────────────────

interface SymbolWithSource {
  id: number;
  name: string;
  kind: string;
  file_path: string;
  start_line: number;
  end_line: number;
  signature: string | null;
  source: string;
}

interface CalleeEdge {
  callee_id: number;
  callee_name: string;
  call_line: number;
  resolution_method: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Resolve a symbol name to a single symbol ID, throwing if ambiguous or missing. */
function resolveSymbolName(
  db: Database.Database,
  name: string,
  branch?: string,
  filePath?: string,
): number {
  let rows = getSymbolsByName(db, name, { branch });
  if (filePath?.trim()) {
    const file = resolveIndexedFile(db, filePath, branch);
    rows = file ? rows.filter((r) => r.file_id === file.id) : [];
  }
  if (rows.length === 0) {
    const pathHint = filePath ? ` in "${filePath}"` : '';
    throw new Error(`Symbol not found: "${name}"${pathHint}`);
  }
  if (rows.length > 1) {
    const locations = rows
      .slice(0, 5)
      .map((r) => `  id=${r.id} kind=${r.kind} file=${r.file_path ?? ''}`)
      .join('\n');
    throw new Error(
      `Ambiguous symbol name "${name}" (${rows.length} matches). Provide \`from_path\`/\`to_path\` or a specific symbol ID instead.\n${locations}`,
    );
  }
  return rows[0]!.id;
}

/** Fetch full symbol info with source for a batch of symbol IDs. */
function getSymbolsWithSource(
  db: Database.Database,
  symbolIds: number[],
): Map<number, SymbolWithSource> {
  if (symbolIds.length === 0) return new Map();

  const placeholders = symbolIds.map(() => '?').join(', ');
  const sql = `
    SELECT s.id, s.name, s.kind, f.path AS file_path,
           s.start_line, s.end_line, s.signature, f.source
      FROM effective_symbols s
      JOIN effective_files f ON f.id = s.file_id
     WHERE s.id IN (${placeholders})`;

  const rows = db.prepare(sql).all(...symbolIds) as Array<{
    id: number;
    name: string;
    kind: string;
    file_path: string;
    start_line: number;
    end_line: number;
    signature: string | null;
    source: string;
  }>;

  const map = new Map<number, SymbolWithSource>();
  for (const row of rows) {
    map.set(row.id, row);
  }
  return map;
}

/** Get outbound call edges for a symbol, optionally scoped to a branch. */
function getCallees(db: Database.Database, callerId: number, branch?: string): CalleeEdge[] {
  if (branch !== undefined) {
    return db
      .prepare(
        `SELECT edge.callee_id, edge.callee_name, edge.call_line, edge.resolution_method
           FROM effective_symbol_refs edge
           JOIN effective_symbols caller ON caller.id = edge.caller_id
           JOIN effective_files f_caller ON f_caller.id = caller.file_id
           JOIN effective_symbols target ON target.id = edge.callee_id
           JOIN effective_files f_target ON f_target.id = target.file_id
          WHERE edge.caller_id = ?
            AND edge.callee_id IS NOT NULL
            AND f_caller.branch = ?
            AND f_target.branch = ?
          ORDER BY edge.call_line ASC`,
      )
      .all(callerId, branch, branch) as CalleeEdge[];
  }
  return db
    .prepare(
      `SELECT callee_id, callee_name, call_line, resolution_method
         FROM effective_symbol_refs edge
         JOIN effective_symbols target ON target.id = edge.callee_id
        WHERE caller_id = ? AND callee_id IS NOT NULL
        ORDER BY call_line ASC`,
    )
    .all(callerId) as CalleeEdge[];
}

/** Extract source lines for a symbol, applying truncation. */
function extractSource(sym: SymbolWithSource, maxLines: number): string {
  const allLines = sym.source.split('\n');
  const start = Math.max(0, sym.start_line);
  const end = Math.min(allLines.length, sym.end_line + 1);
  const lines = allLines.slice(start, end);

  if (lines.length <= maxLines) {
    return lines.join('\n');
  }

  const truncated = lines.slice(0, maxLines);
  const remaining = lines.length - maxLines;
  truncated.push(`// ... (${remaining} more lines)`);
  return truncated.join('\n');
}

/**
 * Build a TraceStep from a symbol, with optional caller context.
 */
function buildStep(
  sym: SymbolWithSource,
  depthLevel: number,
  maxLines: number,
  callLine?: number,
  resolutionMethod?: string,
): TraceStep {
  const step: TraceStep = {
    depth: depthLevel,
    symbol_id: sym.id,
    name: sym.name,
    kind: sym.kind,
    file_path: sym.file_path,
    start_line: storageLineToPresentation(sym.start_line),
    end_line: storageLineToPresentation(sym.end_line),
    source: extractSource(sym, maxLines),
  };
  if (sym.signature) step.signature = sym.signature;
  if (callLine !== undefined) step.call_line = callLine;
  if (resolutionMethod !== undefined) step.resolution_method = resolutionMethod;
  return step;
}

// ─── DFS forward trace ───────────────────────────────────────────────────────

function forwardTrace(
  db: Database.Database,
  entryId: number,
  maxDepth: number,
  maxNodes: number,
  maxLines: number,
  branch?: string,
): { steps: TraceStep[]; truncated: boolean; visitedIds: Set<number> } {
  let truncated = false;

  interface DfsFrame {
    symbolId: number;
    depthLevel: number;
    callLine?: number;
    resolutionMethod?: string;
  }

  // Single pre-order iterative DFS pass, bounded by maxDepth and maxNodes.
  const planned: DfsFrame[] = [];
  const planStack: DfsFrame[] = [{ symbolId: entryId, depthLevel: 0 }];
  const planVisited = new Set<number>();

  while (planStack.length > 0) {
    const frame = planStack.pop()!;
    if (planVisited.has(frame.symbolId)) continue;
    if (planned.length >= maxNodes) {
      truncated = true;
      break;
    }
    planVisited.add(frame.symbolId);
    planned.push(frame);

    if (frame.depthLevel < maxDepth) {
      const edges = getCallees(db, frame.symbolId, branch);
      // Push in reverse order so first callee is processed first (stack is LIFO)
      for (let i = edges.length - 1; i >= 0; i--) {
        const edge = edges[i]!;
        if (!planVisited.has(edge.callee_id)) {
          planStack.push({
            symbolId: edge.callee_id,
            depthLevel: frame.depthLevel + 1,
            callLine: storageLineToPresentation(edge.call_line),
            resolutionMethod: edge.resolution_method,
          });
        }
      }
    } else if (frame.depthLevel === maxDepth) {
      // Check if there are further edges we're cutting off
      const edges = getCallees(db, frame.symbolId, branch);
      if (edges.some((edge) => !planVisited.has(edge.callee_id))) {
        truncated = true;
      }
    }
  }

  // Batch-fetch all symbols with source in one query and build steps in exact DFS pre-order.
  const allIds = planned.map((f) => f.symbolId);
  const symbolMap = getSymbolsWithSource(db, allIds);

  const steps: TraceStep[] = [];
  const emittedIds = new Set<number>();
  for (const frame of planned) {
    const sym = symbolMap.get(frame.symbolId);
    if (!sym) continue;
    emittedIds.add(sym.id);
    steps.push(
      buildStep(sym, frame.depthLevel, maxLines, frame.callLine, frame.resolutionMethod),
    );
  }

  return { steps, truncated, visitedIds: emittedIds };
}

// ─── BFS point-to-point ──────────────────────────────────────────────────────

function pointToPointTrace(
  db: Database.Database,
  fromId: number,
  toId: number,
  maxDepth: number,
  maxLines: number,
  branch?: string,
): { steps: TraceStep[]; truncated: boolean; visitedIds: Set<number> } {
  // BFS to find shortest path from → to
  const parentMap = new Map<number, { parentId: number; callLine: number; resolutionMethod: string }>();
  const visited = new Set<number>();
  const queue: Array<{ id: number; depth: number }> = [{ id: fromId, depth: 0 }];
  visited.add(fromId);
  let found = false;

  while (queue.length > 0) {
    const { id, depth } = queue.shift()!;
    if (id === toId) {
      found = true;
      break;
    }
    if (depth >= maxDepth) continue;

    const edges = getCallees(db, id, branch);
    for (const edge of edges) {
      if (!visited.has(edge.callee_id)) {
        visited.add(edge.callee_id);
        parentMap.set(edge.callee_id, {
          parentId: id,
          callLine: storageLineToPresentation(edge.call_line),
          resolutionMethod: edge.resolution_method,
        });
        queue.push({ id: edge.callee_id, depth: depth + 1 });
      }
    }
  }

  if (!found) {
    throw new Error(
      `No call path found from symbol ${fromId} to symbol ${toId} within depth ${maxDepth}.`,
    );
  }

  // Reconstruct path from `to` back to `from`
  const path: Array<{ id: number; callLine?: number; resolutionMethod?: string }> = [];
  let current = toId;
  while (current !== fromId) {
    const parent = parentMap.get(current)!;
    path.push({ id: current, callLine: parent.callLine, resolutionMethod: parent.resolutionMethod });
    current = parent.parentId;
  }
  path.push({ id: fromId });
  path.reverse();

  const pathIds = path.map((p) => p.id);
  const symbolMap = getSymbolsWithSource(db, pathIds);

  const steps: TraceStep[] = [];
  for (let i = 0; i < path.length; i++) {
    const node = path[i]!;
    const sym = symbolMap.get(node.id);
    if (!sym) continue;
    steps.push(buildStep(sym, i, maxLines, node.callLine, node.resolutionMethod));
  }

  return { steps, truncated: false, visitedIds: new Set(pathIds) };
}

// ─── Handler ──────────────────────────────────────────────────────────────────

const DEFAULT_MAX_NODES = 50;
const MAX_ALLOWED_NODES = 200;

export function handler(db: Database.Database, args: TraceArgs): TraceResult {
  const maxDepth = Math.max(1, Math.min(args.depth ?? 5, 10));
  const maxNodes = Math.max(1, Math.min(Math.floor(args.max_nodes ?? DEFAULT_MAX_NODES), MAX_ALLOWED_NODES));
  const maxLines = args.max_source_lines ?? 50;

  // Resolve entry point
  let fromId: number | undefined = args.from;
  if (fromId === undefined && args.from_name !== undefined) {
    fromId = resolveSymbolName(db, args.from_name, args.branch, args.from_path);
  }
  if (fromId === undefined) {
    throw new Error('Provide `from` (symbol ID) or `from_name` (symbol name) to start the trace.');
  }

  // Resolve optional target
  let toId: number | undefined = args.to;
  if (toId === undefined && args.to_name !== undefined) {
    toId = resolveSymbolName(db, args.to_name, args.branch, args.to_path);
  }

  // Fetch entry (and optional target) symbol names for the result description
  const lookupIds = toId !== undefined ? [fromId, toId] : [fromId];
  const endpointSymbols = getSymbolsWithSource(db, lookupIds);
  const entrySym = endpointSymbols.get(fromId);
  if (!entrySym) {
    throw new Error(`Entry symbol not found: id=${fromId}`);
  }
  const targetSym = toId !== undefined ? endpointSymbols.get(toId) : undefined;
  const entryDesc = toId !== undefined
    ? `${entrySym.name} → ${targetSym ? targetSym.name : `symbol ${toId}`}`
    : entrySym.name;

  // Dispatch to the appropriate trace strategy
  const { steps, truncated, visitedIds } =
    toId !== undefined
      ? pointToPointTrace(db, fromId, toId, maxDepth, maxLines, args.branch)
      : forwardTrace(db, fromId, maxDepth, maxNodes, maxLines, args.branch);

  return {
    entry: entryDesc,
    steps,
    truncated,
    total_nodes: visitedIds.size,
  };
}
