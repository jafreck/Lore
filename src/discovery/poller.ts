/**
 * @module discovery/poller
 *
 * FilePoller periodically walks the directory tree, diffs file mtimes against
 * a stored snapshot (reconciling against persisted DB hashes on the initial
 * scan when `dbPath` is supplied), and emits changed paths via `onChanges`.
 */

import * as fs from 'node:fs';
import { getLogger, type LoreLogger } from '../logger.js';
import { walkFiles } from './walker.js';
import type { WalkerConfig } from './walker.js';
import { openReadOnly } from '../db/read-only.js';
import { collectRefreshChanges, resolveIndexBranch } from '../indexer/refresh.js';

// ─── Snapshot diffing ─────────────────────────────────────────────────────────

export interface MtimeEntry {
  path: string;
  mtime: number | null;
}

export interface SnapshotDiff {
  changed: string[];
  newSnapshot: Map<string, number>;
}

/**
 * Compute which files changed by comparing current entries against
 * a previous mtime snapshot. Returns the list of changed paths
 * (created, modified, or deleted) and the updated snapshot.
 */
export function diffMtimeSnapshot(
  prevSnapshot: Map<string, number>,
  currentEntries: MtimeEntry[],
): SnapshotDiff {
  const changed: string[] = [];
  const newSnapshot = new Map(prevSnapshot);
  const currentPaths = new Set<string>();

  for (const entry of currentEntries) {
    if (entry.mtime === null) continue; // skip unreadable files
    currentPaths.add(entry.path);
    const prev = prevSnapshot.get(entry.path);
    if (prev === undefined || prev !== entry.mtime) {
      changed.push(entry.path);
      newSnapshot.set(entry.path, entry.mtime);
    }
  }

  // Detect deletions
  for (const [p] of prevSnapshot) {
    if (!currentPaths.has(p)) {
      changed.push(p);
      newSnapshot.delete(p);
    }
  }

  return { changed, newSnapshot };
}

// ─── Types ────────────────────────────────────────────────────────────────────

/** Configuration options for FilePoller. */
export interface PollerOptions {
  /** Whether the poller is active. Defaults to `true`. */
  enabled?: boolean;
  /** Polling interval in milliseconds. Defaults to 5000 (5 s). */
  intervalMs?: number;
  /** Optional DB path used for initial hash reconciliation against persisted files. */
  dbPath?: string;
  /** Callback invoked with changed absolute paths detected in a poll cycle. */
  onChanges?: (changedPaths: string[]) => void | Promise<void>;
  /** Logger instance. Falls back to the global logger when omitted. */
  logger?: LoreLogger;
}

// ─── FilePoller ───────────────────────────────────────────────────────────────

/**
 * Polls a directory tree on a configurable interval, compares mtimes against
 * a snapshot, and emits changed paths via `onChanges`.
 */
export class FilePoller {
  private readonly walkerConfig: WalkerConfig;
  private readonly intervalMs: number;
  private readonly enabled: boolean;
  private readonly dbPath: string | undefined;
  private readonly onChangesCb: ((changedPaths: string[]) => void | Promise<void>) | undefined;
  private readonly subscribers = new Set<(changedPaths: string[]) => void | Promise<void>>();
  private readonly log: LoreLogger;

  /** Maps absolute path → last seen mtime (ms since epoch). */
  private snapshot: Map<string, number> = new Map();
  private snapshotInitialized = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private pollRunning = false;
  private stopped = false;

  constructor(walkerConfig: WalkerConfig, options: PollerOptions = {}) {
    this.walkerConfig = walkerConfig;
    this.intervalMs = options.intervalMs ?? 5000;
    this.enabled = options.enabled ?? true;
    this.dbPath = options.dbPath;
    this.onChangesCb = options.onChanges;
    this.log = options.logger ?? getLogger();
  }

  /** Begin polling `walkerConfig.rootDir` at the configured interval. */
  start(): void {
    if (!this.enabled || this.timer !== null) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.poll();
    }, this.intervalMs);
  }

  /** Stop the polling interval. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }

  }

  subscribe(listener: (changedPaths: string[]) => void | Promise<void>): () => void {
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  // ─── Private helpers ──────────────────────────────────────────────────────

  private async poll(): Promise<void> {
    if (this.pollRunning || this.stopped) return;
    this.pollRunning = true;
    try {
      let entries: { path: string }[];
      try {
        entries = await walkFiles(this.walkerConfig);
      } catch (err) {
        this.log.error('FilePoller', String(err));
        return;
      }
      if (this.stopped) return;

      // Stat files in batches and collect mtime entries
      const mtimeEntries: MtimeEntry[] = [];
      const STAT_BATCH_SIZE = 100;
      for (let i = 0; i < entries.length; i += STAT_BATCH_SIZE) {
        const batch = entries.slice(i, i + STAT_BATCH_SIZE);
        const stats = await Promise.all(
          batch.map(async (entry) => {
            try {
              const stat = await fs.promises.stat(entry.path);
              return { path: entry.path, mtime: stat.mtimeMs };
            } catch {
              return { path: entry.path, mtime: null };
            }
          }),
        );
        if (this.stopped) return;
        mtimeEntries.push(...stats);
      }

      const snapshotDiff = diffMtimeSnapshot(this.snapshot, mtimeEntries);
      let changed = snapshotDiff.changed;
      const { newSnapshot } = snapshotDiff;
      if (!this.snapshotInitialized && this.dbPath && this.dbPath !== ':memory:') {
        try {
          const db = openReadOnly(this.dbPath);
          try {
            changed = await collectRefreshChanges(
              db,
              this.walkerConfig,
              resolveIndexBranch(this.walkerConfig),
            );
          } finally {
            db.close();
          }
        } catch (err) {
          this.log.error('FilePoller', String(err));
          return;
        }
        if (this.stopped) return;
      }
      this.snapshotInitialized = true;
      this.snapshot = newSnapshot;

      if (changed.length > 0) {
        const listeners = [...(this.onChangesCb ? [this.onChangesCb] : []), ...this.subscribers];
        const settled = await Promise.allSettled(listeners.map(listener => {
          try { return Promise.resolve(listener(changed)); } catch (error) { return Promise.reject(error); }
        }));
        for (const result of settled) if (result.status === 'rejected') this.log.error('FilePoller', String(result.reason));
      }

      this.log.indexing('FilePoller: poll cycle complete', {
        changed: changed.length,
      });
    } finally {
      this.pollRunning = false;
    }
  }
}
