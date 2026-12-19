import type { WalkerConfig } from './discovery/walker.js';
import type { EmbeddingProvider } from './embeddings/embedder.js';
import type { IndexExecutionOptions } from './execution-policy.js';
import { createIndexService } from './indexer/service.js';
import type { IndexService, IndexServiceOptions } from './services/contracts.js';

export type { IndexService } from './services/contracts.js';
export type RuntimeIndexOptions = IndexServiceOptions & { execution?: IndexExecutionOptions };
export type RuntimeIndexServiceFactory = (
  dbPath: string,
  walkerConfig: WalkerConfig,
  embedder?: EmbeddingProvider,
  options?: RuntimeIndexOptions,
) => IndexService | Promise<IndexService>;

/** Construct the canonical index service without starting a writer or provider. */
export async function createRuntimeIndexService(
  dbPath: string,
  walkerConfig: WalkerConfig,
  embedder?: EmbeddingProvider,
  options: RuntimeIndexOptions = {},
): Promise<IndexService> {
  return createIndexService(dbPath, walkerConfig, embedder, options);
}
