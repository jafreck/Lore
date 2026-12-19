/**
 * @module indexer/index
 *
 * The `IndexBuilder` class is a **façade** over the composable
 * `IndexPipeline` and its stage objects.
 *
 * Every build, rebuild, and overlay update uses this stage order:
 * ```
 * ScipIndexerStage → FileDiscoveryStage → LspExtractionStage
 *   → ImportResolutionStage
 *   → [LspEnrichmentStage + git-history]
 *   → symbol-resolution → ReverseDepsStage
 *   → EmbeddingStage → FtsRefreshStage
 * ```
 *
 * Individual stages branch on the current layer. `ScipIndexerStage` writes
 * baseline structural data only. `LspExtractionStage` performs bounded
 * baseline supplementation and changed-file overlay extraction. Baseline
 * validation and atomic generation promotion happen after the pipeline;
 * promotion is not a pipeline stage.
 *
 * Extraction → enrichment → resolution → reverse-dependency → derived-index
 * ordering is load-bearing and enforced structurally by the pipeline.
 */

import { resolve } from 'node:path';
import { openDb, type Database } from '../db/schema.js';
import { getLoreMeta } from '../db/meta.js';
import { walkFiles, type WalkerConfig } from '../discovery/walker.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import { DEFAULT_EMBEDDING_MODEL, LazyEmbeddingProvider } from '../embeddings/embedder.js';
import {
  loadLspSettingsFromLoreConfig,
  resolveEffectiveLspSettings,
  type EffectiveLspSettings,
  type LspSettingsOverrides,
} from '../lsp/config.js';
import {
  loadScipSettingsFromLoreConfig,
  resolveEffectiveScipSettings,
  type EffectiveScipSettings,
  type ScipSettingsOverrides,
} from '../scip/config.js';
import { readRawLoreConfig, type RawLoreConfig } from '../config/lore-config.js';
import {
  loadUnitsSettingsFromLoreConfig,
  mergeUnitsSettings,
  type UnitsSettingsOverrides,
} from '../config/units-config.js';
import {
  resolveIndexExecutionPolicy,
  type IndexExecutionOptions,
} from '../execution-policy.js';
import {
  loadValidationPolicyFromLoreConfig,
  resolveIndexValidationPolicy,
  type IndexValidationPolicy,
  type ValidationProfile,
} from '../validation/config.js';
import {
  validateIndex,
  type IndexHealthReport,
} from '../validation/index-health.js';
import { collectRefreshChanges, resolveIndexBranch } from './refresh.js';
import { withDbWriter, type DbWriterLease } from './writer-queue.js';
import { discoverCompilationDatabase, type ResponseFileLimits } from '../scip/compdb.js';
import { canonicalScopeRequest, resolveScipScope, type ResolvedScipScope, type ScipScope } from '../scip/scope.js';
import {
  runIndexPipeline,
  type IndexRunMode,
  type ResolvedIndexBuilderConfiguration,
} from './run-pipeline.js';

export type { ResolvedIndexBuilderConfiguration };

// ─── Types ────────────────────────────────────────────────────────────────────

export interface IndexBuilderOptions {
  history?: boolean | { depth?: number; all?: boolean };
  /** Explicit embedding policy. `false` also disables persisted model reuse. */
  embeddings?: boolean;
  embeddingModel?: string;
  /** `false` disables LSP; an object is merged over repository/default settings. */
  lsp?: boolean | LspSettingsOverrides | EffectiveLspSettings;
  /** `false` disables SCIP; an object is merged over repository/default settings. */
  scip?: boolean | ScipSettingsOverrides | EffectiveScipSettings;
  /** Host-owned file/language scope, intersected with WalkerConfig; grants no execution. */
  scipScope?: ScipScope;
  /** Optional unit discovery overrides (exclusions and validation tiers). */
  units?: UnitsSettingsOverrides;
  /** Host-trusted execution capabilities. Never loaded from `.lore.config`. */
  execution?: IndexExecutionOptions;
  /** Cooperatively cancel indexing between bounded batches and subprocesses. */
  signal?: AbortSignal;
  /** Optional timeout for the complete pipeline run, in milliseconds. */
  pipelineTimeoutMs?: number;
  /** Validate after each completed run; `false` explicitly disables repository policy. */
  validation?: IndexValidationPolicy | ValidationProfile | false;
  /** Compilation response-file budgets, applied independently to each entry. */
  responseFileLimits?: Partial<ResponseFileLimits>;
}

