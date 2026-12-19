import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { getLoreMeta } from '../db/meta.js';
import type { Database } from '../db/schema.js';
import type { WalkerConfig } from '../discovery/walker.js';
import {
  DEFAULT_EMBEDDING_MODEL, LazyEmbeddingProvider, type EmbeddingProvider,
} from '../embeddings/embedder.js';
import type { IndexExecutionOptions } from '../execution-policy.js';
import { repoPath } from '../services/keys.js';
import type {
  IndexPublication, IndexService, IndexServiceOptions, RefreshResult,
} from '../services/contracts.js';
import type { IndexValidationPolicy, ValidationProfile } from '../validation/config.js';
import { validateIndex, type IndexHealthReport } from '../validation/index-health.js';
import {
  IndexConfiguration, type IndexBuilderOptions, type IndexBuilderRunOptions, type ResolvedIndexBuilderConfiguration,
} from './configuration.js';
import { collectRefreshChanges, resolveIndexBranch } from './refresh.js';
import { IndexRunCoordinator, type IndexRunPreparation } from './run-coordinator.js';

/** Host-only execution grants can be supplied separately from indexing requests. */
export type IndexServiceFactoryOptions = IndexServiceOptions & { execution?: IndexExecutionOptions };
export type IndexRunEmbedderResolver = (db: Database.Database) => { provider: EmbeddingProvider | null; owned: boolean };

/** Concrete service; the public `IndexService` interface exposes no storage handles. */
export class DefaultIndexService implements IndexService {
  private readonly configuration: IndexConfiguration;
  private readonly coordinator: IndexRunCoordinator;
  private readonly pipelineTimeoutMs: number | undefined;
  private runId: string | null = null;
  private validationReport: IndexHealthReport | null = null;

  constructor(
    private readonly dbPath: string,
    private readonly walkerConfig: WalkerConfig,
    embedder?: EmbeddingProvider,
    private readonly options: IndexServiceFactoryOptions = {},
    resolveRunEmbedder?: IndexRunEmbedderResolver,
  ) {
    this.configuration = new IndexConfiguration(walkerConfig, options);
    this.pipelineTimeoutMs = options.pipelineTimeoutMs !== undefined
      && Number.isFinite(options.pipelineTimeoutMs) && options.pipelineTimeoutMs > 0
      ? options.pipelineTimeoutMs
      : undefined;
    this.coordinator = new IndexRunCoordinator({
      dbPath,
      walkerConfig,
      prepare: () => this.prepareRun(),
      history: options.history ?? false,
      responseFileLimits: options.responseFileLimits,
      pipelineTimeoutMs: this.pipelineTimeoutMs,
      signal: options.signal,
      resolveRunEmbedder: resolveRunEmbedder ?? ((db) => resolveIndexRunEmbedder(db, options, embedder)),
      onOperationStarted: () => { this.runId = null; },
      onRunStarted: (runId) => { this.runId = runId; },
      onValidationReport: (report) => { this.validationReport = report; },
    });
  }

  /** Resolve and cache repository requests and host grants without opening the database. */
  resolveConfiguration(): Promise<ResolvedIndexBuilderConfiguration> {
    return this.configuration.resolve();
  }

  async build(options?: IndexBuilderRunOptions): Promise<IndexPublication> {
    this.assertPlanSupported();
    return this.coordinator.run({ mode: 'build' }, options);
  }

  async update(paths: readonly string[], options?: IndexBuilderRunOptions): Promise<IndexPublication> {
    this.assertPlanSupported();
    this.runId = null;
    const canonicalPaths = paths.map((input) => this.absolutePath(input));
    return this.coordinator.withWriter((writer) => {
      return writer.run({ mode: 'update', paths: canonicalPaths }, options);
    });
  }

  async rebuild(options?: IndexBuilderRunOptions): Promise<IndexPublication> {
    this.assertPlanSupported();
    return this.coordinator.run({ mode: 'rebuild' }, options);
  }

