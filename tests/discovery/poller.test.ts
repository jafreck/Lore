import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FilePoller, diffMtimeSnapshot, type MtimeEntry } from '../../src/discovery/poller.js';
import type { WalkerConfig } from '../../src/discovery/walker.js';
import { openDb } from '../../src/db/schema.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';

vi.mock('../../src/discovery/walker.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/discovery/walker.js')>();
  return {
    ...mod,
    walkFiles: vi.fn().mockResolvedValue([]),
  };
});

const walkerConfig: WalkerConfig = { rootDir: '/tmp/test-poller-root' };

describe('FilePoller', () => {
  beforeEach(() => {
    resetLogger();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetLogger();
  });

  describe('start/stop lifecycle', () => {
    it('respects enabled=false', () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(global, 'setInterval');
      const poller = new FilePoller(walkerConfig, { enabled: false });
      poller.start();
      expect(setIntervalSpy).not.toHaveBeenCalled();
      poller.stop();
      vi.useRealTimers();
    });

    it('start creates an interval timer once and stop clears it', () => {
      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(global, 'setInterval');
      const clearIntervalSpy = vi.spyOn(global, 'clearInterval');

      const poller = new FilePoller(walkerConfig, { intervalMs: 1000 });
      poller.start();
      poller.start();
      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1000);

      poller.stop();
      poller.stop();
      expect(clearIntervalSpy).toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('stop is safe when not started', () => {
      const poller = new FilePoller(walkerConfig);
      expect(() => poller.stop()).not.toThrow();
    });
  });

  describe('initial DB reconciliation', () => {
    it('does not emit unchanged files on first poll when persisted hashes match', async () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lore-poller-hash-')));
      try {
        const filePath = path.join(root, 'a.ts');
        const source = 'export const value = 1;\n';
        fs.writeFileSync(filePath, source);
        const dbPath = path.join(root, 'lore.db');
        const db = openDb(dbPath);
        try {
          db.prepare(
            `INSERT INTO files
               (path, branch, language, source, last_hash, layer, generation)
             VALUES (?, 'HEAD', 'typescript', ?, ?, 'baseline', 1)`,
          ).run(filePath, source, createHash('sha256').update(source).digest('hex'));
          db.prepare(
            "INSERT INTO baseline_generations (branch, generation) VALUES ('HEAD', 1)",
          ).run();
        } finally {
          db.close();
        }

        const { walkFiles } = await import('../../src/discovery/walker.js');
        vi.mocked(walkFiles).mockResolvedValue([{ path: filePath, language: 'typescript' }]);
        const onChanges = vi.fn().mockResolvedValue(undefined);
        const poller = new FilePoller({ rootDir: root }, { dbPath, onChanges });
        await (poller as any).poll();
        expect(onChanges).not.toHaveBeenCalled();
        poller.stop();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe('diffMtimeSnapshot', () => {
  it('detects new, modified, and deleted files while skipping null mtime', () => {
    const prev = new Map([
      ['/existing.ts', 1000],
      ['/toDelete.ts', 2000],
      ['/unchanged.ts', 500],
    ]);
    const entries: MtimeEntry[] = [
      { path: '/existing.ts', mtime: 3000 },
      { path: '/unchanged.ts', mtime: 500 },
      { path: '/new.ts', mtime: 4000 },
      { path: '/unreadable.ts', mtime: null },
    ];
    const { changed, newSnapshot } = diffMtimeSnapshot(prev, entries);
    expect(changed.sort()).toEqual(['/existing.ts', '/new.ts', '/toDelete.ts']);
    expect(newSnapshot.has('/toDelete.ts')).toBe(false);
    expect(newSnapshot.has('/unreadable.ts')).toBe(false);
    expect(newSnapshot.get('/existing.ts')).toBe(3000);
  });
});

describe('FilePoller poll() coverage', () => {
  beforeEach(() => {
    resetLogger();
    vi.useFakeTimers();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetLogger();
  });

  it('calls onChanges when files change and logs via LoreLogger', async () => {
    const { walkFiles } = await import('../../src/discovery/walker.js');
    vi.mocked(walkFiles).mockResolvedValue([{ path: '/tmp/test/a.ts', language: 'typescript' }]);
    vi.spyOn(fs.promises, 'stat').mockResolvedValue({ mtimeMs: 1000 } as any);

    const logger = initLogger({ level: LogLevel.SILENT });
    const indexingSpy = vi.spyOn(logger, 'indexing');
    const onChanges = vi.fn().mockResolvedValue(undefined);

    const poller = new FilePoller(walkerConfig, {
      intervalMs: 100,
      onChanges,
      logger,
    });
    poller.start();

    await vi.advanceTimersByTimeAsync(150);
    expect(onChanges).toHaveBeenCalledWith(['/tmp/test/a.ts']);
    expect(indexingSpy).toHaveBeenCalledWith('FilePoller: poll cycle complete', { changed: 1 });

    poller.stop();
  });

  it('logs walkFiles and onChanges errors gracefully via LoreLogger', async () => {
    const { walkFiles } = await import('../../src/discovery/walker.js');
    const logger = initLogger({ level: LogLevel.SILENT });
    const errorSpy = vi.spyOn(logger, 'error');

    vi.mocked(walkFiles).mockRejectedValueOnce(new Error('walk failed'));
    const poller = new FilePoller(walkerConfig, { intervalMs: 100, logger });
    poller.start();
    await vi.advanceTimersByTimeAsync(150);
    expect(errorSpy).toHaveBeenCalledWith('FilePoller', expect.stringContaining('walk failed'));
    poller.stop();

    vi.mocked(walkFiles).mockResolvedValue([{ path: '/tmp/test/a.ts', language: 'typescript' }]);
    vi.spyOn(fs.promises, 'stat').mockResolvedValue({ mtimeMs: 2000 } as any);
    const failing = new FilePoller(walkerConfig, {
      intervalMs: 100,
      onChanges: async () => { throw new Error('callback failed'); },
      logger,
    });
    failing.start();
    await vi.advanceTimersByTimeAsync(150);
    expect(errorSpy).toHaveBeenCalledWith('FilePoller', expect.stringContaining('callback failed'));
    failing.stop();
  });

  it('prevents overlapping poll runs (re-entrancy guard)', async () => {
    const { walkFiles } = await import('../../src/discovery/walker.js');
    let resolveWalk: () => void;
    vi.mocked(walkFiles).mockImplementation(
      () => new Promise<any[]>((resolve) => { resolveWalk = () => resolve([]); }),
    );
    const callCountBefore = vi.mocked(walkFiles).mock.calls.length;
    const poller = new FilePoller(walkerConfig, { intervalMs: 50 });
    poller.start();

    await vi.advanceTimersByTimeAsync(60);
    expect(vi.mocked(walkFiles).mock.calls.length - callCountBefore).toBe(1);
    await vi.advanceTimersByTimeAsync(60);
    expect(vi.mocked(walkFiles).mock.calls.length - callCountBefore).toBe(1);

    resolveWalk!();
    await vi.advanceTimersByTimeAsync(1);
    poller.stop();
  });

  it('handles stat failure gracefully', async () => {
    const { walkFiles } = await import('../../src/discovery/walker.js');
    vi.mocked(walkFiles).mockResolvedValue([{ path: '/tmp/test/fail.ts', language: 'typescript' }]);
    vi.spyOn(fs.promises, 'stat').mockRejectedValue(new Error('ENOENT'));
    const onChanges = vi.fn();

    const poller = new FilePoller(walkerConfig, { intervalMs: 100, onChanges });
    poller.start();
    await vi.advanceTimersByTimeAsync(150);
    expect(onChanges).not.toHaveBeenCalled();
    poller.stop();
  });
});