/** Per-call execution options for `IndexBuilder.build()`, `update()`, `baselineRebuild()`, and `refresh()`. */
export interface IndexBuilderRunOptions {
  /** Cooperatively cancel this invocation between batches and active subprocesses. */
  signal?: AbortSignal;
  /** @internal Observe the exact run belonging to this invocation. */
  onRunStarted?: (runId: string) => void;
}

// ─── IndexBuilder (façade) ────────────────────────────────────────────────────

/**
 * Façade over the composable `IndexPipeline`.
 *
 * Exposes indexing operations while delegating their work to pipeline stages.
 *
 * @example
 * ```ts
 * const builder = new IndexBuilder('/path/to/lore.db', { rootDir: '/path/to/src' });
 * await builder.build();
 * ```
 */
export class IndexBuilder {
  private readonly dbPath: string;
  private readonly walkerConfig: WalkerConfig;
  private readonly embedder: EmbeddingProvider | null;
  private readonly history: boolean | { depth?: number; all?: boolean };
  private readonly embeddings: boolean | undefined;
  private readonly embeddingModel: string | null;
  private readonly options: IndexBuilderOptions;
  private readonly signal: AbortSignal | undefined;
  private readonly pipelineTimeoutMs: number | undefined;
  private _resolvedConfiguration: ResolvedIndexBuilderConfiguration | null = null;
  private _lastValidationReport: IndexHealthReport | null = null;
  private _lastRunId: string | null = null;

  constructor(
    dbPath: string,
    walkerConfig: WalkerConfig,
    embedder?: EmbeddingProvider,
    options: IndexBuilderOptions = {},
  ) {
    this.dbPath = dbPath;
    this.walkerConfig = walkerConfig;
    this.options = options;

    if (embedder) {
      this.embedder = embedder;
      this.embeddingModel = embedder.modelName;
    } else {
      this.embeddingModel = options.embeddingModel ?? null;
      this.embedder = null;
    }

    this.history = options.history ?? false;
    this.embeddings = options.embeddings;
    this.signal = options.signal;
    this.pipelineTimeoutMs = options.pipelineTimeoutMs !== undefined
      && Number.isFinite(options.pipelineTimeoutMs)
      && options.pipelineTimeoutMs > 0
      ? options.pipelineTimeoutMs
      : undefined;
  }

  // ─── Build mode discriminated union ──────────────────────────────────────

  /** Describes which kind of index run to perform. */

  // ─── Public API ──────────────────────────────────────────────────────────

  /** Enqueue `fn` on the process-wide queue for this database path. */
  private _enqueue<T>(fn: (lease: DbWriterLease | null) => Promise<T>): Promise<T> {
    return withDbWriter(this.dbPath, fn);
  }

  /**
   * Resolve repository requests and explicit overrides without opening a DB.
   * Filesystem/config errors are intentionally deferred here rather than being
   * thrown by the constructor. The result is cached for this builder instance.
   */
  async resolveConfiguration(): Promise<ResolvedIndexBuilderConfiguration> {
    if (this._resolvedConfiguration) return this._resolvedConfiguration;

    let rawConfigLoaded = false;
    let rawConfig: RawLoreConfig | null = null;
    const getRawConfig = (): RawLoreConfig | null => {
      if (!rawConfigLoaded) {
        rawConfig = readRawLoreConfig(this.walkerConfig.rootDir);
        rawConfigLoaded = true;
      }
      return rawConfig;
    };

    const execution = resolveIndexExecutionPolicy(this.options.execution);
    const lsp = this.options.lsp === false
      ? null
      : resolveEffectiveLspSettings(
          loadLspSettingsFromLoreConfig(this.walkerConfig.rootDir, getRawConfig()),
          toLspOverrides(this.options.lsp),
          this.options.execution,
        );
    const scip = this.options.scip === false
      ? null
      : resolveEffectiveScipSettings(
          loadScipSettingsFromLoreConfig(this.walkerConfig.rootDir, getRawConfig()),
          toScipOverrides(this.options.scip),
          this.options.execution,
        );
    const scipScope = this.options.scipScope ? canonicalScopeRequest(this.options.scipScope) : null;
    const units = mergeUnitsSettings(
      loadUnitsSettingsFromLoreConfig(this.walkerConfig.rootDir, getRawConfig()),
      this.options.units,
    ) ?? null;
    const configuredValidation = this.options.validation === false || scipScope !== null
      ? undefined
      : loadValidationPolicyFromLoreConfig(this.walkerConfig.rootDir, getRawConfig());
    const explicitValidation = typeof this.options.validation === 'string'
      ? { profile: this.options.validation }
      : this.options.validation === false || this.options.validation === undefined
        ? {}
        : this.options.validation;
    const validation = this.options.validation === false
      ? null
      : configuredValidation !== undefined || this.options.validation !== undefined
        ? resolveIndexValidationPolicy(configuredValidation, explicitValidation)
        : null;

    this._resolvedConfiguration = { lsp, scip, scipScope, units, execution, validation };
    return this._resolvedConfiguration;
  }

