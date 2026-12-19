import { openReadOnly, type Database } from '../db/read-only.js';
import type { QueryEmbeddingCache } from '../embeddings/query-cache.js';
import type { LoreLogger } from '../logger.js';
import { SqliteArchitectureService } from './architecture.js';
import { SqliteCatalogService } from './catalog.js';
import type { ReadIndex, ReadIndexOptions } from './contracts.js';
import { SqliteGitService } from './git.js';
import { SqliteGraphService } from './graph.js';
import { SqliteHealthService } from './health.js';
import { SqliteSearchService } from './search.js';

export type { IndexHealthReport, IndexRunInfo, IndexerRunInfo, ValidateIndexOptions } from '../validation/types.js';

export interface ReadIndexRuntimeOptions extends ReadIndexOptions {
  /** Optional explicitly shared query cache; by default each handle owns its cache. */
  searchCache?: QueryEmbeddingCache;
}

const loggers = new WeakMap<ReadIndex, LoreLogger>();
const databases = new WeakMap<ReadIndex, Database.Database>();

function composeReadIndex(
  db: Database.Database,
  options: ReadIndexRuntimeOptions,
  ownsDb: boolean,
): ReadIndex {
  const search = new SqliteSearchService(db, options.embedder, options.searchObserver, options.searchCache);
  let closed = false;
  const read: ReadIndex = {
    catalog: new SqliteCatalogService(db),
    graph: new SqliteGraphService(db, options.embedder, search.embed),
    search,
    architecture: new SqliteArchitectureService(db),
    health: new SqliteHealthService(db),
    git: new SqliteGitService(db, options.embedder, search.embed, options.checkoutRoot),
    close() {
      if (closed) return;
      closed = true;
      if (ownsDb) db.close();
    },
  };
  databases.set(read, db);
  if (options.logger) loggers.set(read, options.logger);
  return read;
}

/** Open a caller-owned, read-only index; no writer, indexer, or transport is started. */
export function openReadIndex(dbPath: string, options?: ReadIndexRuntimeOptions): ReadIndex;
export function openReadIndex(dbPath: string, options?: ReadIndexOptions): ReadIndex;
export function openReadIndex(dbPath: string, options: ReadIndexRuntimeOptions = {}): ReadIndex {
  return composeReadIndex(openReadOnly(dbPath), options, true);
}

/** Internal compatibility adapter for an already-open database borrowed from its caller. */
export function adaptReadIndex(db: Database.Database, options?: ReadIndexRuntimeOptions): ReadIndex;
export function adaptReadIndex(db: Database.Database, options?: ReadIndexOptions): ReadIndex;
export function adaptReadIndex(db: Database.Database, options: ReadIndexRuntimeOptions = {}): ReadIndex {
  return composeReadIndex(db, options, false);
}

export { adaptReadIndex as borrowReadIndex };

/** Internal transport plumbing; the public ReadIndex never exposes these resources. */
export function getReadIndexLogger(read: ReadIndex): LoreLogger | undefined {
  return loggers.get(read);
}

/** Internal explicit legacy-tool adapter; arbitrary injected ReadIndex values need not expose a database. */
export function getReadIndexDatabase(read: ReadIndex): Database.Database | undefined {
  return databases.get(read);
}
