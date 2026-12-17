/**
 * @module lore-server/server
 *
 * Knowledge-base MCP server factory (`createLoreMcpServer()`).
 *
 * MCP tools exposed:
 *   lore_architecture — codebase overview, module clusters, hubs, entry points, cycles, components
 *   lore_lookup       — symbol / file lookup
 *   lore_graph        — call / import / inheritance / type-dependency graph queries
 *   lore_search       — structural, semantic, and fused symbol search
 *   lore_snippet      — source-code snippet extraction by path or symbol_id
 *   lore_blame        — git blame metadata for file lines
 *   lore_history      — git commit history queries
 *   lore_diff         — symbol diff between indexed branches
 *   lore_trace        — call-path tracing with source snippets
 *   lore_cohesion     — directory cohesion and instability ranking
 *   lore_structure    — directory import-graph anomaly analysis
 *   lore_dependents   — reverse-dependency / blast-radius queries
 *   lore_metrics      — complexity metrics ranking for callable symbols
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Database } from '../db/read-only.js';
import { assertLoreSchemaCompatible } from '../db/schema-info.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { getLogger, type LoreLogger } from '../logger.js';
import { LORE_VERSION } from '../validation/fingerprint.js';
import type { SearchObserver } from './tools/search.js';
import { buildToolModules, registerTools } from './tool-registry.js';

export { registerTools } from './tool-registry.js';
export type { ToolModule, ToolDefinition } from './tool-registry.js';
export type { SearchObservation, SearchObserver } from '../queries/search.js';

const LORE_MCP_INSTRUCTIONS =
  'Lore provides compiler/LSP-derived structural code intelligence over a persisted SQLite knowledge base. ' +
  'All tools accept either repo-relative or absolute paths. Recommended workflow: ' +
  '(1) Start with `lore_architecture` (mode="overview") to understand modules, hubs, entry points, and cycles; ' +
  '(2) Discover symbols/files with `lore_lookup` or `lore_search`; ' +
  '(3) Answer reverse impact ("who calls/imports/extends X?") with `lore_dependents` (use depth=1 for direct only); ' +
  '(4) Traverse forward/inbound edges with `lore_graph` (anchors by name/path or ID, configurable depth); ' +
  '(5) Trace execution with source via `lore_trace` or fetch exact bodies via `lore_snippet` (by path or symbol_id); ' +
  '(6) Inspect complexity hotspots with `lore_metrics`, directory coupling with `lore_cohesion`/`lore_structure`, branch diffs with `lore_diff`, and git context with `lore_history`/`lore_blame`.';

// ─── Server options ───────────────────────────────────────────────────────────

/** Optional configuration for `createLoreMcpServer`. */
export interface LoreServerOptions {
  /** Callback invoked after every `lore_search` call with query/mode/latency/result metadata. */
  searchObserver?: SearchObserver;
  /** Logger instance. Falls back to the global logger when omitted. */
  logger?: LoreLogger;
}

// ─── Server factory ───────────────────────────────────────────────────────────

/**
 * Create and return a fully-configured `McpServer` with all Lore tools registered.
 *
 * @param db       Read-only SQLite connection to the knowledge-base.
 * @param embedder Optional live embedding provider for semantic/fused search.
 * @param options  Optional server configuration (e.g. search observer).
 */
export async function createLoreMcpServer(
  db: Database.Database,
  embedder?: EmbeddingProvider,
  options?: LoreServerOptions,
): Promise<McpServer> {
  const log = options?.logger ?? getLogger();

  // Programmatic callers must not be able to bypass the same compatibility
  // gate used by the CLI. This runs before tools are registered or readiness
  // can be signalled.
  assertLoreSchemaCompatible(db, 'Lore MCP server');

  const server = new McpServer(
    { name: 'lore-server', version: LORE_VERSION },
    { capabilities: { tools: {} }, instructions: LORE_MCP_INSTRUCTIONS },
  );

  const toolModules = buildToolModules();
  registerTools(server, toolModules, { db, embedder, searchObserver: options?.searchObserver, logger: log });

  return server;
}
