/**
 * @module indexer/index
 *
 * Compatibility façade for the indexing service. Baseline validation and
 * promotion are coordinated after the pipeline, not as pipeline stages.
 */

import { resolve } from 'node:path';
import type { Database } from '../db/schema.js';
import type { WalkerConfig } from '../discovery/walker.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { IndexValidationPolicy, ValidationProfile } from '../validation/config.js';
import type { IndexHealthReport } from '../validation/index-health.js';
import type {
  IndexBuilderOptions, IndexBuilderRunOptions, ResolvedIndexBuilderConfiguration,
} from './configuration.js';
import {
  createIndexService, resolveIndexRunEmbedder, type DefaultIndexService,
} from './service.js';

export type {
  IndexBuilderOptions, IndexBuilderRunOptions, ResolvedIndexBuilderConfiguration,
} from './configuration.js';

/** Legacy indexing entry point. New callers can use the publication-returning service. */
export class IndexBuilder {
  private readonly service: DefaultIndexService;

  constructor(
    dbPath: string,
    walkerConfig: WalkerConfig,
    private readonly embedder?: EmbeddingProvider,
    private readonly options: IndexBuilderOptions = {},
  ) {
    this.service = createIndexService(dbPath, walkerConfig, embedder, options, (db) => this.resolveRunEmbedder(db));
  }

  /** Resolve repository requests and host grants lazily, caching successful resolution. */
  resolveConfiguration(): Promise<ResolvedIndexBuilderConfiguration> {
    return this.service.resolveConfiguration();
  }

  /** Build and publish a baseline. */
  async build(runOptions?: IndexBuilderRunOptions): Promise<void> {
    await this.service.build(runOptions);
  }

  /** Incrementally process absolute file paths; legacy relative paths resolve from cwd. */
  async update(changedFiles: string[], runOptions?: IndexBuilderRunOptions): Promise<void> {
    await this.service.update(changedFiles.map((input) => resolve(input)), runOptions);
  }

  /** Rebuild and atomically promote a new baseline generation. */
  async baselineRebuild(runOptions?: IndexBuilderRunOptions): Promise<void> {
    await this.service.rebuild(runOptions);
  }

  /** Hash the scope and return changed paths, including indexed deletions. */
  async refresh(runOptions?: IndexBuilderRunOptions): Promise<string[]> {
    return [...(await this.service.refresh(runOptions)).changedPaths];
  }

  /** The report produced by the most recent policy-enforced run. */
  get lastValidationReport(): IndexHealthReport | null {
    return this.service.lastValidationReport;
  }

  /** The run started by the latest queued operation, if any. */
  get lastRunId(): string | null {
    return this.service.lastRunId;
  }

  /** Run the public doctor API against this builder's database. */
  validate(policy: IndexValidationPolicy | ValidationProfile = {}): IndexHealthReport {
    return this.service.validate(policy);
  }

  protected resolveRunEmbedder(db: Database.Database): { provider: EmbeddingProvider | null; owned: boolean } {
    return resolveIndexRunEmbedder(db, this.options, this.embedder);
  }
}
