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
import { createIndexService, type DefaultIndexService } from './service.js';

export type { ResolvedIndexBuilderConfiguration } from './configuration.js';

/** Thin CLI/runtime indexing entry point. The service returns exact publications. */
export class IndexBuilder {
  private readonly service: DefaultIndexService;

  constructor(
    dbPath: string,
    walkerConfig: WalkerConfig,
    embedder?: EmbeddingProvider,
    options: IndexBuilderOptions = {},
  ) {
    this.service = createIndexService(dbPath, walkerConfig, embedder, options);
  }

  /** Resolve repository requests and host grants lazily, caching successful resolution. */
  resolveConfiguration(): Promise<ResolvedIndexBuilderConfiguration> {
    return this.service.resolveConfiguration();
  }

  /** Build and publish a baseline. */
  async build(runOptions?: IndexRunOptions): Promise<void> {
    await this.service.build(runOptions);
  }

  /** Incrementally process absolute file paths; relative paths resolve from cwd. */
  async update(changedFiles: string[], runOptions?: IndexRunOptions): Promise<void> {
    await this.service.update(changedFiles.map((input) => resolve(input)), runOptions);
  }

  /** Rebuild and atomically promote a new baseline generation. */
  async baselineRebuild(runOptions?: IndexRunOptions): Promise<void> {
    await this.service.rebuild(runOptions);
  }

  /** Hash the scope and return changed paths, including indexed deletions. */
  async refresh(runOptions?: IndexRunOptions): Promise<string[]> {
    return [...(await this.service.refresh(runOptions)).changedPaths];
  }
}
