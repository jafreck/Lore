/**
 * @module discovery/watcher
 *
 * FileWatcher wraps Node's built-in `fs.watch` to detect create/update/delete
 * events in a directory tree, debounces/batches them, and emits the affected
 * paths via `onChanges`.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { getLogger, type LoreLogger } from '../logger.js';
import type { WalkerConfig } from './walker.js';
import { isExcludedPath } from './walker.js';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Configuration options for FileWatcher. */
export interface WatcherOptions {
  /** Whether the watcher is active. Defaults to `true`. */
  enabled?: boolean;
  /** Debounce window in milliseconds before emitting batched changes. Defaults to 300. */
  debounceMs?: number;
  /** Callback invoked with the debounced list of changed absolute paths. */
  onChanges?: (changedPaths: string[]) => void | Promise<void>;
  /** Logger instance. Falls back to the global logger when omitted. */
  logger?: LoreLogger;
}

// ─── FileWatcher ──────────────────────────────────────────────────────────────

/**
 * Watches a directory tree for file changes and emits debounced batches of
 * changed paths.
 */
export class FileWatcher {
  private readonly walkerConfig: WalkerConfig;
  private readonly debounceMs: number;
  private readonly enabled: boolean;
  private readonly onChangesCb: ((changedPaths: string[]) => void | Promise<void>) | undefined;
  private readonly subscribers = new Set<(changedPaths: string[]) => void | Promise<void>>();
  private readonly log: LoreLogger;

  private watcher: fs.FSWatcher | null = null;
  private pendingPaths: Set<string> = new Set();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private flushRunning = false;
  private stopped = false;

  constructor(walkerConfig: WalkerConfig, options: WatcherOptions = {}) {
    this.walkerConfig = walkerConfig;
    this.debounceMs = options.debounceMs ?? 300;
    this.enabled = options.enabled ?? true;
    this.onChangesCb = options.onChanges;
    this.log = options.logger ?? getLogger();
  }

  /** Begin watching `walkerConfig.rootDir` recursively for file changes. */
  start(): void {
    if (!this.enabled || this.watcher) return;
    this.stopped = false;

    this.watcher = fs.watch(
      this.walkerConfig.rootDir,
      { recursive: true },
      (_event, filename) => {
        if (!filename) return;
        if (isExcludedPath(filename, this.walkerConfig)) return;

        const absPath = resolveWatcherPath(this.walkerConfig.rootDir, filename);
        this.pendingPaths.add(absPath);
        this.scheduleFlush();
      },
    );

    this.watcher.on('error', (err) => {
      this.log.error('FileWatcher', String(err));
    });
  }

  /** Stop watching and cancel any pending debounce flush. */
  stop(): void {
    this.stopped = true;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  subscribe(listener: (changedPaths: string[]) => void | Promise<void>): () => void {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  // ─── Private helpers ──────────────────────────────────────────────────────

  private scheduleFlush(): void {
    if (this.stopped) return;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      void this.flush();
    }, this.debounceMs);
  }

  private async flush(): Promise<void> {
    this.debounceTimer = null;
    if (this.flushRunning || this.stopped) return;
    this.flushRunning = true;
    try {
      const paths = [...this.pendingPaths];
      this.pendingPaths.clear();
      if (paths.length === 0) return;

      const listeners = [...(this.onChangesCb ? [this.onChangesCb] : []), ...this.subscribers];
      const settled = await Promise.allSettled(listeners.map(listener => {
        try { return Promise.resolve(listener(paths)); } catch (error) { return Promise.reject(error); }
      }));
      for (const result of settled) if (result.status === 'rejected') this.log.error('FileWatcher', String(result.reason));
    } finally {
      this.flushRunning = false;
      if (!this.stopped && this.pendingPaths.size > 0) {
        this.scheduleFlush();
      }
    }
  }
}

/** Resolve watcher-emitted filenames from the process working directory, not the configured root. */
export function resolveWatcherPath(rootDir: string, filename: string): string {
  return path.resolve(rootDir, filename);
}
