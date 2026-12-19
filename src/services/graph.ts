import type { Database } from '../db/read-only.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { QueryEmbedding } from '../embeddings/query-cache.js';
import { getDependents } from '../queries/dependents.js';
import { queryGraphWithEmbedding } from '../queries/graph.js';
import { traceCalls } from '../queries/trace.js';
import type { GraphService } from './contracts.js';

export class SqliteGraphService implements GraphService {
  #db: Database.Database;

  constructor(
    db: Database.Database,
    private readonly embedder: EmbeddingProvider | undefined,
    private readonly embed: QueryEmbedding,
  ) { this.#db = db; }

  edges: GraphService['edges'] = (args) => queryGraphWithEmbedding(this.#db, args, this.embedder, this.embed);
  trace: GraphService['trace'] = (args) => traceCalls(this.#db, args);
  dependents: GraphService['dependents'] = (args) => getDependents(this.#db, args);
}
