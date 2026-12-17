/**
 * @module cli/commands/refresh-cmd
 *
 * Handler for the `lore refresh` subcommand (includes watch/poll modes).
 */

import {
  commonIndexOptionsFromArgs,
  parseCliArgs,
  usage,
  walkerConfigFromArgs,
} from '../args.js';
import type { LoreLogger } from '../../logger.js';
import { installRuntimeSignalHandlers } from '../signals.js';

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
  const commonOptions = commonIndexOptionsFromArgs(parsedArgs);
  const embeddingPreference = parsedArgs.has('--no-embeddings')
    ? false
    : (parsedArgs.has('--embeddings') || commonOptions.embeddingModel !== undefined ? true : undefined);
  const walkerConfig = walkerConfigFromArgs(parsedArgs, rootDir);

  // Build an optional long-lived embedder for watch/poll modes.
  const { IndexBuilder } = await import('../../indexer/index.js');
  const builder = new IndexBuilder(dbPath, walkerConfig, undefined, {
    ...commonOptions,
    ...(embeddingPreference !== undefined && { embeddings: embeddingPreference }),
  });

  if (watchMode || pollMode) {
    const configuration = await builder.resolveConfiguration();
    const { LoreRuntime } = await import('../../runtime.js');
    const runtime = new LoreRuntime({
      dbPath,
      rootDir,
      walkerConfig,
      lsp: configuration.lsp,
      scip: configuration.scip,
      execution: commonOptions.execution,
      history: commonOptions.history ?? false,
      ...(embeddingPreference !== undefined && { embeddings: embeddingPreference }),
      embeddingModel: commonOptions.embeddingModel,
      refreshMode: watchMode ? 'watch' : 'poll',
    }, log);

    await runtime.start();
    installRuntimeSignalHandlers(runtime);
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
