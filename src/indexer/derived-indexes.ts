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
  applyOverlay(input: OverlayDerivedInput, invalidation?: DerivedInvalidation): Promise<void>;
  cleanup(input: GenerationCleanup, invalidation?: DerivedInvalidation): void;
}

interface IndexOperations {
  rebuild(input: BaselineDerivedInput): void | Promise<void>;
  overlay(input: OverlayDerivedInput, invalidation: DerivedInvalidation): void | Promise<void>;
  cleanup(invalidation: DerivedInvalidation): void;
}

/** SQL-backed derived index adapter; the coordinator owns outer publication transactions. */
export class DerivedIndexService implements DerivedIndexServiceContract {
  private readonly options: DerivedStoreOptions;
  private readonly builtIns: readonly BuiltInIndex[];

  get indexes(): readonly DerivedIndex[] { return this.builtIns; }

  constructor(db: Database.Database, options: SqlDerivedIndexOptions = {}) {
    this.options = {
      ...options,
      db,
      metadata: options.metadata ?? ((key, value) => setLoreMeta(db, key, value)),
    };
    const transaction = <T>(work: () => T): T => this.options.transaction
      ? this.options.transaction(work) : db.transaction(work)();
    this.builtIns = [
      this.define('reverse-deps', {
        rebuild: (input) => transaction(() => rebuildReverseDeps(db, input)),
        overlay: (input, invalidation) => transaction(() => refreshOverlayReverseDeps(db, input, invalidation)),
        cleanup: (invalidation) => transaction(() => cleanupReverseDeps(db, invalidation.affectedFileIds)),
      }),
      this.define('metrics', {
        rebuild: (input) => transaction(() => rebuildMetrics(db, input, options.rootDir)),
        overlay: (input, invalidation) => transaction(() => refreshOverlayMetrics(db, input, invalidation, options.rootDir)),
        cleanup: (invalidation) => transaction(() => deleteMetricRows(db, invalidation.staleSymbolIds)),
      }),
      this.define('embedding', {
        rebuild: (input) => refreshEmbeddings(this.options, input),
        overlay: (input, invalidation) => refreshEmbeddings(this.options, input, invalidation),
        cleanup: (invalidation) => transaction(() => deleteSymbolEmbeddings(db, invalidation.staleSymbolIds, true)),
      }),
      this.define('fts-refresh', {
        rebuild: (input) => transaction(() => rebuildFts(db, input)),
        overlay: (input, invalidation) => transaction(() => refreshOverlayFts(db, input, invalidation)),
        cleanup: (invalidation) => transaction(() => deleteFtsRows(db, invalidation.staleSymbolIds)),
      }),
    ];
  }

  private define(name: DerivedIndexName, operations: IndexOperations): BuiltInIndex {
    return {
      name,
      rebuild: async (input) => {
        input.control.checkpoint();
        await operations.rebuild(input);
      },
      applyOverlay: async (input, invalidation) => {
        input.control.checkpoint();
        if (name === 'embedding' && !this.options.embedder) return;
        await operations.overlay(input, invalidation ?? overlayInvalidation(this.options, input));
      },
      cleanup: (input, invalidation) => {
        operations.cleanup(invalidation ?? cleanupInvalidation(this.options, input));
      },
    };
  }

  async rebuild(input: BaselineDerivedInput): Promise<void> {
    for (const index of this.builtIns) await index.rebuild(input);
  }

  async applyOverlay(input: OverlayDerivedInput): Promise<void> {
    input.control.checkpoint();
    const invalidation = overlayInvalidation(this.options, input);
    for (const index of this.builtIns) {
      await index.applyOverlay(input, invalidation);
    }
  }

  cleanup(input: GenerationCleanup): void {
    const invalidation = cleanupInvalidation(this.options, input);
    for (const index of this.builtIns) index.cleanup(input, invalidation);
  }
}

export function createDerivedIndexService(
  db: Database.Database,
  options: SqlDerivedIndexOptions = {},
): DerivedIndexService {
  return new DerivedIndexService(db, options);
}

const pipelineServices = new WeakMap<PipelineContext, DerivedIndexService>();

function pipelineService(context: PipelineContext): DerivedIndexService {
  const existing = pipelineServices.get(context);
  if (existing) return existing;
  const service = new DerivedIndexService(context.db, {
    rootDir: context.walkerConfig.rootDir,
    embedder: context.embedder,
    history: context.history,
    log: context.log,
    metadata: (key, value) => setPipelineLoreMeta(context, key, value),
  });
  pipelineServices.set(context, service);
  return service;
}

/** Adapt one legacy stage without duplicating its index implementation or invalidation. */
export async function executeDerivedStage(
  context: PipelineContext,
  mode: 'build' | 'update',
  name: DerivedIndexName,
): Promise<void> {
  if (name === 'embedding' && !context.embedder) return;
  const service = pipelineService(context);
  const index = service.indexes.find((entry) => entry.name === name);
  if (!index) throw new Error(`Unknown derived index: ${name}`);
  const sources: BaselineDerivedInput['sources'] = {
    get(key) {
      const absolute = resolve(context.walkerConfig.rootDir, key.path);
      const source = context.sourceCache.get(absolute) ?? context.sourceCache.get(key.path);
      if (source === undefined) return undefined;
      return { key, source, hash: createHash('sha256').update(source).digest('hex'), sizeBytes: Buffer.byteLength(source, 'utf8') };
    },
  };
  const control: RunControl = {
    signal: context.signal,
    deadlineAt: context.deadlineAt,
    checkpoint: () => throwIfPipelineCancelled(context),
  };
  if (mode === 'build' || context.run.kind === 'baseline') {
    await index.rebuild({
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
  await index.applyOverlay({
    branch: context.run.branch,
    delta: logical,
    sources,
    control,
  });
}
