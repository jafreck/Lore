import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { Database } from '../db/schema.js';
import { setLoreMeta } from '../db/meta.js';
import type {
  BaselineDerivedInput,
  DerivedIndex,
  DerivedIndexService as DerivedIndexServiceContract,
  GenerationCleanup,
  OverlayDeltaRead,
  OverlayDerivedInput,
  PublicationMetadataKey,
  RunControl,
} from '../services/contracts.js';
import { setPipelineLoreMeta, throwIfPipelineCancelled, type PipelineContext } from './pipeline.js';
import { getOverlayDelta } from './run-state.js';
import { deleteFtsRows, rebuildFts, refreshOverlayFts } from './derived-indexes/fts.js';
import { deleteSymbolEmbeddings, refreshEmbeddings } from './derived-indexes/embedding.js';
import { deleteMetricRows, rebuildMetrics, refreshOverlayMetrics } from './derived-indexes/metrics.js';
import { cleanupReverseDeps, rebuildReverseDeps, refreshOverlayReverseDeps } from './derived-indexes/reverse-deps.js';
import {
  cleanupInvalidation,
  overlayInvalidation,
  sqliteSymbolKey,
  type DerivedInvalidation,
  type DerivedStoreOptions,
} from './derived-indexes/types.js';

export { sqliteSymbolKey };

export type DerivedIndexName = 'reverse-deps' | 'metrics' | 'embedding' | 'fts-refresh';

export interface SqlDerivedIndexOptions extends Omit<DerivedStoreOptions, 'db' | 'metadata'> {
  metadata?: (key: PublicationMetadataKey, value: string) => void;
}

interface BuiltInIndex {
  name: DerivedIndexName;
  rebuild(input: BaselineDerivedInput): Promise<void>;
  applyOverlay(input: OverlayDerivedInput, invalidation: DerivedInvalidation): Promise<void>;
  cleanup(invalidation: DerivedInvalidation): void;
}

/** SQL-backed derived index adapter; the coordinator owns outer publication transactions. */
export class SqlDerivedIndexService implements DerivedIndexServiceContract {
  readonly indexes: readonly DerivedIndex[];
  private readonly options: DerivedStoreOptions;
  private readonly builtIns: readonly BuiltInIndex[];

  constructor(db: Database.Database, options: SqlDerivedIndexOptions = {}) {
    this.options = {
      ...options,
      db,
      metadata: options.metadata ?? ((key, value) => setLoreMeta(db, key, value)),
    };
    const transaction = this.transaction.bind(this);
    this.builtIns = [
      {
        name: 'reverse-deps',
        rebuild: async (input) => {
          transaction(() => rebuildReverseDeps(db, input));
        },
        applyOverlay: async (input, invalidation) => {
          transaction(() => refreshOverlayReverseDeps(db, input, invalidation));
        },
        cleanup: (invalidation) => {
          transaction(() => cleanupReverseDeps(db, invalidation.staleFileIds));
        },
      },
      {
        name: 'metrics',
        rebuild: async (input) => {
          transaction(() => rebuildMetrics(db, input, options.rootDir));
        },
        applyOverlay: async (input, invalidation) => {
          transaction(() => refreshOverlayMetrics(db, input, invalidation, options.rootDir));
        },
        cleanup: (invalidation) => {
          transaction(() => deleteMetricRows(db, invalidation.staleSymbolIds));
        },
      },
      {
        name: 'embedding',
        rebuild: (input) => refreshEmbeddings(this.options, input),
        applyOverlay: (input, invalidation) => refreshEmbeddings(this.options, input, invalidation),
        cleanup: (invalidation) => {
          transaction(() => deleteSymbolEmbeddings(db, invalidation.staleSymbolIds, true));
        },
      },
      {
        name: 'fts-refresh',
        rebuild: async (input) => {
          transaction(() => rebuildFts(db, input));
        },
        applyOverlay: async (input, invalidation) => {
          transaction(() => refreshOverlayFts(db, input, invalidation));
        },
        cleanup: (invalidation) => {
          transaction(() => deleteFtsRows(db, invalidation.staleSymbolIds));
        },
      },
    ];
    this.indexes = this.builtIns.map((index) => ({
      name: index.name,
      rebuild: async (input) => {
        input.control.checkpoint();
        await index.rebuild(input);
      },
      applyOverlay: async (input) => {
        input.control.checkpoint();
        if (index.name === 'embedding' && !this.options.embedder) return;
        await index.applyOverlay(input, overlayInvalidation(this.options, input));
      },
      cleanup: (input) => {
        index.cleanup(cleanupInvalidation(this.options, input));
      },
    }));
  }

