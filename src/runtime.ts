/**
 * @module runtime
 *
 * `LoreRuntime` centralises the lifecycle of all long-lived resources that a
 * Lore session needs: embedding providers and file-change refreshers
 * (watcher / poller).
 *
 * Hosts own process signals; this runtime owns only the resources it starts.
 */

import * as fs from 'node:fs';
import type { EmbeddingProvider } from './embeddings/embedder.js';
import type { EffectiveLspSettings } from './lsp/config.js';
import type { EffectiveScipSettings } from './scip/config.js';
import type { IndexExecutionOptions } from './execution-policy.js';
import type { WalkerConfig } from './discovery/walker.js';
import type { ResponseFileLimits } from './scip/compdb.js';
import type { ChangeSource, LiveRefresherOptions } from './discovery/live-refresher.js';
import type {
  IndexService, RuntimeService,
} from './services/contracts.js';
import { getLogger, type LoreLogger } from './logger.js';
import { createRuntimeIndexService, type RuntimeIndexServiceFactory } from './runtime-index-service.js';

export { createRuntimeIndexService } from './runtime-index-service.js';
export type { RuntimeIndexOptions, RuntimeIndexServiceFactory } from './runtime-index-service.js';

// ─── RuntimeConfig ────────────────────────────────────────────────────────────

/** Immutable bag of settings collected from CLI flags / programmatic callers. */
export interface RuntimeConfig {
  /** Path to the Lore SQLite knowledge-base file. */
  dbPath: string;
  /** Root directory of the project being indexed. */
  rootDir: string;
  /** Walker configuration (root, globs, extensions, and optional branch). */
  walkerConfig: WalkerConfig;

  // ── Policy flags ───────────────────────────────────────────────────────────
  /** Git branch / ref policy. */
  branch?: string;
  /** Embedding model identifier (default resolved internally). */
  embeddingModel?: string;
  /** Explicit embedding policy. `false` prevents persisted model reuse. */
  embeddings?: boolean;
  /** LSP enrichment policy. `null` = disabled. */
  lsp?: EffectiveLspSettings | null;
  /** SCIP enrichment policy. `null` = disabled. */
  scip?: EffectiveScipSettings | null;
  /** Host-trusted subprocess/build/custom-command permissions. */
  execution?: IndexExecutionOptions;
  /** Git history ingestion policy. */
  history?: boolean | { depth?: number; all?: boolean };
  /** Compilation response-file budgets retained across live refresh cycles. */
  responseFileLimits?: Partial<ResponseFileLimits>;
  /** Refresh mode: `'none'` (one-shot), `'watch'`, or `'poll'`. */
  refreshMode?: 'none' | 'watch' | 'poll';
  /** Index service supplied by the writable composition (borrowed). */
  indexService?: IndexService;
  /** Caller-owned embedding provider; the runtime never disposes it. */
  embedder?: EmbeddingProvider;
  changeSource?: ChangeSource;
  debounceMs?: number;
  intervalMs?: number;
  retryDelayMs?: number;
  scipQuietPeriodMs?: number;
  createIndexService?: RuntimeIndexServiceFactory;
  createEmbedder?: (model: string) => EmbeddingProvider | Promise<EmbeddingProvider>;
  createRefresher?: (options: LiveRefresherOptions) => Refresher | Promise<Refresher>;
  createChangeSource?: (onChanges: (paths: string[]) => Promise<void>) => ChangeSource;
}

/** Optional runtime resources, also accepted directly on `RuntimeConfig`. */
export interface RuntimeResources {
  indexService?: IndexService;
  embedder?: EmbeddingProvider;
  changeSource?: ChangeSource;
  createIndexService?: RuntimeIndexServiceFactory;
  createEmbedder?: (model: string) => EmbeddingProvider | Promise<EmbeddingProvider>;
  createRefresher?: (options: LiveRefresherOptions) => Refresher | Promise<Refresher>;
  createChangeSource?: (onChanges: (paths: string[]) => Promise<void>) => ChangeSource;
}

// ─── Stoppable refresher abstraction ──────────────────────────────────────────

/** Minimal interface shared by FileWatcher and FilePoller. */
export interface Refresher {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}

// ─── LoreRuntime ──────────────────────────────────────────────────────────────

/**
 * Owns the lifecycle of all long-lived Lore resources.
 *
 * Typical usage:
 * ```ts
 * const runtime = new LoreRuntime(config);
 * await runtime.start();
 * // ... do work ...
 * await runtime.shutdown();
 * ```
 */
export class LoreRuntime implements RuntimeService {
  readonly config: RuntimeConfig;
  readonly log: LoreLogger;

