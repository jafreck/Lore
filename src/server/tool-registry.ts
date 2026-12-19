/**
 * @module lore-server/tool-registry
 *
 * Single-source tool registration. Each MCP tool module exports a `toolDef`
 * with its name, description, and direct Zod `inputSchema` shape, plus a
 * `handler(db, args, ...)`. The registry wires all 13 tool modules into the
 * `McpServer` with a standard `loggedHandler` wrapper.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ZodType } from 'zod';
import { getFreshness, type Database } from '../db/read-only.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { LoreLogger } from '../logger.js';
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

/** Dependencies that handler factories may draw from. */
export interface ToolDependencies {
  db: Database.Database;
  embedder?: EmbeddingProvider;
  searchObserver?: SearchObserver;
  logger: LoreLogger;
}

// ─── Logged handler wrapper ───────────────────────────────────────────────────

/**
 * Wrap an MCP tool handler with structured logging.
 * Captures request args, response, timing, and success/error status.
 */
function loggedHandler<A>(
  toolName: string,
  fn: (args: A) => unknown | Promise<unknown>,
  log: LoreLogger,
  db?: Database.Database,
): (args: A) => Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  return async (args: A) => {
    const start = performance.now();
    try {
      const result = await fn(args);
      const durationMs = Math.round((performance.now() - start) * 100) / 100;

      // Inject freshness metadata into the response if result is an object.
      if (db && result && typeof result === 'object' && !Array.isArray(result)) {
        try {
          const input = args && typeof args === 'object' ? args as Record<string, unknown> : {};
          const branch = toolName === 'lore_diff' ? input.new_branch : input.branch;
          (result as Record<string, unknown>).freshness = getFreshness(
            db,
            typeof branch === 'string' ? branch : undefined,
          );
        } catch {
          // Freshness unavailable — skip silently.
        }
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
  for (const mod of modules) {
    const handler = mod.handlerFactory(deps);
    server.tool(
      mod.def.name,
      mod.def.description,
      mod.def.inputSchema,
      loggedHandler(mod.def.name, handler, deps.logger, deps.db),
    );
  }
}

// ─── Tool module declarations ─────────────────────────────────────────────────

/** Builds the complete list of tool modules to register. */
export function buildToolModules(): ToolModule[] {
  return [
    createToolModule<architecture.ArchitectureArgs | undefined>(
      architecture.toolDef,
      (deps) => (args) => architecture.handler(deps.db, args ?? {}),
    ),
    createToolModule<lookup.LookupArgs>(
      lookup.toolDef,
      (deps) => (args) => lookup.handler(deps.db, args, deps.embedder),
    ),
    createToolModule<graph.GraphArgs>(
      graph.toolDef,
      (deps) => (args) => graph.handler(deps.db, args, deps.embedder),
    ),
    createToolModule<search.SearchArgs>(
      search.toolDef,
      (deps) => (args) => search.handler(deps.db, args, deps.embedder, deps.searchObserver),
    ),
    createToolModule<snippet.SnippetArgs>(
      snippet.toolDef,
      (deps) => (args) => snippet.handler(deps.db, args),
    ),
    createToolModule<blame.BlameArgs>(
      blame.toolDef,
      (deps) => (args) => blame.handler(deps.db, args),
    ),
    createToolModule<history.HistoryArgs>(
      history.toolDef,
      (deps) => (args) => history.handler(deps.db, args, deps.embedder),
    ),
    createToolModule<trace.TraceArgs>(
      trace.toolDef,
      (deps) => (args) => trace.handler(deps.db, args),
    ),
    createToolModule<diff.DiffArgs>(
      diff.toolDef,
      (deps) => (args) => diff.handler(deps.db, args),
    ),
    createToolModule<cohesion.CohesionArgs | undefined>(
      cohesion.toolDef,
      (deps) => (args) => cohesion.handler(deps.db, args ?? {}),
    ),
    createToolModule<structure.StructureArgs>(
      structure.toolDef,
      (deps) => (args) => structure.handler(deps.db, args),
    ),
    createToolModule<dependents.DependentsArgs>(
      dependents.toolDef,
      (deps) => (args) => dependents.handler(deps.db, args),
    ),
    createToolModule<metrics.MetricsArgs | undefined>(
      metrics.toolDef,
      (deps) => (args) => metrics.handler(deps.db, args ?? {}),
    ),
  ];
}
