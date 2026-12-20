import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileWatcher, resolveWatcherPath } from '../../src/discovery/watcher.js';
import type { WalkerConfig } from '../../src/discovery/walker.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';

const walkerConfig: WalkerConfig = { rootDir: '/tmp/test-watcher-root' };

describe('FileWatcher', () => {
  describe('constructor and lifecycle', () => {
    it('creates a watcher with default options', () => {
      const watcher = new FileWatcher(walkerConfig);
      expect(watcher).toBeDefined();
      watcher.stop();
    });

    it('respects enabled=false', () => {
      const watcher = new FileWatcher(walkerConfig, { enabled: false });
      expect(() => watcher.start()).not.toThrow();
      watcher.stop();
    });

    it('stop is safe when not started or called twice', () => {
      const watcher = new FileWatcher(walkerConfig, { enabled: false });
      expect(() => watcher.stop()).not.toThrow();
      watcher.start();
      expect(() => {
        watcher.stop();
        watcher.stop();
      }).not.toThrow();
    });

    it('start is idempotent and stop cleans up on a real directory', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-watcher-test-'));
      try {
        const watcher = new FileWatcher({ rootDir: tmpDir });
        watcher.start();
        watcher.start();
        watcher.stop();
        watcher.stop();
      } finally {
        fs.rmSync(tmpDir, { recursive: true });
      }
    });

    it('resolves watcher-emitted names as cwd-absolute paths for relative roots', () => {
      expect(resolveWatcherPath('repo', 'src/a.ts')).toBe(path.resolve('repo', 'src/a.ts'));
      expect(resolveWatcherPath('/repo', 'src/a.ts')).toBe('/repo/src/a.ts');
    });
  });

  describe('debounced flush behavior', () => {
    it('emits accumulated paths via onChanges and clears pendingPaths', async () => {
      const batches: string[][] = [];
      const watcher = new FileWatcher(walkerConfig, {
        onChanges: async (paths) => { batches.push(paths); },
        debounceMs: 10,
      });
      (watcher as any).pendingPaths.add('/tmp/src/file1.ts');
      (watcher as any).pendingPaths.add('/tmp/src/file2.ts');
      await (watcher as any).flush();
      expect(batches).toHaveLength(1);
      expect(batches[0]).toContain('/tmp/src/file1.ts');
      expect(batches[0]).toContain('/tmp/src/file2.ts');
      expect((watcher as any).pendingPaths.size).toBe(0);
      watcher.stop();
    });

    it('skips flush when no pending paths', async () => {
      const onChanges = vi.fn();
      const watcher = new FileWatcher(walkerConfig, { onChanges });
      await (watcher as any).flush();
      expect(onChanges).not.toHaveBeenCalled();
      watcher.stop();
    });

    it('supports subscriptions for preconstructed change sources', async () => {
      const watcher = new FileWatcher(walkerConfig);
      const listener = vi.fn();
      const unsubscribe = watcher.subscribe(listener);
      (watcher as any).pendingPaths.add('/tmp/src/file.ts');
      await (watcher as any).flush();
      expect(listener).toHaveBeenCalledWith(['/tmp/src/file.ts']);
      unsubscribe();
      (watcher as any).pendingPaths.add('/tmp/src/again.ts');
      await (watcher as any).flush();
      expect(listener).toHaveBeenCalledOnce();
      watcher.stop();
    });

    it('notifies subscribers without waiting for a slow constructor callback', async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const watcher = new FileWatcher(walkerConfig, { onChanges: () => gate });
      const listener = vi.fn();
      watcher.subscribe(listener);
      (watcher as any).pendingPaths.add('/tmp/src/file.ts');
      const flushing = (watcher as any).flush();
      await Promise.resolve();
      await Promise.resolve();
      expect(listener).toHaveBeenCalledOnce();
      release();
      await flushing;
      watcher.stop();
    });

    it('logs errors through LoreLogger without throwing when onChanges rejects', async () => {
      resetLogger();
      const logger = initLogger({ level: LogLevel.SILENT });
      const errorSpy = vi.spyOn(logger, 'error');
      const watcher = new FileWatcher(walkerConfig, {
        onChanges: async () => { throw new Error('callback failed'); },
        logger,
      });
      (watcher as any).pendingPaths.add('/tmp/src/file.ts');
      await (watcher as any).flush();
      expect(errorSpy).toHaveBeenCalledWith('FileWatcher', expect.stringContaining('callback failed'));
      watcher.stop();
      resetLogger();
    });

    it('prevents concurrent flush execution and re-schedules when paths arrive mid-flush', async () => {
      let flushCount = 0;
      let resolveFlush: (() => void) | null = null;
      const watcher = new FileWatcher(walkerConfig, {
        onChanges: async () => {
          flushCount++;
          await new Promise<void>(r => { resolveFlush = r; });
        },
        debounceMs: 10,
      });
      (watcher as any).pendingPaths.add('/tmp/src/a.ts');
      const flush1 = (watcher as any).flush();
      (watcher as any).pendingPaths.add('/tmp/src/b.ts');
      const flush2 = (watcher as any).flush();
      await flush2;
      expect(flushCount).toBe(1);
      resolveFlush!();
      await flush1;
      expect((watcher as any).debounceTimer).not.toBeNull();
      watcher.stop();
    });

    it('does not re-schedule flush after stop()', async () => {
      let resolveFlush: (() => void) | null = null;
      const watcher = new FileWatcher(walkerConfig, {
        onChanges: async () => {
          await new Promise<void>(r => { resolveFlush = r; });
        },
        debounceMs: 10,
      });
      (watcher as any).pendingPaths.add('/tmp/src/a.ts');
      const flush = (watcher as any).flush();
      (watcher as any).pendingPaths.add('/tmp/src/b.ts');
      watcher.stop();
      resolveFlush!();
      await flush;
      expect((watcher as any).debounceTimer).toBeNull();
    });

    it('resets debounce timer on repeated scheduleFlush calls', () => {
      vi.useFakeTimers();
      const watcher = new FileWatcher(walkerConfig, {
        onChanges: async () => {},
        debounceMs: 100,
      });
      (watcher as any).scheduleFlush();
      expect((watcher as any).debounceTimer).not.toBeNull();
      (watcher as any).scheduleFlush();
      expect((watcher as any).debounceTimer).not.toBeNull();
      watcher.stop();
      vi.useRealTimers();
    });
  });
});