  /**
   * Performs a full build by running the composable pipeline.
   *
   * The pipeline enforces the enrichment → resolution data-dependency
   * chain structurally (by stage ordering), not by convention.
   */
  async build(runOptions?: IndexBuilderRunOptions): Promise<void> {
    return this._enqueue((lease) => this._run({ kind: 'build' }, lease, runOptions?.signal, runOptions?.onRunStarted));
  }

  /**
   * Incrementally re-processes only the listed files using the overlay layer.
   *
   * @param changedFiles  Absolute paths of files that have changed.
   */
  async update(changedFiles: string[], runOptions?: IndexBuilderRunOptions): Promise<void> {
    return this._enqueue((lease) => this._run({ kind: 'update', changedFiles }, lease, runOptions?.signal, runOptions?.onRunStarted));
  }

  /**
   * Perform a background baseline rebuild (SCIP reconciliation).
   *
   * Writes to a new generation, then atomically promotes and cleans
   * stale overlay rows.
   */
  async baselineRebuild(runOptions?: IndexBuilderRunOptions): Promise<void> {
    return this._enqueue((lease) => this._run({ kind: 'rebuild' }, lease, runOptions?.signal, runOptions?.onRunStarted));
  }

  /**
   * Hash the configured filesystem scope and overlay only paths whose content
   * actually changed (plus indexed paths that were deleted).
   */
  async refresh(runOptions?: IndexBuilderRunOptions): Promise<string[]> {
    return this._enqueue(async (lease) => {
      this._lastRunId = null;
      const configuration = await this.resolveConfiguration();
      const scipScope = await this.resolveRunScipScope(configuration);
      const effectiveSignal = this.combineSignals(runOptions?.signal);
      effectiveSignal?.throwIfAborted();
      const db = openDb(this.dbPath);
      const branch = this.resolveBranch();
      let changedFiles: string[];
      let hasBaseline: boolean;
      try {
        changedFiles = await collectRefreshChanges(db, this.walkerConfig, branch, {
          selectedFiles: scipScope?.effectiveFiles.map(file => ({
            ...file, path: resolve(scipScope.rootDir, file.path),
          })),
          ...(effectiveSignal && { signal: effectiveSignal }),
          ...(this.pipelineTimeoutMs !== undefined && {
            deadlineAt: Date.now() + this.pipelineTimeoutMs,
          }),
        });
        hasBaseline = Boolean(db.prepare(
          `SELECT 1 AS present
             FROM baseline_generations
            WHERE branch = ?
            LIMIT 1`,
        ).get(branch));
      } finally {
        db.close();
      }

      if (!hasBaseline) {
        await this._run({ kind: 'build' }, lease, runOptions?.signal, runOptions?.onRunStarted);
      } else if (changedFiles.length > 0) {
        await this._run({ kind: 'update', changedFiles }, lease, runOptions?.signal, runOptions?.onRunStarted);
      }
      return changedFiles;
    });
  }

  /** The report produced by the most recent policy-enforced run. */
  get lastValidationReport(): IndexHealthReport | null {
    return this._lastValidationReport;
  }

  /** @internal Run identifier for the most recent invocation on this builder. */
  get lastRunId(): string | null {
    return this._lastRunId;
  }

  /** Run the public doctor API against this builder's database. */
  validate(policy: IndexValidationPolicy | ValidationProfile = {}): IndexHealthReport {
    return validateIndex(this.dbPath, {
      rootDir: this.walkerConfig.rootDir,
      scipScope: this.options.scipScope,
      walkerConfig: this.walkerConfig,
      branch: this.resolveBranch(),
      policy: typeof policy === 'string' ? { profile: policy } : policy,
    });
  }

  // ─── Unified run implementation ─────────────────────────────────────────

