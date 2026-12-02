import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LiveRefresher, type LiveRefresherOptions, type ChangeSource } from '../../src/discovery/live-refresher.js';
import { IndexBuilder } from '../../src/indexer/index.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';
import { effectiveScipSettings } from '../helpers/effective-settings.js';

function makeOptions(overrides?: Partial<LiveRefresherOptions>): LiveRefresherOptions {
  return {
    mode: 'watch',
    dbPath: ':memory:',
    walkerConfig: { rootDir: '/tmp/test-live-refresher' },
    scip: effectiveScipSettings(),
    scipQuietPeriodMs: 500,
    retryDelayMs: 200,
    logger: initLogger({ level: LogLevel.SILENT }),
    createSource: () => ({ start: vi.fn(), stop: vi.fn() }),
    ...overrides,
  };
}

describe('LiveRefresher', () => {
  beforeEach(() => {
    resetLogger();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    resetLogger();
  });

  it('delegates start/stop to its change source', () => {
    const source: ChangeSource = { start: vi.fn(), stop: vi.fn() };
    const refresher = new LiveRefresher(makeOptions({ createSource: () => source }));
    refresher.start();
    expect(source.start).toHaveBeenCalledOnce();
    refresher.stop();
    expect(source.stop).toHaveBeenCalledOnce();
  });

  it('runs overlay update and schedules deferred SCIP baseline rebuild after quiet period', async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const onBaselineRebuild = vi.fn().mockResolvedValue(undefined);
    const refresher = new LiveRefresher(makeOptions({
      onUpdate,
      onBaselineRebuild,
      scipQuietPeriodMs: 200,
    }));

    await refresher.handleChanges(['/tmp/test/a.ts']);
    expect(onUpdate).toHaveBeenCalledWith(['/tmp/test/a.ts']);

    await vi.advanceTimersByTimeAsync(100);
    expect(onBaselineRebuild).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(150);
    expect(onBaselineRebuild).toHaveBeenCalledOnce();
    refresher.stop();
  });

  it('resets the SCIP quiet timer when new changes arrive before it expires', async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const onBaselineRebuild = vi.fn().mockResolvedValue(undefined);
    const refresher = new LiveRefresher(makeOptions({
      onUpdate,
      onBaselineRebuild,
      scipQuietPeriodMs: 200,
    }));

    await refresher.handleChanges(['/tmp/test/a.ts']);
    await vi.advanceTimersByTimeAsync(150);
    await refresher.handleChanges(['/tmp/test/b.ts']);
    await vi.advanceTimersByTimeAsync(150);
    expect(onBaselineRebuild).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    expect(onBaselineRebuild).toHaveBeenCalledOnce();
    refresher.stop();
  });

  it('does not schedule SCIP rebuilds when SCIP is disabled or scipQuietPeriodMs is 0', async () => {
    const onBaselineRebuild = vi.fn().mockResolvedValue(undefined);
    const disabled = new LiveRefresher(makeOptions({
      scip: effectiveScipSettings({ enabled: false }),
      onUpdate: vi.fn().mockResolvedValue(undefined),
      onBaselineRebuild,
      scipQuietPeriodMs: 100,
    }));
    await disabled.handleChanges(['/tmp/test/a.ts']);
    await vi.advanceTimersByTimeAsync(200);
    expect(onBaselineRebuild).not.toHaveBeenCalled();
    disabled.stop();

    const zeroQuiet = new LiveRefresher(makeOptions({
      scip: effectiveScipSettings(),
      onUpdate: vi.fn().mockResolvedValue(undefined),
      onBaselineRebuild,
      scipQuietPeriodMs: 0,
    }));
    await zeroQuiet.handleChanges(['/tmp/test/a.ts']);
    await vi.advanceTimersByTimeAsync(200);
    expect(onBaselineRebuild).not.toHaveBeenCalled();
    zeroQuiet.stop();
  });

  it('retries failed overlay updates automatically without another filesystem event', async () => {
    const onUpdate = vi.fn()
      .mockRejectedValueOnce(new Error('transient overlay error'))
      .mockResolvedValueOnce(undefined);
    const onBaselineRebuild = vi.fn().mockResolvedValue(undefined);
    const refresher = new LiveRefresher(makeOptions({
      onUpdate,
      onBaselineRebuild,
      retryDelayMs: 100,
      scipQuietPeriodMs: 300,
    }));

    await refresher.handleChanges(['/tmp/test/retry.ts']);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onBaselineRebuild).not.toHaveBeenCalled();

    // Retry fires after retryDelayMs and succeeds
    await vi.advanceTimersByTimeAsync(120);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(onUpdate).toHaveBeenNthCalledWith(2, ['/tmp/test/retry.ts']);

    // Once overlay succeeds, SCIP quiet period schedules rebuild
    await vi.advanceTimersByTimeAsync(350);
    expect(onBaselineRebuild).toHaveBeenCalledOnce();
    refresher.stop();
  });

  it('schedules a retry when a deferred SCIP baseline rebuild fails', async () => {
    const onUpdate = vi.fn().mockResolvedValue(undefined);
    const onBaselineRebuild = vi.fn()
      .mockRejectedValueOnce(new Error('transient scip failure'))
      .mockResolvedValueOnce(undefined);
    const refresher = new LiveRefresher(makeOptions({
      onUpdate,
      onBaselineRebuild,
      scipQuietPeriodMs: 100,
    }));

    await refresher.handleChanges(['/tmp/test/fail.ts']);
    await vi.advanceTimersByTimeAsync(120);
    expect(onBaselineRebuild).toHaveBeenCalledTimes(1);

    // Failed SCIP rebuild must schedule another attempt instead of sitting idle
    await vi.advanceTimersByTimeAsync(120);
    expect(onBaselineRebuild).toHaveBeenCalledTimes(2);

    // After success, no further retries run
    await vi.advanceTimersByTimeAsync(300);
    expect(onBaselineRebuild).toHaveBeenCalledTimes(2);
    refresher.stop();
  });

  it('does not schedule retries when an in-flight overlay or SCIP failure settles after stop()', async () => {
    let rejectUpdate: ((reason?: unknown) => void) | undefined;
    const onUpdate = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectUpdate = reject;
    }));
    const refresher = new LiveRefresher(makeOptions({
      onUpdate,
      retryDelayMs: 50,
    }));

    const pending = refresher.handleChanges(['/tmp/test/stopped.ts']);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    refresher.stop();
    rejectUpdate!(new Error('failed after stop'));
    await pending;

    await vi.advanceTimersByTimeAsync(200);
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it('processes changes arriving mid-flush in a subsequent batch', async () => {
    const batches: string[][] = [];
    let releaseFirst: (() => void) | undefined;
    const onUpdate = vi.fn(async (paths: string[]) => {
      batches.push([...paths]);
      if (batches.length === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
    });
    const refresher = new LiveRefresher(makeOptions({
      onUpdate,
      scip: null,
    }));

    const first = refresher.handleChanges(['/tmp/test/first.ts']);
    const second = refresher.handleChanges(['/tmp/test/second.ts']);
    releaseFirst!();
    await Promise.all([first, second]);

    expect(batches).toEqual([['/tmp/test/first.ts'], ['/tmp/test/second.ts']]);
    refresher.stop();
  });

  it('forwards responseFileLimits and embeddings=false to IndexBuilder on overlay and baseline rebuild', async () => {
    const seenOptions: Array<Record<string, unknown>> = [];
    vi.spyOn(IndexBuilder.prototype, 'update').mockImplementation(async function (this: IndexBuilder) {
      seenOptions.push({ kind: 'update', ...(this as any).options });
    });
    vi.spyOn(IndexBuilder.prototype, 'baselineRebuild').mockImplementation(async function (this: IndexBuilder) {
      seenOptions.push({ kind: 'rebuild', ...(this as any).options });
    });

    const responseFileLimits = { maxBytesPerFile: 4096 };
    const refresher = new LiveRefresher(makeOptions({
      embeddings: false,
      responseFileLimits,
      scipQuietPeriodMs: 100,
    }));

    await refresher.handleChanges(['/tmp/test/file.ts']);
    await vi.advanceTimersByTimeAsync(150);

    expect(seenOptions).toHaveLength(2);
    expect(seenOptions[0]).toMatchObject({ kind: 'update', embeddings: false, responseFileLimits });
    expect(seenOptions[1]).toMatchObject({ kind: 'rebuild', embeddings: false, responseFileLimits });
    refresher.stop();
  });

  it('passes lsp: false to SCIP baseline rebuild IndexBuilder when lsp is explicitly null', async () => {
    const seenOptions: Array<Record<string, unknown>> = [];
    vi.spyOn(IndexBuilder.prototype, 'update').mockImplementation(async function (this: IndexBuilder) {
      seenOptions.push({ kind: 'update', ...(this as any).options });
    });
    vi.spyOn(IndexBuilder.prototype, 'baselineRebuild').mockImplementation(async function (this: IndexBuilder) {
      seenOptions.push({ kind: 'rebuild', ...(this as any).options });
    });

    const refresher = new LiveRefresher(makeOptions({
      lsp: null,
      scipQuietPeriodMs: 100,
    }));

    await refresher.handleChanges(['/tmp/test/no-lsp.ts']);
    await vi.advanceTimersByTimeAsync(150);

    expect(seenOptions).toHaveLength(2);
    expect(seenOptions[0]).toMatchObject({ kind: 'update', lsp: false });
    expect(seenOptions[1]).toMatchObject({ kind: 'rebuild', lsp: false });
    refresher.stop();
  });
});
