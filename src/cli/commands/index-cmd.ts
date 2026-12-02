/**
 * @module cli/commands/index-cmd
 *
 * Handler for the `lore index` subcommand.
 */

import {
  parseCliArgs,
  usage,
  explicitLspEnabled,
  explicitScipEnabled,
  executionOptionsFromArgs,
  historyOptionFromArgs,
  validationPolicyFromArgs,
  walkerConfigFromArgs,
  scipScopeFromArgs,
} from '../args.js';
import type { LoreLogger } from '../../logger.js';

export async function runIndexCommand(args: string[], _log: LoreLogger): Promise<void> {
  const parsedArgs = parseCliArgs(args, 'index');
  const rootDir = parsedArgs.value('--root');
  const dbPath = parsedArgs.value('--db');
  if (!rootDir) {
    console.error('Error: --root <dir> is required for the index subcommand.\n');
    usage();
    return;
  }
  if (!dbPath) {
    console.error('Error: --db <path> is required for the index subcommand.\n');
    usage();
    return;
  }
  const embeddingModel = parsedArgs.value('--embedding-model');
  const embeddingsEnabled = embeddingModel !== undefined || parsedArgs.has('--embeddings');

  const lspEnabled = explicitLspEnabled(parsedArgs);
  const scipEnabled = explicitScipEnabled(parsedArgs);
  const validation = validationPolicyFromArgs(parsedArgs, { includeScope: true });
  const history = historyOptionFromArgs(parsedArgs);
  const walkerConfig = walkerConfigFromArgs(parsedArgs, rootDir);

  const { IndexBuilder } = await import('../../indexer/index.js');

  // Create an embedding provider when embeddings are enabled.
  let embedder: import('../../embeddings/embedder.js').EmbeddingProvider | undefined;
  if (embeddingsEnabled) {
    const { LazyEmbeddingProvider, DEFAULT_EMBEDDING_MODEL } = await import('../../embeddings/embedder.js');
    embedder = new LazyEmbeddingProvider(embeddingModel ?? DEFAULT_EMBEDDING_MODEL);
  }

  const options = {
    scipScope: scipScopeFromArgs(parsedArgs),
    embeddings: embeddingsEnabled,
    execution: executionOptionsFromArgs(parsedArgs),
    ...(lspEnabled !== undefined && { lsp: lspEnabled }),
    ...(scipEnabled !== undefined && { scip: scipEnabled }),
    ...(embeddingModel && { embeddingModel }),
    ...(validation && { validation }),
    ...(history && { history }),
  };

  const builder = new IndexBuilder(
    dbPath,
    walkerConfig,
    embedder,
    options,
  );
  await builder.build();
}
