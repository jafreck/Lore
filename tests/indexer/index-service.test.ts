import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { openDb } from '../../src/db/schema.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import { IndexBuilder } from '../../src/indexer/index.js';
import { IndexPipeline } from '../../src/indexer/pipeline.js';
import { createIndexService } from '../../src/indexer/service.js';
import type { IndexService } from '../../src/services/contracts.js';
import { IndexValidationError } from '../../src/validation/index-health.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';

let fixture: string;
let rootDir: string;
let dbPath: string;

beforeEach(() => {
  resetLogger();
  initLogger({ level: LogLevel.SILENT });
  fixture = fs.mkdtempSync(path.join(process.cwd(), 'tests', '.index-service-'));
  rootDir = path.join(fixture, 'workspace');
  fs.mkdirSync(rootDir);
  dbPath = path.join(fixture, 'index.db');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(fixture, { recursive: true, force: true });
});

function write(relativePath: string, source: string): string {
  const absolute = path.join(rootDir, relativePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, source);
  return fs.realpathSync(absolute);
}

function service(options: Parameters<typeof createIndexService>[3] = {}) {
  return createIndexService(dbPath, { rootDir, branch: 'main' }, undefined, {
    lsp: false, scip: false, validation: false, ...options,
  });
}

function runCount(): number {
  const db = openDb(dbPath);
  try {
    return (db.prepare('SELECT COUNT(*) AS count FROM index_runs').get() as { count: number }).count;
  } finally {
    db.close();
  }
}

