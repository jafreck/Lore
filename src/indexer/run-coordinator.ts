import { openDb, type Database } from '../db/schema.js';
import type { WalkerConfig } from '../discovery/walker.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { ResponseFileLimits } from '../scip/compdb.js';
import type { ResolvedScipScope } from '../scip/scope.js';
import type { IndexPlan, IndexPublication, IndexRequest, IndexRunOptions, ProviderOverrides, RunCoordinator } from '../services/contracts.js';
import type { ResolvedIndexBuilderConfiguration } from './configuration.js';
import { runIndexPipeline } from './run-pipeline.js';
import { withDbWriter, type DbWriterLease } from './writer-queue.js';

export interface IndexRunPreparation {
  branch: string;
  configuration: ResolvedIndexBuilderConfiguration;
  scipScope: ResolvedScipScope | undefined;
}

interface IndexRunCoordinatorOptions {
  dbPath: string;
  walkerConfig: WalkerConfig;
  prepare: () => Promise<IndexRunPreparation>;
  history: boolean | { depth?: number; all?: boolean };
  responseFileLimits?: Partial<ResponseFileLimits>;
  pipelineTimeoutMs?: number;
  signal?: AbortSignal;
  plan?: IndexPlan;
  providers?: ProviderOverrides;
  resolveRunEmbedder(db: Database.Database): { provider: EmbeddingProvider | null; owned: boolean };
}

/** Internal session for a refresh that hashes and conditionally runs under one lease. */
export interface IndexCoordinatorWriter {
  inspect<T>(operation: (db: Database.Database) => T | Promise<T>): Promise<T>;
  run(request: IndexRequest, options?: IndexRunOptions, prepared?: IndexRunPreparation): Promise<IndexPublication>;
}

/** One logical writer operation, including publication and failure cleanup. */
export class IndexRunCoordinator implements RunCoordinator {
  constructor(private readonly options: IndexRunCoordinatorOptions) {}

  run(request: IndexRequest, options?: IndexRunOptions): Promise<IndexPublication> {
    return this.withWriter((writer) => writer.run(request, options));
  }

  withWriter<T>(operation: (writer: IndexCoordinatorWriter) => Promise<T>): Promise<T> {
    return withDbWriter(this.options.dbPath, (lease) => operation({
      inspect: async (inspect) => {
        const db = openDb(this.options.dbPath);
        try {
          lease?.assertCurrent(db);
          return await inspect(db);
        } finally {
          db.close();
        }
      },
      run: (request, options, prepared) => this.runWithLease(request, lease, options, prepared),
    }));
  }

  combineSignals(callSignal?: AbortSignal): AbortSignal | undefined {
    const signals: AbortSignal[] = [];
    if (this.options.signal) signals.push(this.options.signal);
    if (callSignal) signals.push(callSignal);
    if (this.options.pipelineTimeoutMs !== undefined) {
      signals.push(AbortSignal.timeout(this.options.pipelineTimeoutMs));
    }
    if (signals.length === 0) return undefined;
    return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  }

  private async runWithLease(
    request: IndexRequest,
    writerLease: DbWriterLease | null,
    options?: IndexRunOptions,
    prepared?: IndexRunPreparation,
  ): Promise<IndexPublication> {
    const runSignal = this.combineSignals(options?.signal);
    runSignal?.throwIfAborted();
    const { branch, configuration, scipScope } = prepared ?? await this.options.prepare();
    runSignal?.throwIfAborted();

    return runIndexPipeline({
      dbPath: this.options.dbPath,
      walkerConfig: this.options.walkerConfig,
      branch,
      request: request.mode === 'update' ? { ...request, paths: [...request.paths] } : request,
      configuration,
      scipScope,
      history: this.options.history,
      responseFileLimits: this.options.responseFileLimits,
      pipelineTimeoutMs: this.options.pipelineTimeoutMs,
      runSignal,
      plan: this.options.plan,
      providers: this.options.providers,
      writerLease,
      resolveRunEmbedder: (db) => this.options.resolveRunEmbedder(db),
    });
  }
}
