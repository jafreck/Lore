/**
 * @module indexer/index
 *
 * Compatibility façade for the indexing service. Baseline validation and
 * promotion are coordinated after the pipeline, not as pipeline stages.
 */

import { resolve } from 'node:path';
import type { WalkerConfig } from '../discovery/walker.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { IndexRunOptions } from '../services/contracts.js';
import type {
  IndexBuilderOptions, ResolvedIndexBuilderConfiguration,
} from './configuration.js';
import { resolveIndexBranch } from './refresh.js';
import { createIndexService, type DefaultIndexService } from './service.js';
import {
  validateIndex,
  type IndexHealthReport,
} from '../validation/index-health.js';
import type { IndexValidationPolicy, ValidationProfile } from '../validation/config.js';

export type {
  IndexBuilderOptions,
  ResolvedIndexBuilderConfiguration,
} from './configuration.js';

/** Per-call compatibility options for the original builder facade. */
export type IndexBuilderRunOptions = IndexRunOptions;

/** Thin CLI/runtime indexing entry point. The service returns exact publications. */
export class IndexBuilder {
  private readonly service: DefaultIndexService;
  private _lastValidationReport: IndexHealthReport | null = null;
  private _lastRunId: string | null = null;

  constructor(
    private readonly dbPath: string,
    private readonly walkerConfig: WalkerConfig,
    embedder?: EmbeddingProvider,
    private readonly options: IndexBuilderOptions = {},
  ) {
    this.service = createIndexService(dbPath, walkerConfig, embedder, options);
  }

  /** Resolve repository requests and host grants lazily, caching successful resolution. */
  resolveConfiguration(): Promise<ResolvedIndexBuilderConfiguration> {
    return this.service.resolveConfiguration();
  }

  /** Build and publish a baseline. */
  async build(runOptions?: IndexBuilderRunOptions): Promise<void> {
    this._lastRunId = null;
    this.record(await this.service.build(runOptions));
  }

  /** Incrementally process absolute file paths; relative paths resolve from cwd. */
  async update(changedFiles: string[], runOptions?: IndexBuilderRunOptions): Promise<void> {
    this._lastRunId = null;
    this.record(await this.service.update(changedFiles.map((input) => resolve(input)), runOptions));
  }

  /** Rebuild and atomically promote a new baseline generation. */
  async baselineRebuild(runOptions?: IndexBuilderRunOptions): Promise<void> {
    this._lastRunId = null;
    this.record(await this.service.rebuild(runOptions));
  }

  /** Hash the scope and return changed paths, including indexed deletions. */
  async refresh(runOptions?: IndexBuilderRunOptions): Promise<string[]> {
    this._lastRunId = null;
    const result = await this.service.refresh(runOptions);
    if (result.publication) this.record(result.publication);
    return [...result.changedPaths];
  }

  /** The report produced by the most recent policy-enforced run. */
  get lastValidationReport(): IndexHealthReport | null {
    return this._lastValidationReport;
  }

  /** Run identifier for the most recent invocation on this builder. */
  get lastRunId(): string | null {
    return this._lastRunId;
  }

  /** Run the public doctor API against this builder's database. */
  validate(policy: IndexValidationPolicy | ValidationProfile = {}): IndexHealthReport {
    return validateIndex(this.dbPath, {
      rootDir: this.walkerConfig.rootDir,
      scipScope: this.options.scipScope,
      walkerConfig: this.walkerConfig,
      branch: resolveIndexBranch(this.walkerConfig),
      policy: typeof policy === 'string' ? { profile: policy } : policy,
    });
  }

  private record(publication: { runId: string; validation?: IndexHealthReport }): void {
    this._lastRunId = publication.runId;
    if (publication.validation) this._lastValidationReport = publication.validation;
  }
}
