/**
 * @module lore-server/tool-registry
 *
 * Single-source tool registration. Each MCP tool module exports a `toolDef`
 * with its name, description, and direct Zod `inputSchema` shape, plus a
 * legacy `handler(db, args, ...)`. Built-ins are wired to `ReadIndex` in the
 * registry; legacy custom modules can use an explicit adapter. The registry wires all 13 tool modules into the
 * `McpServer` with a standard `loggedHandler` wrapper.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodType } from 'zod';
import { getFreshness, type Database } from '../db/read-only.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { LoreLogger } from '../logger.js';
import type { Freshness, ReadIndex } from '../services/contracts.js';
import { adaptReadIndex, getReadIndexDatabase } from '../services/read-index.js';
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
 * shared session dependencies (db, embedder, etc.).
 */
export interface ToolModule {
  def: ToolDefinition;
  handlerFactory: (deps: ToolDependencies) => (args: unknown) => unknown | Promise<unknown>;
}

export interface ServiceToolDependencies {
  read: ReadIndex;
  logger: LoreLogger;
  searchObserver?: SearchObserver;
  db?: Database.Database;
  embedder?: EmbeddingProvider;
}

/** Legacy custom handlers retain raw access when explicitly adapted. */
export interface LegacyToolDependencies {
  db: Database.Database;
  logger: LoreLogger;
  embedder?: EmbeddingProvider;
  searchObserver?: SearchObserver;
  read?: ReadIndex;
}

export interface LegacyToolModule {
  def: ToolDefinition;
  handlerFactory: (deps: LegacyToolDependencies) => (args: unknown) => unknown | Promise<unknown>;
}

/** Adapt a custom handler that explicitly needs the legacy raw SQLite dependency. */
export function adaptLegacyToolModule(module: LegacyToolModule): ToolModule {
  return {
    def: module.def,
    handlerFactory: (deps) => {
      const db = deps.db ?? (deps.read ? getReadIndexDatabase(deps.read) : undefined);
      if (!db) throw new Error(`Legacy tool "${module.def.name}" requires a database-backed ReadIndex or legacy dependencies.`);
      return module.handlerFactory({ ...deps, db });
    },
  };
}

function createToolModule<A>(
  def: ToolDefinition,
  factory: (deps: ServiceToolDependencies) => (args: A) => unknown | Promise<unknown>,
): ToolModule {
  return {
    def,
    handlerFactory: (deps) => {
      const fn = factory(serviceDependencies(deps));
      return (args) => fn(args as A);
    },
  };
}

/** Dependencies that handler factories may draw from. */
export type ToolDependencies = ServiceToolDependencies | LegacyToolDependencies;

function serviceDependencies(deps: ToolDependencies): ServiceToolDependencies {
  if (deps.read) return { ...deps, read: deps.read };
  if (!deps.db) throw new Error('Tool registration requires a ReadIndex or a legacy database.');
  return { ...deps, db: deps.db, read: adaptReadIndex(deps.db, {
    embedder: deps.embedder, searchObserver: deps.searchObserver, logger: deps.logger,
  }) };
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

function legacyFreshness(freshness: Freshness): Record<string, unknown> {
  return {
    source: freshness.dirtyFiles > 0 ? 'mixed' : freshness.source === 'empty' ? 'baseline' : freshness.source,
    baseline_age_s: freshness.baselineAgeSeconds ?? 0,
    dirty_file_count: freshness.dirtyFiles,
    overlay_symbol_less_files: freshness.overlaySymbolLessFiles,
    overlay_symbol_less_paths: freshness.overlaySymbolLessPaths,
  };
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
        let freshness: ReturnType<typeof getFreshness> | Record<string, unknown> | undefined;
        try {
          freshness = legacyFreshness(read.health.freshness(branch === undefined ? undefined : { branch }));
        } catch { /* Fall back to the legacy database adapter when available. */ }
        const db = getReadIndexDatabase(read);
        if (db) {
          try { freshness = getFreshness(db, branch); } catch { /* Freshness unavailable. */ }
        }
        if (freshness) result = { ...objectResult, freshness };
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
  const normalized = serviceDependencies(deps);
  for (const mod of modules) {
    const handler = mod.handlerFactory(normalized);
    server.tool(
      mod.def.name,
      mod.def.description,
      mod.def.inputSchema,
      loggedHandler(mod.def.name, handler, deps.logger, normalized.read),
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
