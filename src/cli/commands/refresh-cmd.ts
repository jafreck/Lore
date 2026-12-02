/**
 * @module cli/commands/refresh-cmd
 *
 * Handler for the `lore refresh` subcommand (includes watch/poll modes).
 */

import {
  parseCliArgs,
  usage,
  explicitLspEnabled,
  explicitScipEnabled,
  executionOptionsFromArgs,
  historyOptionFromArgs,
  walkerConfigFromArgs,
} from '../args.js';
import type { LoreLogger } from '../../logger.js';

export async function runRefreshCommand(args: string[], log: LoreLogger): Promise<void> {
  const parsedArgs = parseCliArgs(args, 'refresh');
  const dbPath = parsedArgs.value('--db');
  const rootDir = parsedArgs.value('--root');

  if (!dbPath || !rootDir) {
    console.error('Error: --db <path> and --root <dir> are required for the refresh subcommand.\n');
    usage();
    return;
  }

  const watchMode = parsedArgs.has('--watch');
  const pollMode = parsedArgs.has('--poll');
  const lspEnabled = explicitLspEnabled(parsedArgs);
  const scipEnabled = explicitScipEnabled(parsedArgs);
  const history = historyOptionFromArgs(parsedArgs);

  const embeddingModel = parsedArgs.value('--embedding-model');
  const embeddingPreference = parsedArgs.has('--no-embeddings')
    ? false
    : (parsedArgs.has('--embeddings') || embeddingModel !== undefined ? true : undefined);
  const walkerConfig = walkerConfigFromArgs(parsedArgs, rootDir);
  const refreshOptions = {
    ...(embeddingPreference !== undefined && { embeddings: embeddingPreference }),
    execution: executionOptionsFromArgs(parsedArgs),
    ...(embeddingModel && { embeddingModel }),
    ...(lspEnabled !== undefined && { lsp: lspEnabled }),
    ...(scipEnabled !== undefined && { scip: scipEnabled }),
    ...(history && { history }),
  };

  // Build an optional long-lived embedder for watch/poll modes.
  const { IndexBuilder } = await import('../../indexer/index.js');
  const builder = new IndexBuilder(dbPath, walkerConfig, undefined, refreshOptions);

  if (watchMode || pollMode) {
    const configuration = await builder.resolveConfiguration();
    const { LoreRuntime } = await import('../../runtime.js');
    const runtime = new LoreRuntime({
      dbPath,
      rootDir,
      walkerConfig,
      lsp: configuration.lsp,
      scip: configuration.scip,
      execution: refreshOptions.execution,
      history: history ?? false,
      ...(embeddingPreference !== undefined && { embeddings: embeddingPreference }),
      embeddingModel: embeddingModel ?? undefined,
      refreshMode: watchMode ? 'watch' : 'poll',
    }, log);

    await runtime.start();
    runtime.installSignalHandlers();
  } else {
    // Manual refresh: hash persisted effective files and update only actual
    // creations, content changes, and deletions. An uninitialized database is
    // reconciled through the same atomic full-build path.
    await builder.refresh();

    process.stderr.write(
      JSON.stringify({ level: 'info', source: 'cli', message: 'refresh complete', rootDir }) + '\n',
    );
  }
}
