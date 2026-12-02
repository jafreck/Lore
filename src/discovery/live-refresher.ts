/**
 * @module discovery/live-refresher
 *
 * Coordinates live index refreshes from a change source (`FileWatcher` or
 * `FilePoller`), owning:
 *   - Serialized overlay updates via `IndexBuilder.update()`
 *   - Failed-path retry queue with automatic retry scheduling
 *   - Deferred SCIP baseline rebuilds after a quiet period (including retry
 *     scheduling when a baseline rebuild fails)
 *   - Structured logging via `LoreLogger`
 */

import { IndexBuilder } from '../indexer/index.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { EffectiveLspSettings } from '../lsp/config.js';
import type { EffectiveScipSettings } from '../scip/config.js';
import type { IndexExecutionOptions } from '../execution-policy.js';
import type { ResponseFileLimits } from '../scip/compdb.js';
import { getLogger, type LoreLogger } from '../logger.js';
import type { WalkerConfig } from './walker.js';
import { FileWatcher } from './watcher.js';
import { FilePoller } from './poller.js';

export interface ChangeSource {
  start(): void;
  stop(): void;
}

export interface LiveRefresherOptions {
  /** Change-detection mode: `'watch'` (fs events) or `'poll'` (interval scan). */
  mode: 'watch' | 'poll';
  dbPath: string;
  walkerConfig: WalkerConfig;
  embedder?: EmbeddingProvider;
  embeddings?: boolean;
  history?: boolean | { depth?: number; all?: boolean };
  lsp?: EffectiveLspSettings | null;
  scip?: EffectiveScipSettings | null;
  execution?: IndexExecutionOptions;
  responseFileLimits?: Partial<ResponseFileLimits>;
  /** Debounce window for watch mode in milliseconds. Defaults to 300. */
  debounceMs?: number;
  /** Polling interval for poll mode in milliseconds. Defaults to 5000. */
  intervalMs?: number;
  /** Delay before retrying failed overlay paths in milliseconds. Defaults to 1000. */
  retryDelayMs?: number;
  /**
   * Quiet period in milliseconds before running a background SCIP baseline
   * rebuild. Set to `0` to disable background baseline rebuilds.
   * Defaults to 10_000 (10 s).
   */
  scipQuietPeriodMs?: number;
  logger?: LoreLogger;
  /** Optional hook overriding `IndexBuilder.update()` (useful in tests). */
  onUpdate?: (changedFiles: string[]) => Promise<void>;
  /** Optional hook overriding `IndexBuilder.baselineRebuild()` (useful in tests). */
  onBaselineRebuild?: () => Promise<void>;
  /** Optional custom change source factory (useful in tests). */
  createSource?: (onChanges: (paths: string[]) => Promise<void>) => ChangeSource;
}

export class LiveRefresher {
  private readonly options: LiveRefresherOptions;
  private readonly log: LoreLogger;
  private readonly scip: EffectiveScipSettings | undefined;
  private readonly scipQuietPeriodMs: number;
  private readonly retryDelayMs: number;
  private readonly source: ChangeSource;

  private readonly pendingPaths = new Set<string>();
  private readonly pathsSinceLastScip = new Set<string>();
  private overlayRunning = false;
  private scipRunning = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private scipTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(options: LiveRefresherOptions) {
    this.options = options;
    this.log = options.logger ?? getLogger();
    this.scip = options.scip?.enabled ? options.scip : undefined;
    this.scipQuietPeriodMs = options.scipQuietPeriodMs ?? 10_000;
    this.retryDelayMs = options.retryDelayMs ?? 1_000;

    const handleChanges = (paths: string[]) => this.handleChanges(paths);
    if (options.createSource) {
      this.source = options.createSource(handleChanges);
    } else if (options.mode === 'watch') {
      this.source = new FileWatcher(options.walkerConfig, {
        debounceMs: options.debounceMs,
        onChanges: handleChanges,
        logger: this.log,
      });
    } else {
      this.source = new FilePoller(options.walkerConfig, {
        intervalMs: options.intervalMs,
        dbPath: options.dbPath,
        onChanges: handleChanges,
        logger: this.log,
      });
    }
  }

  /** Start listening for file changes. */
  start(): void {
    this.stopped = false;
    this.source.start();
  }

