import type { Database } from '../db/read-only.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { QueryEmbeddingCache } from '../embeddings/query-cache.js';
import { lookupWithEmbedding } from '../queries/lookup.js';
import { searchSymbolsWithEmbedding, type SearchObserver } from '../queries/search.js';
import type { SearchService } from './contracts.js';

export class SqliteSearchService implements SearchService {
  #db: Database.Database;
  readonly cache: QueryEmbeddingCache;

  constructor(
    db: Database.Database,
    private readonly embedder?: EmbeddingProvider,
    private readonly observer?: SearchObserver,
    cache = new QueryEmbeddingCache(),
  ) {
    this.#db = db;
    this.cache = cache;
  }

  symbols: SearchService['symbols'] = (args, observer) =>
    searchSymbolsWithEmbedding(this.#db, args, this.embedder, observer ?? this.observer, this.embed);

  lookup: SearchService['lookup'] = (args) =>
    lookupWithEmbedding(this.#db, args, this.embedder, this.embed);

  clearCache(): void {
    this.cache.clear();
  }

  readonly embed = (embedder: EmbeddingProvider, query: string): Promise<number[] | null> =>
    this.cache.embed(embedder, query);
}