describe('IndexService', () => {
  it('lazily caches configuration without opening a database and retries failed resolution', async () => {
    fs.writeFileSync(path.join(rootDir, '.lore.config'), '{invalid');
    const index = service();
    expect(fs.existsSync(dbPath)).toBe(false);
    await expect(index.resolveConfiguration()).rejects.toThrow('Invalid .lore.config');
    expect(fs.existsSync(dbPath)).toBe(false);

    fs.writeFileSync(path.join(rootDir, '.lore.config'), JSON.stringify({
      lsp: { enabled: true, timeoutMs: 1234 },
    }));
    const first = await index.resolveConfiguration();
    fs.writeFileSync(path.join(rootDir, '.lore.config'), '{invalid again');
    expect(await index.resolveConfiguration()).toBe(first);
    expect(fs.existsSync(dbPath)).toBe(false);
    await expect(service().resolveConfiguration()).rejects.toThrow('Invalid .lore.config');
  });

  it('publishes baseline and overlay runs and returns null for an unchanged refresh', async () => {
    const file = write('src/main.ts', 'export const value = 1;\n');
    const index: IndexService = service();
    const initial = await index.refresh();
    expect(initial.changedPaths).toEqual([file]);
    expect(initial.publication).toMatchObject({
      kind: 'baseline', branch: 'main', generation: 1,
      status: 'degraded', fallbackDegraded: true,
    });
    expect(initial.publication?.runId).toEqual(expect.any(String));
    expect(initial.publication).not.toHaveProperty('validation');
    expect(runCount()).toBe(1);

    await expect(index.refresh()).resolves.toEqual({ changedPaths: [], publication: null });
    expect(runCount()).toBe(1);

    fs.writeFileSync(file, 'export const value = 2;\n');
    const updated = await index.refresh();
    expect(updated.changedPaths).toEqual([file]);
    expect(updated.publication).toMatchObject({
      kind: 'overlay', branch: 'main', generation: 0,
      status: 'degraded', fallbackDegraded: true,
    });
    expect(updated.publication?.runId).not.toBe(initial.publication?.runId);
    expect(runCount()).toBe(2);

    const rebuilt = await index.rebuild();
    expect(rebuilt).toMatchObject({ kind: 'baseline', branch: 'main', generation: 2 });
    expect(rebuilt.runId).not.toBe(updated.publication?.runId);
    expect(runCount()).toBe(3);
    await expect(index.refresh()).resolves.toEqual({ changedPaths: [], publication: null });
    expect(runCount()).toBe(3);
  });

  it('reports exact run IDs through the internal hook and resets them for no-op refreshes', async () => {
    const index = service();
    expect(index.lastRunId).toBeNull();
    const firstStarted = vi.fn();
    const first = await index.build({ onRunStarted: firstStarted });
    expect(firstStarted).toHaveBeenCalledExactlyOnceWith(first.runId);
    expect(index.lastRunId).toBe(first.runId);

    const noOpStarted = vi.fn();
    await expect(index.refresh({ onRunStarted: noOpStarted })).resolves.toEqual({
      changedPaths: [], publication: null,
    });
    expect(noOpStarted).not.toHaveBeenCalled();
    expect(index.lastRunId).toBeNull();

    const secondStarted = vi.fn();
    const thirdStarted = vi.fn();
    const [second, third] = await Promise.all([
      index.build({ onRunStarted: secondStarted }),
      index.rebuild({ onRunStarted: thirdStarted }),
    ]);
    expect(secondStarted).toHaveBeenCalledExactlyOnceWith(second.runId);
    expect(thirdStarted).toHaveBeenCalledExactlyOnceWith(third.runId);
    expect(second.runId).not.toBe(third.runId);
    expect(index.lastRunId).toBe(third.runId);

    const legacy = new IndexBuilder(dbPath, { rootDir, branch: 'main' }, undefined, {
      lsp: false, scip: false, validation: false,
    });
    const legacyStarted = vi.fn();
    await legacy.build({ onRunStarted: legacyStarted });
    expect(legacyStarted).toHaveBeenCalledExactlyOnceWith(legacy.lastRunId);
  });

  it('accepts repo-relative and absolute updates and rejects lexical and symlink escapes', async () => {
    const file = write('src/main.ts', 'export const value = 1;\n');
    const index = service();
    await index.build();
    fs.writeFileSync(file, 'export const value = 2;\n');
    expect(await index.update(['src/main.ts'])).toMatchObject({ kind: 'overlay', generation: 0 });
    fs.writeFileSync(file, 'export const value = 3;\n');
    expect(await index.update([file])).toMatchObject({ kind: 'overlay', generation: 0 });

    const outside = path.join(fixture, 'outside.ts');
    fs.writeFileSync(outside, 'export const outside = true;\n');
    fs.symlinkSync(outside, path.join(rootDir, 'escape.ts'));
    await expect(index.update(['../outside.ts'])).rejects.toThrow(/escapes repository root/u);
    expect(index.lastRunId).toBeNull();
    await expect(index.update([outside])).rejects.toThrow(/escapes repository root/u);
    await expect(index.update(['escape.ts'])).rejects.toThrow(/symlink escapes repository root/u);
    await expect(index.update(['.'])).rejects.toThrow(/identify files/u);
  });

  it('snapshots queued update inputs and preserves legacy embedding resolver overrides', async () => {
    const main = write('src/main.ts', 'export const main = 1;\n');
    const other = write('src/other.ts', 'export const other = 1;\n');
    const index = service();
    await index.build();
    fs.writeFileSync(main, 'export const main = 2;\n');
    fs.writeFileSync(other, 'export const other = 2;\n');
    const paths = ['src/main.ts'];
    const updating = index.update(paths);
    paths[0] = 'src/other.ts';
    await updating;
    const db = openDb(dbPath);
    try {
      expect(db.prepare('SELECT path FROM dirty_files').all()).toEqual([{ path: main }]);
    } finally { db.close(); }

    let calls = 0;
    class CustomBuilder extends IndexBuilder {
      protected override resolveRunEmbedder(_db: Database.Database): { provider: EmbeddingProvider | null; owned: boolean } {
        calls++;
        return { provider: null, owned: false };
      }
    }
    const builder = new CustomBuilder(dbPath, { rootDir, branch: 'main' }, undefined, {
      lsp: false, scip: false, validation: false,
    });
    await builder.build();
    expect(calls).toBe(1);
  });

  it('includes successful validation and retains failed validation for compatibility', async () => {
    const index = service({ validation: {} });
    const baseline = await index.build();
    expect(baseline.validation?.ok).toBe(true);
    expect(index.lastValidationReport).toBe(baseline.validation);
    const count = runCount();
    await expect(index.refresh()).resolves.toEqual({ changedPaths: [], publication: null });
    expect(index.lastValidationReport).toBe(baseline.validation);
    expect(runCount()).toBe(count);

    write('src/main.ts', 'export const value = 1;\n');
    const strict = service({ validation: 'strict' });
    await expect(strict.rebuild()).rejects.toBeInstanceOf(IndexValidationError);
    expect(strict.lastValidationReport?.ok).toBe(false);

    const legacy = new IndexBuilder(dbPath, { rootDir, branch: 'main' }, undefined, {
      lsp: false, scip: false, validation: 'strict',
    });
    await expect(legacy.baselineRebuild()).rejects.toBeInstanceOf(IndexValidationError);
    expect(legacy.lastValidationReport?.ok).toBe(false);
  });

  it('publishes a baseline even if superseded-row cleanup fails', async () => {
    write('src/main.ts', 'export const value = 1;\n');
    const index = service();
    await index.build();
    const db = openDb(dbPath);
    try {
      db.exec(`
        CREATE TRIGGER fail_superseded_cleanup BEFORE DELETE ON files
        WHEN OLD.layer = 'baseline' AND OLD.generation = 1
        BEGIN SELECT RAISE(ABORT, 'simulated cleanup failure'); END;
      `);
    } finally {
      db.close();
    }

    const publication = await index.rebuild();
    expect(publication).toMatchObject({ kind: 'baseline', generation: 2 });
    const inspected = openDb(dbPath);
    try {
      expect(inspected.prepare(
        "SELECT generation FROM baseline_generations WHERE branch = 'main'",
      ).get()).toEqual({ generation: 2 });
      expect(inspected.prepare(
        "SELECT COUNT(*) AS count FROM files WHERE branch = 'main' AND generation = 1",
      ).get()).toEqual({ count: 1 });
    } finally {
      inspected.close();
    }
  });

  it('holds the overlay writer transaction and rolls back failed changes', async () => {
    const file = write('src/main.ts', 'export const value = 1;\n');
    const index = service();
    await index.build();
    fs.writeFileSync(file, 'export const value = 2;\n');

    const originalRun = IndexPipeline.prototype.run;
    let staged!: () => void;
    let release!: () => void;
    const stagedPromise = new Promise<void>((resolve) => { staged = resolve; });
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(IndexPipeline.prototype, 'run').mockImplementationOnce(async function (this: IndexPipeline, context, mode) {
      await originalRun.call(this, context, mode);
      staged();
      await releasePromise;
      throw new Error('simulated overlay failure');
    });

    const updating = index.update([file]);
    await stagedPromise;
    const observer = new Database(dbPath);
    try {
      observer.pragma('busy_timeout = 100');
      expect(observer.prepare(
        'SELECT source, layer FROM effective_files WHERE path = ?',
      ).get(file)).toEqual({ source: 'export const value = 1;\n', layer: 'baseline' });
      expect(() => observer.prepare(
        "INSERT OR REPLACE INTO lore_meta (key, value) VALUES ('overlay_probe', 'blocked')",
      ).run()).toThrow(/locked|busy/u);
    } finally {
      observer.close();
      release();
    }

    await expect(updating).rejects.toThrow('simulated overlay failure');
    const inspected = openDb(dbPath);
    try {
      expect(inspected.prepare(
        'SELECT source, layer FROM effective_files WHERE path = ?',
      ).get(file)).toEqual({ source: 'export const value = 1;\n', layer: 'baseline' });
      expect(inspected.prepare('SELECT COUNT(*) AS count FROM dirty_files').get()).toEqual({ count: 0 });
      expect(inspected.prepare(
        'SELECT status FROM index_runs ORDER BY rowid DESC LIMIT 1',
      ).get()).toEqual({ status: 'failed' });
    } finally {
      inspected.close();
    }
  });

  it('borrows injected embedding providers and preserves legacy return shapes', async () => {
    let disposed = 0;
    const embedder: EmbeddingProvider = {
      modelName: 'borrowed-test-model',
      dims: 4,
      async init() {},
      async dispose() { disposed++; },
      async embed(texts) { return texts.map(() => [0.1, 0.2, 0.3, 0.4]); },
    };
    const index = createIndexService(dbPath, { rootDir, branch: 'main' }, embedder, {
      lsp: false, scip: false, validation: false,
    });
    await index.build();
    expect(disposed).toBe(0);

    const legacy = new IndexBuilder(dbPath, { rootDir, branch: 'main' }, undefined, {
      lsp: false, scip: false, validation: false, embeddings: false,
    });
    await expect(legacy.build()).resolves.toBeUndefined();
    await expect(legacy.update([])).resolves.toBeUndefined();
    await expect(legacy.baselineRebuild()).resolves.toBeUndefined();
    await expect(legacy.refresh()).resolves.toEqual([]);
  });
});