  private async resolveRunScipScope(
    configuration: ResolvedIndexBuilderConfiguration,
  ): Promise<ResolvedScipScope | undefined> {
    if (!configuration.scipScope) return undefined;
    return resolveScipScope(this.walkerConfig, configuration.scipScope, await walkFiles(this.walkerConfig, {
      compilationDatabase: discoverCompilationDatabase(this.walkerConfig.rootDir, undefined, {
        approvedExternalRoots: configuration.execution.allowedCwdRoots,
        responseFileLimits: this.options.responseFileLimits,
      }).database,
    }));
  }

  private combineSignals(callSignal?: AbortSignal): AbortSignal | undefined {
    const signals: AbortSignal[] = [];
    if (this.signal) signals.push(this.signal);
    if (callSignal) signals.push(callSignal);
    if (this.pipelineTimeoutMs !== undefined) {
      signals.push(AbortSignal.timeout(this.pipelineTimeoutMs));
    }
    if (signals.length === 0) return undefined;
    return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  }

  private async _run(
    mode: IndexRunMode,
    writerLease: DbWriterLease | null,
    callSignal?: AbortSignal,
    onRunStarted?: (runId: string) => void,
  ): Promise<void> {
    this._lastRunId = null;
    const runSignal = this.combineSignals(callSignal);
    runSignal?.throwIfAborted();
    const configuration = await this.resolveConfiguration();
    const scipScope = await this.resolveRunScipScope(configuration);
    runSignal?.throwIfAborted();

    await runIndexPipeline({
      dbPath: this.dbPath,
      walkerConfig: this.walkerConfig,
      branch: this.resolveBranch(),
      mode,
      configuration,
      scipScope,
      history: this.history,
      responseFileLimits: this.options.responseFileLimits,
      pipelineTimeoutMs: this.pipelineTimeoutMs,
      runSignal,
      writerLease,
      resolveRunEmbedder: (db) => this.resolveRunEmbedder(db),
      onValidationReport: (report) => {
        this._lastValidationReport = report;
      },
      onRunStarted: (runId) => { this._lastRunId = runId; onRunStarted?.(runId); },
    });
  }

  // ─── Private helpers (minimal — most logic lives in stages) ─────────────

  private resolveBranch(): string {
    return resolveIndexBranch(this.walkerConfig);
  }

  private resolveRunEmbedder(db: Database.Database): {
    provider: EmbeddingProvider | null;
    owned: boolean;
  } {
    if (this.embeddings === false) return { provider: null, owned: false };
    if (this.embedder) return { provider: this.embedder, owned: false };
    const model = this.embeddingModel
      ?? getLoreMeta(db, 'embedding_model')
      ?? (this.embeddings === true ? DEFAULT_EMBEDDING_MODEL : undefined);
    return model
      ? { provider: new LazyEmbeddingProvider(model), owned: true }
      : { provider: null, owned: false };
  }
}

function toLspOverrides(
  value: IndexBuilderOptions['lsp'],
): LspSettingsOverrides {
  if (value === undefined) return {};
  if (typeof value === 'boolean') return { enabled: value };
  return {
    ...(value.enabled !== undefined && { enabled: value.enabled }),
    ...(value.requestTimeoutMs !== undefined && { requestTimeoutMs: value.requestTimeoutMs }),
    ...(value.maxConcurrentServers !== undefined && { maxConcurrentServers: value.maxConcurrentServers }),
    ...(value.servers !== undefined && { servers: value.servers }),
    ...(value.supplementation !== undefined && { supplementation: value.supplementation }),
  };
}

function toScipOverrides(
  value: IndexBuilderOptions['scip'],
): ScipSettingsOverrides {
  if (value === undefined) return {};
  if (typeof value === 'boolean') return { enabled: value };
  return {
    ...(value.enabled !== undefined && { enabled: value.enabled }),
    ...(value.timeoutMs !== undefined && { timeoutMs: value.timeoutMs }),
    ...('timeoutMsExplicit' in value && value.timeoutMsExplicit !== undefined && {
      timeoutMsExplicit: value.timeoutMsExplicit,
    }),
    ...(value.allowBuildExecution !== undefined && {
      allowBuildExecution: value.allowBuildExecution,
    }),
    ...('autoInstall' in value && value.autoInstall !== undefined && {
      autoInstall: value.autoInstall,
    }),
    ...(value.indexers !== undefined && { indexers: value.indexers }),
    ...(value.indexDir !== undefined && { indexDir: value.indexDir }),
  };
}