  /** Stop listening and cancel all pending retry / SCIP rebuild timers. */
  stop(): void {
    this.stopped = true;
    this.source.stop();
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.scipTimer !== null) {
      clearTimeout(this.scipTimer);
      this.scipTimer = null;
    }
  }

  /** Submit a batch of changed paths for overlay refresh and deferred SCIP rebuild. */
  async handleChanges(paths: string[]): Promise<void> {
    if (this.stopped || paths.length === 0) return;
    for (const p of paths) this.pendingPaths.add(p);
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    await this.flushOverlay();
  }

  // ─── Overlay execution & retry ─────────────────────────────────────────────

  private async flushOverlay(): Promise<void> {
    if (this.overlayRunning || this.stopped) return;
    this.overlayRunning = true;
    let shouldScheduleRetry = false;
    try {
      while (!this.stopped && this.pendingPaths.size > 0) {
        const batch = [...this.pendingPaths];
        this.pendingPaths.clear();

        let errorCount = 0;
        try {
          if (this.options.onUpdate) {
            await this.options.onUpdate(batch);
          } else {
            const builder = new IndexBuilder(
              this.options.dbPath,
              this.options.walkerConfig,
              this.options.embedder,
              {
                history: this.options.history ?? false,
                ...(this.options.embeddings !== undefined && { embeddings: this.options.embeddings }),
                lsp: this.options.lsp ?? false,
                scip: false,
                execution: this.options.execution,
                responseFileLimits: this.options.responseFileLimits,
              },
            );
            await builder.update(batch);
          }
          if (this.scip && this.scipQuietPeriodMs > 0) {
            this.accumulateScip(batch);
          }
        } catch (err) {
          errorCount++;
          for (const failedPath of batch) this.pendingPaths.add(failedPath);
          this.log.error('live-refresher', 'overlay refresh failed', {
            mode: this.options.mode,
            files: batch.length,
            error: err instanceof Error ? err.message : String(err),
          });
          shouldScheduleRetry = true;
          break;
        }

        this.log.indexing('live-refresher: overlay refresh complete', {
          mode: this.options.mode,
          files: batch.length,
          errors: errorCount,
        });
      }
    } finally {
      this.overlayRunning = false;
      if (!this.stopped && this.pendingPaths.size > 0) {
        if (shouldScheduleRetry) {
          this.scheduleOverlayRetry();
        } else {
          // New paths arrived after the last loop check; flush immediately.
          void this.flushOverlay();
        }
      }
    }
  }

  private scheduleOverlayRetry(): void {
    if (this.stopped || this.retryTimer !== null) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flushOverlay();
    }, this.retryDelayMs);
  }

  // ─── Deferred SCIP baseline rebuild ────────────────────────────────────────

  private accumulateScip(paths: string[]): void {
    if (this.stopped || paths.length === 0) return;
    for (const p of paths) this.pathsSinceLastScip.add(p);
    this.scheduleScipFlush();
  }

  private scheduleScipFlush(): void {
    if (this.stopped) return;
    if (this.scipTimer !== null) {
      clearTimeout(this.scipTimer);
    }
    this.scipTimer = setTimeout(() => {
      void this.flushScip();
    }, this.scipQuietPeriodMs);
  }

  private async flushScip(): Promise<void> {
    this.scipTimer = null;
    if (this.stopped || this.scipRunning) return;
    const paths = [...this.pathsSinceLastScip];
    this.pathsSinceLastScip.clear();
    if (paths.length === 0) return;

    this.scipRunning = true;
    try {
      if (this.options.onBaselineRebuild) {
        await this.options.onBaselineRebuild();
      } else {
        const builder = new IndexBuilder(
          this.options.dbPath,
          this.options.walkerConfig,
          this.options.embedder,
          {
            history: this.options.history ?? false,
            ...(this.options.embeddings !== undefined && { embeddings: this.options.embeddings }),
            ...(this.options.lsp && { lsp: this.options.lsp }),
            scip: this.scip!,
            execution: this.options.execution,
            responseFileLimits: this.options.responseFileLimits,
          },
        );
        await builder.baselineRebuild();
      }
      this.log.indexing('live-refresher: baseline rebuild complete', {
        mode: this.options.mode,
        files: paths.length,
      });
    } catch (err) {
      for (const p of paths) this.pathsSinceLastScip.add(p);
      this.log.error('live-refresher', 'baseline rebuild failed', {
        mode: this.options.mode,
        files: paths.length,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.scipRunning = false;
      // Re-schedule when paths failed OR new changes arrived mid-rebuild.
      if (!this.stopped && this.pathsSinceLastScip.size > 0) {
        this.scheduleScipFlush();
      }
    }
  }
}