  /** Hash and conditionally run under the same writer lease; unchanged refreshes publish nothing. */
  async refresh(options?: IndexBuilderRunOptions): Promise<RefreshResult> {
    this.assertPlanSupported();
    return this.coordinator.withWriter(async (writer) => {
      const prepared = await this.prepareRun();
      const signal = this.coordinator.combineSignals(options?.signal);
      signal?.throwIfAborted();
      const { changedPaths, hasBaseline } = await writer.inspect(async (db) => {
        const scipScope = prepared.scipScope;
        const changedPaths = await collectRefreshChanges(db, this.walkerConfig, prepared.branch, {
          selectedFiles: scipScope?.effectiveFiles.map((file) => ({
            ...file, path: resolve(scipScope.rootDir, file.path),
          })),
          ...(signal && { signal }),
          ...(this.pipelineTimeoutMs !== undefined && {
            deadlineAt: Date.now() + this.pipelineTimeoutMs,
          }),
        });
        const hasBaseline = Boolean(db.prepare(
          `SELECT 1 AS present FROM baseline_generations WHERE branch = ? LIMIT 1`,
        ).get(prepared.branch));
        return { changedPaths, hasBaseline };
      });
      signal?.throwIfAborted();

      const publication = !hasBaseline
        ? await writer.run({ mode: 'build' }, options, prepared)
        : changedPaths.length > 0
          ? await writer.run({ mode: 'update', paths: changedPaths }, options, prepared)
          : null;
      return { changedPaths, publication };
    });
  }

  /** The latest policy-enforced report, including a failed candidate's report. */
  get lastValidationReport(): IndexHealthReport | null {
    return this.validationReport;
  }

  /** The latest queued operation's run, or null if it did not start a run. */
  get lastRunId(): string | null {
    return this.runId;
  }

  /** Compatibility doctor operation for the legacy builder; the service itself owns no database handle. */
  validate(policy: IndexValidationPolicy | ValidationProfile = {}): IndexHealthReport {
    return validateIndex(this.dbPath, {
      rootDir: this.walkerConfig.rootDir,
      scipScope: this.options.scipScope,
      walkerConfig: this.walkerConfig,
      branch: resolveIndexBranch(this.walkerConfig),
      policy: typeof policy === 'string' ? { profile: policy } : policy,
    });
  }

  private async prepareRun(): Promise<IndexRunPreparation> {
    const configuration = await this.resolveConfiguration();
    const scipScope = await this.configuration.resolveRunScipScope(configuration);
    return { branch: resolveIndexBranch(this.walkerConfig), configuration, scipScope };
  }

  private absolutePath(input: string): string {
    const key = repoPath(this.walkerConfig.rootDir, input);
    if (key === '.') throw new Error('Update paths must identify files inside the repository');
    return resolve(realpathSync(this.walkerConfig.rootDir), key);
  }

  private assertPlanSupported(): void {
    if (this.options.plan !== undefined) {
      throw new Error('Custom index plans are not supported by the default indexing coordinator');
    }
  }
}

/** Construct a lazy indexing service without starting any writer or provider. */
export function createIndexService(
  dbPath: string,
  walkerConfig: WalkerConfig,
  embedder?: EmbeddingProvider,
  options: IndexServiceFactoryOptions = {},
  resolveRunEmbedder?: IndexRunEmbedderResolver,
): DefaultIndexService {
  return new DefaultIndexService(dbPath, walkerConfig, embedder, options, resolveRunEmbedder);
}

/** Resolve the per-run provider while preserving caller ownership. */
export function resolveIndexRunEmbedder(
  db: Database.Database,
  options: Pick<IndexBuilderOptions, 'embeddings' | 'embeddingModel'>,
  embedder?: EmbeddingProvider,
): { provider: EmbeddingProvider | null; owned: boolean } {
  if (options.embeddings === false) return { provider: null, owned: false };
  if (embedder) return { provider: embedder, owned: false };
  const model = options.embeddingModel
    ?? getLoreMeta(db, 'embedding_model')
    ?? (options.embeddings === true ? DEFAULT_EMBEDDING_MODEL : undefined);
  return model
    ? { provider: new LazyEmbeddingProvider(model), owned: true }
    : { provider: null, owned: false };
}
