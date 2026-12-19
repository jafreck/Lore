/**
 * @module queries/trace
 *
 * Query operation: trace an execution path from an entry point and return an ordered
 * call sequence with source code inlined — a self-contained reasoning bundle
 * for callers.
 *
 * Entry modes:
 *   1. Symbol ID:   `from=symbolId`
 *   2. Symbol name: `from_name="handleCreateUser"`
 *   3. Point-to-point: `from` + `to` (BFS shortest path)
 */

import type { Database } from '../db/read-only.js';
import type { TraceArgs } from './types.js';
import { batches, clampInt, placeholders, uniqueIds } from '../db/queries/helpers.js';
import { getLanguagesInEcosystem } from '../languages/registry.js';
import { storageLineToPresentation } from '../source-coordinates.js';
import { resolveSymbolAnchor } from '../paths.js';
import { GraphStore } from '../db/queries/graph.js';
import { depthFirst, shortestPath } from './graph-traversal.js';

// ─── Types ────────────────────────────────────────────────────────────────────

export type { TraceArgs } from './types.js';

export interface TraceStep {
  depth: number;
  symbol_id: number;
  name: string;
  kind: string;
  file_path: string;
  language?: string;
  unit?: string;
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
  language: string;
  unit_key: string | null;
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
  role: 'from' | 'to',
  branch?: string,
  filePath?: string,
  language?: string,
  unit?: string,
): number {
  const pathHint = filePath ? ` in "${filePath}"` : '';
  if (!name.trim()) throw new Error(`Symbol not found: "${name}"${pathHint}`);
  return resolveSymbolAnchor(db, {
    name,
    path: filePath,
    branch,
    language,
    unit,
    notFoundMessage: `Symbol not found: "${name}"${pathHint}`,
    ambiguousMessage: (count, candidates) => {
      const locations = candidates
        .slice(0, 5)
        .map((c) => `  id=${c.id} kind=${c.kind} file=${c.file}`)
        .join('\n');
      return `Ambiguous symbol name "${name}" (${count} matches). Provide \`${role}_path\`, \`${role}_unit\`, \`language\`, or a specific symbol ID instead.\n${locations}`;
    },
    ambiguousScopeMismatchMessage: (count, scopeDescription, candidates) => {
      const locations = candidates
        .slice(0, 5)
        .map((c) => `  id=${c.id} kind=${c.kind} file=${c.file}`)
        .join('\n');
      return `Ambiguous symbol name "${name}" (${count} matches, none in ${scopeDescription}). Provide \`${role}_path\`, \`${role}_unit\`, or a specific symbol ID instead.\n${locations}`;
    },
  })!.id;
}

/** Fetch full symbol info with source for a batch of symbol IDs. */
function getSymbolsWithSource(
  db: Database.Database,
  symbolIds: number[],
): Map<number, SymbolWithSource> {
  if (symbolIds.length === 0) return new Map();

  const map = new Map<number, SymbolWithSource>();
  for (const batch of batches(uniqueIds(symbolIds))) {
    const sql = `
    SELECT s.id, s.name, s.kind, f.path AS file_path, f.language AS language,
           u.unit_key AS unit_key,
           s.start_line, s.end_line, s.signature, f.source
      FROM effective_symbols s
      JOIN effective_files f ON f.id = s.file_id
      LEFT JOIN effective_project_units u ON u.id = f.unit_id
     WHERE s.id IN (${placeholders(batch)})`;
    const rows = db.prepare(sql).all(...batch) as SymbolWithSource[];
    for (const row of rows) map.set(row.id, row);
  }
  return map;
}

/** Get outbound call edges for a symbol, optionally scoped to a branch and language ecosystem. */
function getCallees(
  db: Database.Database,
  callerId: number,
  branch?: string,
  allowedLanguages?: readonly string[],
): CalleeEdge[] {
  return new GraphStore(db).outgoingCalls(callerId, { branch, languages: allowedLanguages });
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
    language: sym.language,
    start_line: storageLineToPresentation(sym.start_line),
    end_line: storageLineToPresentation(sym.end_line),
    source: extractSource(sym, maxLines),
  };
  if (sym.unit_key) step.unit = sym.unit_key;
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
  allowedLanguages?: readonly string[],
): { steps: TraceStep[]; truncated: boolean; visitedIds: Set<number> } {
  const { frames: planned, truncated } = depthFirst(entryId, maxDepth, maxNodes,
    (id) => getCallees(db, id, branch, allowedLanguages), (edge) => edge.callee_id);

  // Batch-fetch all symbols with source in one query and build steps in exact DFS pre-order.
  const allIds = planned.map((f) => f.id);
  const symbolMap = getSymbolsWithSource(db, allIds);

  const steps: TraceStep[] = [];
  const emittedIds = new Set<number>();
  for (const frame of planned) {
    const sym = symbolMap.get(frame.id);
    if (!sym) continue;
    emittedIds.add(sym.id);
    steps.push(
      buildStep(sym, frame.depth, maxLines, frame.edge ? storageLineToPresentation(frame.edge.call_line) : undefined, frame.edge?.resolution_method),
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
  allowedLanguages?: readonly string[],
): { steps: TraceStep[]; truncated: boolean; visitedIds: Set<number> } {
  const path = shortestPath(fromId, toId, maxDepth,
    (id) => getCallees(db, id, branch, allowedLanguages), (edge) => edge.callee_id);
  if (!path) {
    throw new Error(
      `No call path found from symbol ${fromId} to symbol ${toId} within depth ${maxDepth}.`,
    );
  }

  const pathIds = path.map((p) => p.id);
  const symbolMap = getSymbolsWithSource(db, pathIds);

  const steps: TraceStep[] = [];
  for (let i = 0; i < path.length; i++) {
    const node = path[i]!;
    const sym = symbolMap.get(node.id);
    if (!sym) continue;
    steps.push(buildStep(sym, i, maxLines, node.edge ? storageLineToPresentation(node.edge.call_line) : undefined, node.edge?.resolution_method));
  }

  return { steps, truncated: false, visitedIds: new Set(pathIds) };
}

// ─── Handler ──────────────────────────────────────────────────────────────────

const DEFAULT_MAX_NODES = 50;
const MAX_ALLOWED_NODES = 200;

export function traceCalls(db: Database.Database, args: TraceArgs): TraceResult {
  const maxDepth = clampInt(args.depth, 5, 1, 10);
  const maxNodes = clampInt(args.max_nodes, DEFAULT_MAX_NODES, 1, MAX_ALLOWED_NODES);
  const maxLines = args.max_source_lines ?? 50;
  const allowedLanguages = args.language ? getLanguagesInEcosystem(args.language) : undefined;

  // Resolve entry point
  let fromId: number | undefined = args.from;
  if (fromId === undefined && args.from_name !== undefined) {
    fromId = resolveSymbolName(db, args.from_name, 'from', args.branch, args.from_path, args.language, args.from_unit);
  }
  if (fromId === undefined) {
    throw new Error('Provide `from` (symbol ID) or `from_name` (symbol name) to start the trace.');
  }

  // Resolve optional target
  let toId: number | undefined = args.to;
  if (toId === undefined && args.to_name !== undefined) {
    toId = resolveSymbolName(db, args.to_name, 'to', args.branch, args.to_path, args.language, args.to_unit);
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
      ? pointToPointTrace(db, fromId, toId, maxDepth, maxLines, args.branch, allowedLanguages)
      : forwardTrace(db, fromId, maxDepth, maxNodes, maxLines, args.branch, allowedLanguages);

  return {
    entry: entryDesc,
    steps,
    truncated,
    total_nodes: visitedIds.size,
  };
}
