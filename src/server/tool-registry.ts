/**
 * @module lore-server/tool-registry
 *
 * Single-source tool registration. Each MCP tool module exports a `toolDef`
 * with its name, description, and direct Zod `inputSchema` shape, plus a
 * `handler(db, args, ...)` query adapter. Built-ins are wired to `ReadIndex`;
 * the registry registers all 13 with a standard `loggedHandler` wrapper.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodType } from 'zod';
import { getFreshness } from '../db/read-only.js';
import type { LoreLogger } from '../logger.js';
import type { Freshness, ReadIndex } from '../services/contracts.js';
import { getReadIndexResources } from '../services/read-index.js';
import * as architecture from './tools/architecture.js';
import * as blame from './tools/blame.js';
import * as cohesion from './tools/cohesion.js';
import * as dependents from './tools/dependents.js';
import * as diff from './tools/diff.js';
import * as graph from './tools/graph.js';
import * as history from './tools/history.js';
import * as lookup from './tools/lookup.js';
import * as metrics from './tools/metrics.js';
import * as search from './tools/search.js';
import * as snippet from './tools/snippet.js';
import * as structure from './tools/structure.js';
import * as trace from './tools/trace.js';
import type { SearchObserver } from './tools/search.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Direct Zod raw-shape accepted by `McpServer.tool()`. */
export type ToolInputShape = Record<string, ZodType>;

/** The shape that every tool file exports as `toolDef`. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ToolInputShape;
}

/**
 * Descriptor registered with the tool registry.
 *
 * `handlerFactory` is a function that produces the concrete handler from the
 * shared session dependencies.
 */
export interface ToolModule {
  def: ToolDefinition;
  handlerFactory: (deps: ToolDependencies) => (args: unknown) => unknown | Promise<unknown>;
}

export interface ToolDependencies {
  read: ReadIndex;
  logger: LoreLogger;
  searchObserver?: SearchObserver;
}

export function requireReadIndex(read: unknown): asserts read is ReadIndex {
  const candidate = read as Partial<ReadIndex> | null | undefined;
  if (!candidate || typeof candidate !== 'object'
    || [candidate.catalog, candidate.graph, candidate.search, candidate.architecture, candidate.health, candidate.git]
      .some(service => !service || typeof service !== 'object')
    || typeof candidate.health?.schema !== 'function'
    || typeof candidate.close !== 'function') {
    throw new Error('ReadIndex required; use openReadIndex()');
  }
}

function createToolModule<A>(
  def: ToolDefinition,
  factory: (deps: ToolDependencies) => (args: A) => unknown | Promise<unknown>,
): ToolModule {
  return {
    def,
    handlerFactory: (deps) => {
      const fn = factory(deps);
      return (args) => fn(args as A);
    },
  };
}

// ─── Logged handler wrapper ───────────────────────────────────────────────────

function freshnessBranch(tool: string, args: unknown, result: unknown): string | undefined {
  if (tool === 'lore_diff' && result && typeof result === 'object' && 'new_branch' in result
    && typeof result.new_branch === 'string') return result.new_branch;
  if (tool === 'lore_diff' && args && typeof args === 'object' && 'new_branch' in args
    && typeof args.new_branch === 'string') return args.new_branch;
  if (args && typeof args === 'object' && 'branch' in args && typeof args.branch === 'string') return args.branch;
  return undefined;
}

function serviceFreshness(freshness: Freshness): Record<string, unknown> {
  return {
    source: freshness.dirtyFiles > 0 ? 'mixed' : freshness.source === 'empty' ? 'baseline' : freshness.source,
    baseline_age_s: freshness.baselineAgeSeconds ?? 0,
    dirty_file_count: freshness.dirtyFiles,
    overlay_symbol_less_files: freshness.overlaySymbolLessFiles,
    overlay_symbol_less_paths: freshness.overlaySymbolLessPaths,
  };
}

function toolFreshness(read: ReadIndex, branch?: string): ReturnType<typeof getFreshness> | Record<string, unknown> | undefined {
  const db = getReadIndexResources(read)?.db;
  if (db) return getFreshness(db, branch);
  return serviceFreshness(read.health.freshness(branch === undefined ? undefined : { branch }));
}

