import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IndexPipeline } from '../../src/indexer/pipeline.js';
import type { IndexStage, RunControl, StageContext } from '../../src/services/contracts.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';

function control(signal?: AbortSignal, deadlineAt?: number): RunControl {
  return {
    signal, deadlineAt,
    checkpoint() {
      if (signal?.aborted) {
        const reason = signal.reason;
        throw reason instanceof Error ? reason : new Error('Indexing cancelled');
      }
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw new Error('Indexing deadline exceeded');
    },
  };
}

function context(): StageContext {
  return {
    run: { id: 'run', mode: 'build', layer: 'baseline', branch: 'main', generation: 1 },
    scope: { files: [] },
    coverage: { sourcedFiles: new Set(), sourcedFilesKnown: false, coveredLanguages: new Set(), enrichedFiles: new Set() },
    control: control(),
    workspace: { rootDir: process.cwd(), snapshot: async () => ({
      rootDir: process.cwd(), branch: 'main', files: [], units: { units: [], fileToUnit: new Map(), unitById: new Map() },
    }), repoPath: input => input as never, compilationDatabase: async () => ({ database: null, candidates: [] }) },
    sources: { get: () => undefined },
    facts: { apply() {}, removeFile() {}, reconcileTargets: () => ({
      symbolRefsRequeued: 0, typeRefsRequeued: 0, relationshipsRequeued: 0, symbolRefsInvalidated: 0,
      typeRefsInvalidated: 0, relationshipsInvalidated: 0, importsRemapped: 0, importsInvalidated: 0,
    }) },
    provenance: { record() {}, metadata() {} },
    log: initLogger({ level: LogLevel.SILENT }),
  };
}

function mockStage(name: string, opts?: {
  executeFn?: (ctx: StageContext) => Promise<void>;
  disposeFn?: () => Promise<void>;
}): IndexStage {
  return {
    name,
    execute: opts?.executeFn ?? vi.fn(async () => {}),
    dispose: opts?.disposeFn ?? vi.fn(async () => {}),
  };
}

