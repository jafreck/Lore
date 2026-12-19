import { openReadOnly, type Database } from '../db/read-only.js';
import type { LoreLogger } from '../logger.js';
import { SqliteArchitectureService } from './architecture.js';
import { SqliteCatalogService } from './catalog.js';
import type { ReadIndex, ReadIndexOptions } from './contracts.js';
import { SqliteGitService } from './git.js';
import { SqliteGraphService } from './graph.js';
import { SqliteHealthService } from './health.js';
import { SqliteSearchService } from './search.js';

export type { IndexHealthReport, IndexRunInfo, IndexerRunInfo, ValidateIndexOptions } from '../validation/types.js';

export type ReadIndexRuntimeOptions = ReadIndexOptions;

const loggers = new WeakMap<object, LoreLogger>();
const databases = new WeakMap<object, Database.Database>();

function serviceObjects(read: ReadIndex): object[] {
  if (!read || typeof read !== 'object') return [];
  return [read, read.health, read.catalog, read.graph, read.search, read.architecture, read.git]
    .filter((value) => value !== null && typeof value === 'object');
}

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
  for (const service of serviceObjects(read)) {
    databases.set(service, db);
    if (options.logger) loggers.set(service, options.logger);
  }
  return read;
}

/** Open a caller-owned, read-only index; no writer, indexer, or transport is started. */
export function openReadIndex(dbPath: string, options: ReadIndexOptions = {}): ReadIndex {
  return composeReadIndex(openReadOnly(dbPath), options, true);
}

/** Internal compatibility adapter for an already-open database borrowed from its caller. */
export function adaptReadIndex(db: Database.Database, options: ReadIndexOptions = {}): ReadIndex {
  return composeReadIndex(db, options, false);
}

export { adaptReadIndex as borrowReadIndex };

/** Internal transport plumbing; the public ReadIndex never exposes these resources. */
export function getReadIndexLogger(read: ReadIndex): LoreLogger | undefined {
  for (const service of serviceObjects(read)) {
    const logger = loggers.get(service);
    if (logger) return logger;
  }
  return undefined;
}

/** Internal explicit legacy-tool adapter; arbitrary injected ReadIndex values need not expose a database. */
export function getReadIndexDatabase(read: ReadIndex): Database.Database | undefined {
  for (const service of serviceObjects(read)) {
    const db = databases.get(service);
    if (db) return db;
  }
  return undefined;
}
