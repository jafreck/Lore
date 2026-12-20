/**
 * @module cli/commands/serve-cmd
 *
 * Handler for the `lore mcp` subcommand.
 */

import * as fs from 'node:fs';
import {
  CliArgumentError,
  parseCliArgs,
  usage,
  executionOptionsFromArgs,
  lspOptionsFromArgs,
  explicitScipEnabled,
  walkerConfigFromArgs,
} from '../args.js';
import type { IndexService, ResolvedIndexConfiguration } from '../../services/contracts.js';
import type { LoreLogger } from '../../logger.js';
import { createRuntimeIndexService } from '../../runtime-index-service.js';
import { installRuntimeSignalHandlers } from '../signals.js';

export async function runServeCommand(args: string[], log: LoreLogger): Promise<void> {
  const parsedArgs = parseCliArgs(args, 'mcp');
  const rootDir = parsedArgs.value('--root');
  let dbPath = parsedArgs.value('--db');

  if (!dbPath && !rootDir) {
    console.error('Error: --root <dir> or --db <path> is required for the mcp subcommand.\n');
    usage();
    return;
  }

  // When --root is given without --db, derive a default DB path.
  if (!dbPath) {
    const { join } = await import('node:path');
    dbPath = join(rootDir!, '.lore', 'lore.db');
  }

  const watchMode = parsedArgs.has('--watch');
  const pollMode = parsedArgs.has('--poll');
  if ((watchMode || pollMode) && !rootDir) {
    throw new CliArgumentError('--root <dir> is required when using --watch or --poll with mcp');
  }

  const execution = executionOptionsFromArgs(parsedArgs);
  const lsp = lspOptionsFromArgs(parsedArgs);
  const scip = explicitScipEnabled(parsedArgs);
  if (!rootDir && (lsp !== undefined || scip !== undefined)) {
    throw new CliArgumentError('--root <dir> is required when configuring indexing providers for mcp');
  }
  const walkerConfig = walkerConfigFromArgs(parsedArgs, rootDir ?? '.');
  let configuration: ResolvedIndexConfiguration | null = null;
  let indexService: IndexService | null = null;
  if (rootDir) {
    try {
      indexService = await createRuntimeIndexService(dbPath, walkerConfig, undefined, {
        execution,
        ...(lsp !== undefined && { lsp }),
        ...(scip !== undefined && { scip }),
      });
      configuration = await indexService.resolveConfiguration();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${message}\n`);
      process.exit(1);
      return;
    }
  }

  // Auto-index if the DB does not exist and we have a root directory.
  if (!fs.existsSync(dbPath) && rootDir) {
    log.startup('auto-indexing before mcp start', { dbPath, rootDir });
    process.stderr.write(
      JSON.stringify({ level: 'info', source: 'cli', message: 'auto-indexing repository', rootDir, dbPath }) + '\n',
    );
    const { join } = await import('node:path');
    const dir = join(dbPath, '..');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    await indexService!.build();
    log.startup('auto-index complete', { dbPath });
  } else if (!fs.existsSync(dbPath)) {
    console.error(`Error: database file not found: ${dbPath}\nProvide --root <dir> to auto-index, or create the DB first with \`lore index\`.\n`);
    process.exit(1);
    return;
  }

  log.startup('mcp server initializing', { dbPath });

  // Dynamically import so tree-shaking keeps the MCP server out of the
  // library entry point for consumers who only need the indexer.
  const { StdioServerTransport } = await import(
    '@modelcontextprotocol/sdk/server/stdio.js'
  );

  const { openReadOnly } = await import('../../db/read-only.js');
  const { assertLoreSchemaCompatible } = await import('../../db/schema-info.js');
  const { openReadIndex } = await import('../../services/read-index.js');
  const { createLoreMcpServer } = await import('../../server/server.js');
  const { getLoreMeta } = await import('../../db/meta.js');

  const db = openReadOnly(dbPath);
  let totalFiles: number;
  let totalSymbols: number;
  let totalEdges = 0;
  let commitCount: number | undefined;
  let modelName: string | undefined;
  try {
    assertLoreSchemaCompatible(db, 'Lore MCP server');
    // These exact global counts and persisted model are not exposed by ReadIndex.
    totalFiles = (db.prepare('SELECT COUNT(*) AS cnt FROM effective_files').get() as { cnt: number }).cnt;
    totalSymbols = (db.prepare('SELECT COUNT(*) AS cnt FROM effective_symbols').get() as { cnt: number }).cnt;
    try {
      totalEdges = (db.prepare('SELECT COUNT(*) AS cnt FROM effective_symbol_refs').get() as { cnt: number }).cnt;
    } catch { /* table may not exist */ }
    try {
      commitCount = (db.prepare('SELECT COUNT(*) AS cnt FROM commits').get() as { cnt: number }).cnt;
    } catch { /* commits table may not exist */ }
    modelName = getLoreMeta(db, 'embedding_model');
  } finally {
    db.close();
  }
  const dbSizeBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : undefined;

  // Build optional embedder from model recorded at index time.
  let embedder: import('../../embeddings/embedder.js').EmbeddingProvider | undefined;

  // ── Optional live-index watcher/poller (shares the same embedder) ────
  const { LoreRuntime } = await import('../../runtime.js');
  const runtime = new LoreRuntime({
    dbPath,
    rootDir: rootDir ?? '.',
    walkerConfig,
    ...(indexService && (!(watchMode || pollMode) || !modelName) && { indexService }),
    ...((watchMode || pollMode) && !!modelName && {
      createIndexService: (path, walker, provider, defaults) =>
        createRuntimeIndexService(path, walker, provider, {
          ...defaults, execution,
          ...(lsp !== undefined && { lsp }),
          ...(scip !== undefined && { scip }),
        }),
    }),
    lsp: configuration?.lsp ?? null,
    scip: configuration?.scip ?? null,
    execution,
    history: false,
    embeddingModel: modelName ?? undefined,
    refreshMode: (watchMode && rootDir) ? 'watch' : (pollMode && rootDir) ? 'poll' : 'none',
  }, log);

  await runtime.start();
  embedder = runtime.embedder;

  log.startup('db stats', {
    dbPath,
    dbSizeBytes,
    embeddingModel: modelName ?? null,
    embeddingReady: !!embedder,
    totalFiles,
    totalSymbols,
    totalEdges,
    commitCount,
  });

  const httpMode = parsedArgs.has('--http');
  const port = parsedArgs.int('--port') ?? 0;

  if (httpMode) {
    const { LoreHttpServer } = await import('../../server/http-server.js');
    const httpServer = new LoreHttpServer(dbPath, embedder, undefined, undefined, { port });
    await httpServer.start();
    log.startup('mcp server ready', { transport: 'http', url: httpServer.url });
    process.stdout.write(JSON.stringify(httpServer.mcpConfig, null, 2) + '\n');
    process.stderr.write('READY\n');

    installRuntimeSignalHandlers(runtime, () => httpServer.stop());
    return;
  }

  const read = openReadIndex(dbPath, { embedder, logger: log });
  try {
    const server = await createLoreMcpServer(read, { logger: log });
    const transport = new StdioServerTransport();
    await server.connect(transport);
  } catch (error) {
    read.close();
    throw error;
  }

  log.startup('mcp server ready', { transport: 'stdio' });

  // Signal readiness on stderr so parent processes can detect it.
  process.stderr.write('READY\n');

  installRuntimeSignalHandlers(runtime);
}
