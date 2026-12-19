/**
 * @module cli/commands/index-cmd
 *
 * Handler for the `lore index` subcommand.
 */

import {
  commonIndexOptionsFromArgs,
  parseCliArgs,
  usage,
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
  const commonOptions = commonIndexOptionsFromArgs(parsedArgs);
  const embeddingsEnabled = commonOptions.embeddingModel !== undefined || parsedArgs.has('--embeddings');
  const validation = validationPolicyFromArgs(parsedArgs, { includeScope: true });
  const walkerConfig = walkerConfigFromArgs(parsedArgs, rootDir);

  const { createRuntimeIndexService } = await import('../../runtime.js');

  // Create an embedding provider when embeddings are enabled.
  let embedder: import('../../embeddings/embedder.js').EmbeddingProvider | undefined;
  if (embeddingsEnabled) {
    const { LazyEmbeddingProvider, DEFAULT_EMBEDDING_MODEL } = await import('../../embeddings/embedder.js');
    embedder = new LazyEmbeddingProvider(commonOptions.embeddingModel ?? DEFAULT_EMBEDDING_MODEL);
  }

  try {
    const index = await createRuntimeIndexService(dbPath, walkerConfig, embedder, {
      ...commonOptions,
      scipScope: scipScopeFromArgs(parsedArgs),
      embeddings: embeddingsEnabled,
      ...(validation && { validation }),
    });
    await index.build();
  } finally {
    if (embedder) {
      try { await embedder.dispose(); } catch { /* best-effort */ }
    }
  }
}
