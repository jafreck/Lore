/**
 * @module lore-server/server
 *
 * Knowledge-base MCP server.
 *
 * Exports `createLoreMcpServer()` and retains a standalone stdio CLI entry
 * point for development/debugging.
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
 *
 * Standalone usage:
 *   node dist/server/server.js --db <path-to-lore.db>
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { fileURLToPath } from 'url';
import { realpathSync } from 'fs';
import {
  openReadOnly,
  type Database,
} from '../db/read-only.js';
import { getLoreMeta } from '../db/schema.js';
import { assertLoreSchemaCompatible } from '../db/schema-info.js';
import { LazyEmbeddingProvider, type EmbeddingProvider } from '../embeddings/embedder.js';
import { getLogger, type LoreLogger } from '../logger.js';
import { LORE_VERSION } from '../validation/fingerprint.js';
import type { SearchObserver } from './tools/search.js';
import { buildToolModules, registerTools } from './tool-registry.js';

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
 * @param dbPath   Path to the DB file, needed by write tools for write access.
 * @param embedder Optional live embedding provider for semantic/fused search.
 * @param options  Optional server configuration (e.g. search observer).
 */
export async function createLoreMcpServer(
  db: Database.Database,
  dbPath: string,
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

  const toolModules = await buildToolModules();
  registerTools(server, toolModules, { db, dbPath, embedder, searchObserver: options?.searchObserver, logger: log });

  return server;
}

// ─── Embedding helper ─────────────────────────────────────────────────────────

/**
 * Read the embedding model stored in `lore_meta` at index time and create a
 * `LazyEmbeddingProvider` for it.  The model is only downloaded and loaded
 * when the first semantic search is performed.
 *
 * Returns `undefined` when no embedding model is recorded in the database.
 */
async function buildEmbedder(db: Database.Database): Promise<EmbeddingProvider | undefined> {
  const modelName = getLoreMeta(db, 'embedding_model');
  if (!modelName) return undefined;

  return new LazyEmbeddingProvider(modelName);
}

// ─── CLI argument parsing ─────────────────────────────────────────────────────

function parseArgs(): { dbPath: string } {
  const args = process.argv.slice(2);
  const dbIdx = args.indexOf('--db');
  if (dbIdx === -1 || !args[dbIdx + 1]) {
    console.error('Usage: lore-server --db <path>');
    process.exit(1);
  }
  return { dbPath: args[dbIdx + 1]! };
}

// ─── Main (standalone CLI) ────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { dbPath } = parseArgs();

  const db = openReadOnly(dbPath);
  const embedder = await buildEmbedder(db);

  const server = await createLoreMcpServer(db, dbPath, embedder);

  // Connect via stdio transport (standalone/debug mode).
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // Signal readiness to the parent process over stderr.
  process.stderr.write('READY\n');
}

// Only run when executed as a standalone script, not when imported as a module.
// Use realpathSync to handle macOS /var → /private/var symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error('Lore server fatal error:', err);
    process.exit(1);
  });
}