describe('IndexPipeline', () => {
  let ctx: StageContext;

  beforeEach(() => {
    resetLogger();
    ctx = context();
  });

  it('executes stages sequentially in order', async () => {
    const order: string[] = [];
    const stages = ['s1', 's2', 's3'].map(name => mockStage(name, {
      executeFn: async () => { order.push(name); },
    }));
    await new IndexPipeline(stages).run(ctx);
    expect(order).toEqual(['s1', 's2', 's3']);
  });

  it('runs parallel groups concurrently', async () => {
    const starts: string[] = [];
    const ends: string[] = [];
    const delayed = (name: string): IndexStage => mockStage(name, {
      executeFn: async () => {
        starts.push(name);
        await new Promise(resolve => setTimeout(resolve, 10));
        ends.push(name);
      },
    });
    await new IndexPipeline([[delayed('a'), delayed('b')]]).run(ctx);
    expect(starts).toEqual(['a', 'b']);
    expect(ends).toEqual(['a', 'b']);
  });

  it('calls dispose() on all stages even after failure', async () => {
    const disposeA = vi.fn(async () => {});
    const disposeB = vi.fn(async () => {});
    const a = mockStage('a', { executeFn: async () => { throw new Error('boom'); }, disposeFn: disposeA });
    const b = mockStage('b', { disposeFn: disposeB });
    await expect(new IndexPipeline([a, b]).run(ctx)).rejects.toThrow('boom');
    expect(disposeA).toHaveBeenCalledOnce();
    expect(disposeB).toHaveBeenCalledOnce();
  });

  it('waits for parallel peers to settle before disposing after a stage failure', async () => {
    const events: string[] = [];
    let releasePeer!: () => void;
    const blocked = new Promise<void>(resolve => { releasePeer = resolve; });
    let peerStarted!: () => void;
    const started = new Promise<void>(resolve => { peerStarted = resolve; });
    const failing = mockStage('failing', {
      executeFn: async () => { throw new Error('parallel failure'); },
      disposeFn: async () => { events.push('dispose-failing'); },
    });
    const peer = mockStage('peer', {
      executeFn: async () => {
        events.push('peer-started');
        peerStarted();
        await blocked;
        events.push('peer-settled');
      },
      disposeFn: async () => { events.push('dispose-peer'); },
    });
    const run = new IndexPipeline([[failing, peer]]).run(ctx);
    await started;
    await Promise.resolve();
    expect(events).toEqual(['peer-started']);
    releasePeer();
    await expect(run).rejects.toThrow('parallel failure');
    expect(events.indexOf('peer-settled')).toBeLessThan(events.indexOf('dispose-failing'));
    expect(events.indexOf('peer-settled')).toBeLessThan(events.indexOf('dispose-peer'));
  });

  it('handles stages without dispose()', async () => {
    const stage: IndexStage = { name: 'no-dispose', execute: vi.fn(async () => {}) };
    await new IndexPipeline([stage]).run(ctx);
    expect(stage.execute).toHaveBeenCalledOnce();
  });

  it('passes only typed context, regardless of declared parameter count', async () => {
    const execute = vi.fn(async (..._args: [StageContext, unknown?]) => {});
    const stage: IndexStage = { name: 'check-args', execute };
    ctx = { ...ctx, run: { id: 'run', mode: 'update', layer: 'overlay', branch: 'main', generation: 0 } };
    await new IndexPipeline([stage]).run(ctx);
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]).toHaveLength(1);
    expect(execute.mock.calls[0]?.[0].run.mode).toBe('update');
    expect(Object.isFrozen(execute.mock.calls[0]?.[0].control)).toBe(true);
  });

  it('stops before the next stage when the run signal is already aborted', async () => {
    const executeFn = vi.fn(async () => {});
    const disposeFn = vi.fn(async () => {});
    const controller = new AbortController();
    controller.abort(new Error('cancelled by test'));
    ctx = { ...ctx, control: control(controller.signal) };
    const pipeline = new IndexPipeline([mockStage('cancelled', { executeFn, disposeFn })]);
    await expect(pipeline.run(ctx)).rejects.toThrow('cancelled by test');
    expect(executeFn).not.toHaveBeenCalled();
    expect(disposeFn).toHaveBeenCalledOnce();
  });

  it('enforces an absolute pipeline deadline without timing-sensitive waits', async () => {
    const executeFn = vi.fn(async () => {});
    ctx = { ...ctx, control: control(undefined, Date.now() - 1) };
    await expect(new IndexPipeline([mockStage('expired', { executeFn })]).run(ctx)).rejects.toThrow('deadline exceeded');
    expect(executeFn).not.toHaveBeenCalled();
  });

  it('returns flat stage names, including an empty pipeline', () => {
    const a = mockStage('alpha');
    const b = mockStage('beta');
    const c = mockStage('gamma');
    expect(new IndexPipeline([a, [b, c]]).stageNames).toEqual(['alpha', 'beta', 'gamma']);
    expect(new IndexPipeline([]).stageNames).toEqual([]);
  });

  it('reports disposal failures without masking execution failures', async () => {
    const cleanup = new Error('dispose failed');
    const stage = mockStage('bad-dispose', { disposeFn: async () => { throw cleanup; } });
    const pipeline = new IndexPipeline([stage]);
    await expect(pipeline.run(ctx)).rejects.toMatchObject({ message: 'Pipeline cleanup failed', errors: [cleanup] });
    expect(pipeline.cleanupErrors).toEqual([{ stage: 'bad-dispose', error: cleanup }]);
    const primary = new Error('execution failed');
    const failed = new IndexPipeline([mockStage('both', {
      executeFn: async () => { throw primary; }, disposeFn: async () => { throw cleanup; },
    })]);
    await expect(failed.run(ctx)).rejects.toMatchObject({ message: primary.message, cause: primary, errors: [primary, cleanup] });
  });
});
