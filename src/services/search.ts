import type { Database } from '../db/read-only.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { QueryEmbeddingCache } from '../embeddings/query-cache.js';
import { lookup } from '../queries/lookup.js';
import { searchSymbols, type SearchObserver } from '../queries/search.js';
import type { SearchService } from './contracts.js';

export function createSearchService(
  db: Database.Database,
  embedder: EmbeddingProvider | undefined,
  observer: SearchObserver | undefined,
  cache: QueryEmbeddingCache,
): SearchService {
  return {
    symbols: (args, override) => searchSymbols(db, args, embedder, override ?? observer),
    lookup: args => lookup(db, args, embedder),
    clearCache: () => cache.clear(),
  };
}
