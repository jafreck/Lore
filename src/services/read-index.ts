import { openReadOnly, type Database } from '../db/read-only.js';
import { inspectLoreSchema } from '../db/schema-info.js';
import type { LoreLogger } from '../logger.js';
import { getArchitecture } from '../queries/architecture.js';
import { getCohesion } from '../queries/cohesion.js';
import { getDependents } from '../queries/dependents.js';
import { queryGraph } from '../queries/graph.js';
import { getMetrics } from '../queries/metrics.js';
import { getStructure } from '../queries/structure.js';
import { traceCalls } from '../queries/trace.js';
import { getBlame, type BlameHistoryResult, type BlameOwnershipResult, type BlameResult } from '../queries/blame.js';
import { getHistory } from '../queries/history.js';
import type { BlameArgs } from '../queries/types.js';
import { readFreshness, readRunReport } from '../validation/queries.js';
import { validateIndex } from '../validation/index-health.js';
import { QueryEmbeddingCache } from '../embeddings/query-cache.js';
import { createCatalogService } from './catalog.js';
import type { GitService, ReadIndex, ReadIndexOptions } from './contracts.js';
import { createSearchService } from './search.js';

export type { IndexHealthReport, IndexRunInfo, IndexerRunInfo, ValidateIndexOptions } from '../validation/types.js';

interface ReadResources { db: Database.Database; logger?: LoreLogger }

const resources = new WeakMap<object, ReadResources>();

function serviceObjects(read: ReadIndex): object[] {
  if (!read || typeof read !== 'object') return [];
  return [read, read.health, read.catalog, read.graph, read.search, read.architecture, read.git]
    .filter((value) => value !== null && typeof value === 'object');
}

/** Open a caller-owned, read-only index; no writer, indexer, or transport is started. */
export function openReadIndex(dbPath: string, options: ReadIndexOptions = {}): ReadIndex {
  const db = openReadOnly(dbPath);
  const cache = options.searchCache ?? new QueryEmbeddingCache();
  const embedder = options.embedder ? cache.scope(options.embedder) : undefined;
  let closed = false;
  const read: ReadIndex = {
    catalog: createCatalogService(db),
    graph: {
      edges: args => queryGraph(db, args, embedder),
      trace: args => traceCalls(db, args),
      dependents: args => getDependents(db, args),
    },
    search: createSearchService(db, embedder, options.searchObserver, cache),
    architecture: {
      analyze: args => getArchitecture(db, args),
      cohesion: args => getCohesion(db, args ?? {}),
      structure: args => getStructure(db, args),
      metrics: args => getMetrics(db, args),
    },
    health: {
      schema: () => inspectLoreSchema(db),
      freshness: scope => ({
        scope: scope?.branch === undefined ? { kind: 'database' } : { kind: 'branch', branch: scope.branch },
        ...readFreshness(db, scope?.branch),
      }),
      validate: opts => validateIndex(db, opts),
      run: id => readRunReport(db, id),
    },
    git: {
      history: args => getHistory(db, args, embedder),
      blame: blameService(db, options.checkoutRoot),
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  for (const service of serviceObjects(read)) {
    resources.set(service, { db, logger: options.logger });
  }
  return read;
}

function blameService(db: Database.Database, checkoutRoot?: string): GitService['blame'] {
  function blame(args: BlameArgs & { mode: 'history' }): Promise<BlameHistoryResult>;
  function blame(args: BlameArgs & { mode: 'ownership' }): Promise<BlameOwnershipResult>;
  function blame(args: BlameArgs & { mode?: 'blame' }): Promise<BlameResult>;
  function blame(args: BlameArgs): Promise<BlameResult | BlameHistoryResult | BlameOwnershipResult>;
  function blame(args: BlameArgs): Promise<BlameResult | BlameHistoryResult | BlameOwnershipResult> {
    return getBlame(db, args, { checkoutRoot });
  }
  return blame;
}

/** Internal transport plumbing; arbitrary injected ReadIndex values need not expose these resources. */
export function getReadIndexResources(read: ReadIndex): ReadResources | undefined {
  for (const service of serviceObjects(read)) {
    const resource = resources.get(service);
    if (resource) return resource;
  }
  return undefined;
}