  async rebuild(input: BaselineDerivedInput): Promise<void> {
    for (const index of this.indexes) await index.rebuild(input);
  }

  async applyOverlay(input: OverlayDerivedInput): Promise<void> {
    input.control.checkpoint();
    const invalidation = overlayInvalidation(this.options, input);
    for (const index of this.builtIns) {
      input.control.checkpoint();
      if (index.name === 'embedding' && !this.options.embedder) continue;
      await index.applyOverlay(input, invalidation);
    }
  }

  cleanup(input: GenerationCleanup): void {
    const invalidation = cleanupInvalidation(this.options, input);
    for (const index of this.builtIns) index.cleanup(invalidation);
  }

  index(name: DerivedIndexName): DerivedIndex {
    const index = this.indexes.find((entry) => entry.name === name);
    if (!index) throw new Error(`Unknown derived index: ${name}`);
    return index;
  }

  private transaction<T>(work: () => T): T {
    return this.options.transaction ? this.options.transaction(work) : this.options.db.transaction(work)();
  }
}

export { SqlDerivedIndexService as DerivedIndexService };

export function createDerivedIndexService(
  db: Database.Database,
  options: SqlDerivedIndexOptions = {},
): SqlDerivedIndexService {
  return new SqlDerivedIndexService(db, options);
}

const pipelineServices = new WeakMap<PipelineContext, SqlDerivedIndexService>();

function pipelineService(context: PipelineContext): SqlDerivedIndexService {
  const existing = pipelineServices.get(context);
  if (existing) return existing;
  const service = new SqlDerivedIndexService(context.db, {
    rootDir: context.walkerConfig.rootDir,
    embedder: context.embedder,
    history: context.history,
    log: context.log,
    metadata: (key, value) => setPipelineLoreMeta(context, key, value),
  });
  pipelineServices.set(context, service);
  return service;
}

function pipelineControl(context: PipelineContext): RunControl {
  return {
    signal: context.signal,
    deadlineAt: context.deadlineAt,
    checkpoint: () => throwIfPipelineCancelled(context),
  };
}

function pipelineSources(context: PipelineContext): BaselineDerivedInput['sources'] {
  return {
    get(key) {
      const absolute = resolve(context.walkerConfig.rootDir, key.path);
      const source = context.sourceCache.get(absolute) ?? context.sourceCache.get(key.path);
      if (source === undefined) return undefined;
      return {
        key,
        source,
        hash: createHash('sha256').update(source).digest('hex'),
        sizeBytes: Buffer.byteLength(source, 'utf8'),
      };
    },
  };
}

/** Adapt one legacy stage without duplicating its index implementation or invalidation. */
export async function executeDerivedStage(
  context: PipelineContext,
  mode: 'build' | 'update',
  name: DerivedIndexName,
): Promise<void> {
  if (name === 'embedding' && !context.embedder) return;
  const service = pipelineService(context);
  const sources = pipelineSources(context);
  const control = pipelineControl(context);
  if (mode === 'build' || context.run.kind === 'baseline') {
    await service.index(name).rebuild({
      branch: context.run.branch,
      generation: context.run.generation,
      sources,
      control,
    });
    return;
  }
  const delta = getOverlayDelta(context);
  const logical: OverlayDeltaRead = {
    requestedPaths: delta.requestedPaths,
    changedPaths: delta.changedPaths,
    affectedPaths: delta.affectedPaths,
    staleSymbols: [...delta.staleSymbols, ...[...delta.staleSymbolIds].map(sqliteSymbolKey)],
  };
  await service.index(name).applyOverlay({
    branch: context.run.branch,
    delta: logical,
    sources,
    control,
  });
}