  private _embedder: EmbeddingProvider | null = null;
  private ownsEmbedder = false;
  private _refresher: Refresher | null = null;
  private _started = false;
  private _startPromise: Promise<void> | null = null;
  private indexService: IndexService | undefined;
  private indexPromise: Promise<IndexService> | undefined;
  private readonly resources: RuntimeResources;

  constructor(config: RuntimeConfig, logger?: LoreLogger | null, resources?: RuntimeResources);
  constructor(config: RuntimeConfig, resources?: RuntimeResources);
  constructor(
    config: RuntimeConfig,
    loggerOrResources?: LoreLogger | RuntimeResources | null,
    resources: RuntimeResources = {},
  ) {
    this.config = config;
    const isLogger = loggerOrResources && typeof (loggerOrResources as LoreLogger).startup === 'function'
      && typeof (loggerOrResources as LoreLogger).indexing === 'function';
    const isResources = loggerOrResources != null && !isLogger;
    this.log = isResources ? getLogger() : (loggerOrResources as LoreLogger | null | undefined) ?? getLogger();
    this.resources = isResources ? loggerOrResources as RuntimeResources : resources;
  }

  // ─── Accessors ─────────────────────────────────────────────────────────────

  /** The live embedding provider, or `undefined` if embeddings are disabled. */
  get embedder(): EmbeddingProvider | undefined {
    return this._embedder ?? undefined;
  }

  /** The live file-change refresher, or `undefined` if refresh mode is `'none'`. */
  get refresher(): Refresher | undefined {
    return this._refresher ?? undefined;
  }