/**
 * Wrap an MCP tool handler with structured logging.
 * Captures request args, response, timing, and success/error status.
 */
function loggedHandler<A>(
  toolName: string,
  fn: (args: A) => unknown | Promise<unknown>,
  log: LoreLogger,
  read?: ReadIndex,
): (args: A) => Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  return async (args: A) => {
    const start = performance.now();
    try {
      let result = await fn(args);
      const durationMs = Math.round((performance.now() - start) * 100) / 100;

      // Inject freshness metadata into the response if result is an object.
      if (read && result && typeof result === 'object' && !Array.isArray(result)) {
        const objectResult = result;
        const branch = freshnessBranch(toolName, args, objectResult);
        try {
          const freshness = toolFreshness(read, branch);
          if (freshness) result = { ...objectResult, freshness };
        } catch { /* Freshness unavailable. */ }
      }

      log.toolCall({
        tool: toolName,
        requestBody: args,
        responseBody: result,
        status: 'success',
        durationMs,
      });
      return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
    } catch (err) {
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      const errorMessage = err instanceof Error ? err.message : String(err);
      log.toolCall({
        tool: toolName,
        requestBody: args,
        status: 'error',
        durationMs,
        error: errorMessage,
      });
      throw err;
    }
  };
}

// ─── Registry ─────────────────────────────────────────────────────────────────

/** Register all tool modules onto the MCP server. */
export function registerTools(
  server: McpServer,
  modules: ToolModule[],
  deps: ToolDependencies,
): void {
  requireReadIndex(deps?.read);
  for (const mod of modules) {
    const handler = mod.handlerFactory(deps);
    server.tool(
      mod.def.name,
      mod.def.description,
      mod.def.inputSchema,
      loggedHandler(mod.def.name, handler, deps.logger, deps.read),
    );
  }
}

// ─── Tool module declarations ─────────────────────────────────────────────────

/** Builds the complete list of tool modules to register. */
export function buildToolModules(): ToolModule[] {
  return [
    createToolModule<architecture.ArchitectureArgs | undefined>(
      architecture.toolDef,
      (deps) => (args) => deps.read.architecture.analyze(args ?? {}),
    ),
    createToolModule<lookup.LookupArgs>(
      lookup.toolDef,
      (deps) => (args) => deps.read.search.lookup(args),
    ),
    createToolModule<graph.GraphArgs>(
      graph.toolDef,
      (deps) => (args) => deps.read.graph.edges(args),
    ),
    createToolModule<search.SearchArgs>(
      search.toolDef,
      (deps) => (args) => deps.read.search.symbols(args, deps.searchObserver),
    ),
    createToolModule<snippet.SnippetArgs>(
      snippet.toolDef,
      (deps) => (args) => deps.read.catalog.snippet(args),
    ),
    createToolModule<blame.BlameArgs>(
      blame.toolDef,
      (deps) => (args) => deps.read.git.blame(args),
    ),
    createToolModule<history.HistoryArgs>(
      history.toolDef,
      (deps) => (args) => deps.read.git.history(args),
    ),
    createToolModule<trace.TraceArgs>(
      trace.toolDef,
      (deps) => (args) => deps.read.graph.trace(args),
    ),
    createToolModule<diff.DiffArgs>(
      diff.toolDef,
      (deps) => (args) => deps.read.catalog.diff(args),
    ),
    createToolModule<cohesion.CohesionArgs | undefined>(
      cohesion.toolDef,
      (deps) => (args) => deps.read.architecture.cohesion(args ?? {}),
    ),
    createToolModule<structure.StructureArgs>(
      structure.toolDef,
      (deps) => (args) => deps.read.architecture.structure(args),
    ),
    createToolModule<dependents.DependentsArgs>(
      dependents.toolDef,
      (deps) => (args) => deps.read.graph.dependents(args),
    ),
    createToolModule<metrics.MetricsArgs | undefined>(
      metrics.toolDef,
      (deps) => (args) => deps.read.architecture.metrics(args ?? {}),
    ),
  ];
}
