import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LiveRefresher, type LiveRefresherOptions, type ChangeSource } from '../../src/discovery/live-refresher.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';
import { effectiveScipSettings } from '../helpers/effective-settings.js';
import type { IndexPublication, IndexService } from '../../src/services/contracts.js';
import { resolveIndexExecutionPolicy } from '../../src/execution-policy.js';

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
    ...(overrides?.createIndexService ? {} : { indexService: overrides?.indexService ?? makeIndexService() }),
    ...overrides,
  };
}

const baseline: IndexPublication = {
  kind: 'baseline', runId: 'run', branch: 'main', generation: 1, status: 'succeeded', fallbackDegraded: false,
};

function makeIndexService(overrides?: Partial<IndexService>): IndexService {
  return {
    resolveConfiguration: vi.fn().mockResolvedValue({
      lsp: null, scip: null, scipScope: null, units: null,
      execution: resolveIndexExecutionPolicy(), validation: null,
    }),
    build: vi.fn().mockResolvedValue(baseline),
    update: vi.fn().mockResolvedValue({ ...baseline, kind: 'overlay', generation: 0 }),
    rebuild: vi.fn().mockResolvedValue(baseline),
    refresh: vi.fn().mockResolvedValue({ changedPaths: [], publication: null }),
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

  it('requires an explicit index service or factory', () => {
    expect(() => new LiveRefresher({
      mode: 'watch',
      createSource: () => ({ start: vi.fn(), stop: vi.fn() }),
    })).toThrow('LiveRefresher requires an index service or factory');
  });

  it('rejects preconstructed change sources without an event hook', () => {
    const source: ChangeSource = { start: vi.fn(), stop: vi.fn() };
    expect(() => new LiveRefresher(makeOptions({ changeSource: source })))
      .toThrow('must provide subscribe() or an onChanges property');
  });

  it('runs overlay update and schedules deferred SCIP baseline rebuild after quiet period', async () => {
    const onUpdate = vi.fn().mockResolvedValue({ ...baseline, kind: 'overlay', generation: 0 });
    const onBaselineRebuild = vi.fn().mockResolvedValue(baseline);
    const refresher = new LiveRefresher(makeOptions({
      indexService: makeIndexService({ update: onUpdate, rebuild: onBaselineRebuild }),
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
    const onUpdate = vi.fn().mockResolvedValue({ ...baseline, kind: 'overlay', generation: 0 });
    const onBaselineRebuild = vi.fn().mockResolvedValue(baseline);
    const refresher = new LiveRefresher(makeOptions({
      indexService: makeIndexService({ update: onUpdate, rebuild: onBaselineRebuild }),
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
    const onBaselineRebuild = vi.fn().mockResolvedValue(baseline);
    const disabled = new LiveRefresher(makeOptions({
      scip: effectiveScipSettings({ enabled: false }),
      indexService: makeIndexService({ rebuild: onBaselineRebuild }),
      scipQuietPeriodMs: 100,
    }));
    await disabled.handleChanges(['/tmp/test/a.ts']);
    await vi.advanceTimersByTimeAsync(200);
    expect(onBaselineRebuild).not.toHaveBeenCalled();
    disabled.stop();

    const zeroQuiet = new LiveRefresher(makeOptions({
      scip: effectiveScipSettings(),
      indexService: makeIndexService({ rebuild: onBaselineRebuild }),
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
      .mockResolvedValueOnce({ ...baseline, kind: 'overlay', generation: 0 });
    const onBaselineRebuild = vi.fn().mockResolvedValue(baseline);
    const refresher = new LiveRefresher(makeOptions({
      indexService: makeIndexService({ update: onUpdate, rebuild: onBaselineRebuild }),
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
    const onUpdate = vi.fn().mockResolvedValue({ ...baseline, kind: 'overlay', generation: 0 });
    const onBaselineRebuild = vi.fn()
      .mockRejectedValueOnce(new Error('transient scip failure'))
      .mockResolvedValueOnce(baseline);
    const refresher = new LiveRefresher(makeOptions({
      indexService: makeIndexService({ update: onUpdate, rebuild: onBaselineRebuild }),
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
    const onUpdate = vi.fn(() => new Promise<IndexPublication>((_resolve, reject) => {
      rejectUpdate = reject;
    }));
    const refresher = new LiveRefresher(makeOptions({
      indexService: makeIndexService({ update: onUpdate }),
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
    const onUpdate = vi.fn(async (paths: readonly string[]) => {
      batches.push([...paths]);
      if (batches.length === 1) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
      return { ...baseline, kind: 'overlay', generation: 0 } as const;
    });
    const refresher = new LiveRefresher(makeOptions({
      indexService: makeIndexService({ update: onUpdate }),
      scip: null,
    }));

    const first = refresher.handleChanges(['/tmp/test/first.ts']);
    const second = refresher.handleChanges(['/tmp/test/second.ts']);
    releaseFirst!();
    await Promise.all([first, second]);

    expect(batches).toEqual([['/tmp/test/first.ts'], ['/tmp/test/second.ts']]);
    refresher.stop();
  });

  it('uses one injected index service for retries and deferred SCIP rebuilds', async () => {
    const update = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue({ ...baseline, kind: 'overlay', generation: 0 });
    const rebuild = vi.fn()
      .mockRejectedValueOnce(new Error('rebuild failed'))
      .mockResolvedValue(baseline);
    const indexService = makeIndexService({ update, rebuild });
    const refresher = new LiveRefresher(makeOptions({
      indexService,
      retryDelayMs: 50,
      scipQuietPeriodMs: 100,
    }));

    await refresher.handleChanges(['/repo/a.ts']);
    await vi.advanceTimersByTimeAsync(60);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenNthCalledWith(2, ['/repo/a.ts']);
    expect(rebuild).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(120);
    expect(rebuild).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(120);
    expect(rebuild).toHaveBeenCalledTimes(2);
    expect(indexService.build).not.toHaveBeenCalled();
    refresher.stop();
  });

  it('creates an injected service once for concurrent events', async () => {
    const indexService = makeIndexService();
    let release: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    const createIndexService = vi.fn(async () => {
      await ready;
      return indexService;
    });
    const refresher = new LiveRefresher(makeOptions({
      createIndexService,
      scip: null,
    }));

    const first = refresher.handleChanges(['/repo/a.ts']);
    const second = refresher.handleChanges(['/repo/b.ts']);
    release!();
    await Promise.all([first, second]);

    expect(createIndexService).toHaveBeenCalledOnce();
    expect(indexService.update).toHaveBeenCalledTimes(2);
    expect(indexService.update).toHaveBeenNthCalledWith(1, ['/repo/a.ts']);
    expect(indexService.update).toHaveBeenNthCalledWith(2, ['/repo/b.ts']);
    refresher.stop();
  });

  it('reuses one injected service for all overlays and baseline rebuilds', async () => {
    const indexService = makeIndexService();
    const refresher = new LiveRefresher(makeOptions({ scipQuietPeriodMs: 100, indexService }));

    await refresher.handleChanges(['/repo/a.ts']);
    await refresher.handleChanges(['/repo/b.ts']);
    await vi.advanceTimersByTimeAsync(120);
    await refresher.handleChanges(['/repo/c.ts']);
    await vi.advanceTimersByTimeAsync(120);

    expect(indexService.update).toHaveBeenCalledTimes(3);
    expect(indexService.rebuild).toHaveBeenCalledTimes(2);
    refresher.stop();
  });
});