  get started(): boolean {
    return this._started;
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Initialise optional long-lived resources (embedder, watcher/poller).
   *
   * Safe to call multiple times — subsequent calls are no-ops.
   */
  start(): Promise<void> {
    if (this._started) return this._startPromise ?? Promise.resolve();
    this._started = true;
    this._startPromise = this.startResources().finally(() => { this._startPromise = null; });
    return this._startPromise;
  }

  private async startResources(): Promise<void> {
    // ── Embedder ─────────────────────────────────────────────────────────────
    const borrowed = this.config.embedder ?? this.resources.embedder;
    if (borrowed) {
      this._embedder = borrowed;
    } else {
      let embeddingModel: string | undefined;
      if (this.config.embeddings !== false) {
        embeddingModel = this.config.embeddingModel ?? await this.readPersistedEmbeddingModel();
        if (!embeddingModel && this.config.embeddings === true) {
          const { DEFAULT_EMBEDDING_MODEL } = await import('./embeddings/embedder.js');
          embeddingModel = DEFAULT_EMBEDDING_MODEL;
        }
      }
      if (embeddingModel) {
        try {
          const createEmbedder = this.config.createEmbedder ?? this.resources.createEmbedder;
          if (createEmbedder) {
            this._embedder = await createEmbedder(embeddingModel);
          } else {
            const { LazyEmbeddingProvider } = await import('./embeddings/embedder.js');
            this._embedder = new LazyEmbeddingProvider(embeddingModel);
          }
          this.ownsEmbedder = true;
          this.log.startup('embedding model configured (lazy — loads on first use)', {
            embeddingModel,
            embeddingReady: false,
          });
        } catch {
          this.log.warn(
            'startup',
            'embedding model unavailable, continuing without embeddings',
            { embeddingModel },
          );
        }
      }
    }

    // A live refresher must never begin by applying overlays to an
    // uninitialized database. Refresh performs a full hidden-generation build
    // when no promoted baseline exists and propagates a clear startup failure.
    const refreshMode = this.config.refreshMode ?? 'none';
    if (refreshMode === 'watch' || refreshMode === 'poll') {
      let index: IndexService;
      let settings: { lsp?: EffectiveLspSettings | null; scip?: EffectiveScipSettings | null } | undefined;
      try {
        index = await this.getIndexService();
        settings = this.config.indexService || this.resources.indexService
          || this.config.createIndexService || this.resources.createIndexService
          || this.config.lsp === undefined || this.config.scip === undefined
          ? await this.resolveServiceSettings(index)
          : undefined;
      } catch (error) {
        await this.disposeOwnedEmbedder();
        this._started = false;
        throw error;
      }
      try {
        await index.refresh();
      } catch (error) {
        await this.disposeOwnedEmbedder();
        this._started = false;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Cannot start ${refreshMode} refresh without a valid baseline: ${message}`,
        );
      }
      try {
        const { LiveRefresher } = await import('./discovery/live-refresher.js');
        const refresherOptions: LiveRefresherOptions = {
          mode: refreshMode,
          dbPath: this.config.dbPath,
          walkerConfig: this.config.walkerConfig,
          indexService: index!,
          embedder: this._embedder ?? undefined,
          history: this.config.history,
          ...(this.config.embeddings !== undefined && { embeddings: this.config.embeddings }),
          execution: this.config.execution,
          responseFileLimits: this.config.responseFileLimits,
          lsp: this.config.lsp !== undefined ? this.config.lsp : settings?.lsp ?? null,
          scip: this.config.scip !== undefined ? this.config.scip : settings?.scip ?? null,
          debounceMs: this.config.debounceMs,
          intervalMs: this.config.intervalMs,
          retryDelayMs: this.config.retryDelayMs,
          scipQuietPeriodMs: this.config.scipQuietPeriodMs,
          changeSource: this.config.changeSource ?? this.resources.changeSource,
          createSource: this.config.createChangeSource ?? this.resources.createChangeSource,
          logger: this.log,
        };
        const createRefresher = this.config.createRefresher ?? this.resources.createRefresher;
        const refresher = createRefresher
          ? await createRefresher(refresherOptions)
          : new LiveRefresher(refresherOptions);
        this._refresher = refresher;
        await refresher.start();
        this.log.startup(`${refreshMode} mode started`, {
          rootDir: this.config.rootDir,
          embeddingEnabled: !!this._embedder,
        });
      } catch (error) {
        if (this._refresher) {
          try { await this._refresher.stop(); } catch { /* best-effort */ }
          this._refresher = null;
        }
        await this.disposeOwnedEmbedder();
        this._started = false;
        throw error;
      }
    }
  }

  private async resolveServiceSettings(index: IndexService): Promise<{
    lsp?: EffectiveLspSettings | null;
    scip?: EffectiveScipSettings | null;
  }> {
    if ((this.config.lsp !== undefined && this.config.lsp !== null)
      && (this.config.scip !== undefined && this.config.scip !== null)) return {};
    if (typeof index.resolveConfiguration !== 'function') return {};
    return index.resolveConfiguration();
  }

  private getIndexService(): Promise<IndexService> {
    if (this.indexService) return Promise.resolve(this.indexService);
    if (this.indexPromise) return this.indexPromise;
    const supplied = this.config.indexService ?? this.resources.indexService;
    if (supplied) {
      this.indexService = supplied;
      return Promise.resolve(supplied);
    }
    const factory = this.config.createIndexService ?? this.resources.createIndexService ?? createRuntimeIndexService;
    this.indexPromise = Promise.resolve(factory(
      this.config.dbPath,
      this.config.walkerConfig,
      this._embedder ?? undefined,
      {
        history: this.config.history,
        ...(this.config.embeddings !== undefined && { embeddings: this.config.embeddings }),
        ...(this.config.embeddingModel !== undefined && { embeddingModel: this.config.embeddingModel }),
        ...(this.config.lsp !== undefined && { lsp: this.config.lsp ?? false }),
        ...(this.config.scip !== undefined && { scip: this.config.scip ?? false }),
        execution: this.config.execution,
        responseFileLimits: this.config.responseFileLimits,
      },
    )).then((index) => {
      this.indexService = index;
      return index;
    }).catch((error) => {
      this.indexPromise = undefined;
      throw error;
    });
    return this.indexPromise;
  }

  /**
   * Gracefully tear down all managed resources.
   *
   * Safe to call multiple times — subsequent calls are no-ops.
   */
  async shutdown(): Promise<void> {
    if (this._startPromise) {
      try { await this._startPromise; } catch { return; }
    }
    if (!this._started) return;
    this._started = false;

    try {
      if (this._refresher) {
        await this._refresher.stop();
      }
    } finally {
      this._refresher = null;
      await this.disposeOwnedEmbedder();
    }
  }

  private async disposeOwnedEmbedder(): Promise<void> {
    if (this.ownsEmbedder && this._embedder) {
      try { await this._embedder.dispose(); } catch { /* best-effort */ }
      if (!this.config.indexService && !this.resources.indexService) {
        this.indexService = undefined;
        this.indexPromise = undefined;
      }
    }
    this._embedder = null;
    this.ownsEmbedder = false;
  }

  private async readPersistedEmbeddingModel(): Promise<string | undefined> {
    if (this.config.dbPath === ':memory:' || !fs.existsSync(this.config.dbPath)) return undefined;
    try {
      const { openReadOnly } = await import('./db/read-only.js');
      const db = openReadOnly(this.config.dbPath);
      try {
        const row = db.prepare(
          "SELECT value FROM lore_meta WHERE key = 'embedding_model'",
        ).get() as { value: string } | undefined;
        return row?.value || undefined;
      } finally {
        db.close();
      }
    } catch {
      return undefined;
    }
  }

}
