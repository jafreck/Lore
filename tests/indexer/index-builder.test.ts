import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { openDb } from '../../src/db/schema.js';
import {
  getBranchRevision,
  getLoreMeta,
  setBranchBaselineRevision,
  LORE_META_GENERATION_PENDING,
} from '../../src/db/meta.js';
import { getFreshness } from '../../src/db/read-only.js';
import { createIndexService } from '../../src/indexer/service.js';
import { runIndexPipeline } from '../../src/indexer/run-pipeline.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import { IndexValidationError, validateIndex } from '../../src/validation/index-health.js';
import { initLogger, LogLevel, resetLogger } from '../../src/logger.js';

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  resetLogger();
  initLogger({ level: LogLevel.SILENT });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-idx-builder-'));
  dbPath = path.join(tmpDir, 'test.db');
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('index service and pipeline', () => {
  it('does not reuse persisted embedding configuration when explicitly disabled', async () => {
    const db = openDb(dbPath);
    try {
      db.prepare("INSERT INTO lore_meta (key, value) VALUES ('embedding_model', 'persisted-model')").run();
      const index = createIndexService(dbPath, { rootDir: tmpDir }, undefined, {
        embeddings: false,
        lsp: false,
        scip: false,
      });
      await index.build();
      expect(db.prepare("SELECT value FROM lore_meta WHERE key = 'embedding_model'").get())
        .toEqual({ value: 'persisted-model' });
      expect(db.prepare("SELECT COUNT(*) AS count FROM indexer_runs WHERE provider = 'embedding' AND status = 'succeeded'").get())
        .toEqual({ count: 0 });
    } finally {
      db.close();
    }
  });

  it('builds a baseline of source snapshots without pretending fallback symbols exist', async () => {
    // Create source files
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(
      path.join(srcDir, 'main.ts'),
      `export function main(): void {\n  console.log("hello");\n}\n`,
    );
    fs.writeFileSync(
      path.join(srcDir, 'util.ts'),
      `export function add(a: number, b: number): number {\n  return a + b;\n}\n`,
    );

    // Initialize git so resolveBranch works
    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@test.com', 'commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });
    } catch {
      // git may not be available, that's ok — branch will fall back to 'HEAD'
    }

    const builder = createIndexService(dbPath, { rootDir: tmpDir }, undefined, {
      lsp: false,
      scip: false,
      validation: false,
    });

    await builder.build();

    // Verify the DB was populated
    const db = openDb(dbPath);
    try {
      const files = db.prepare('SELECT * FROM files').all() as Array<{ path: string }>;
      expect(files.length).toBeGreaterThanOrEqual(2);

      expect(db.prepare('SELECT COUNT(*) AS count FROM symbols').get()).toEqual({ count: 0 });
      expect(db.prepare(
        "SELECT layer, generation FROM effective_files WHERE path LIKE '%/src/main.ts'",
      ).get()).toMatchObject({ layer: 'baseline', generation: 1 });
      expect(db.prepare(
        'SELECT status, fallback_degraded FROM index_runs ORDER BY started_at DESC, rowid DESC LIMIT 1',
      ).get()).toEqual({ status: 'degraded', fallback_degraded: 1 });
    } finally {
      db.close();
    }
  });

  it('updates an effective source snapshot incrementally', async () => {
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(srcDir);
    const filePath = path.join(srcDir, 'app.ts');
    fs.writeFileSync(filePath, `export function original(): number { return 1; }\n`);

    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@test.com', 'commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });
    } catch {
      // git not available
    }

    const builder = createIndexService(dbPath, { rootDir: tmpDir }, undefined, {
      lsp: false,
      scip: false,
      validation: false,
    });

    await builder.build();

    // Modify the file
    fs.writeFileSync(filePath, `export function updated(): number { return 2; }\nexport function extra(): string { return "x"; }\n`);

    await builder.update([filePath]);

    const db = openDb(dbPath);
    try {
      const effective = db.prepare(
        'SELECT source, layer FROM effective_files WHERE path = ?',
      ).get(fs.realpathSync(filePath)) as { source: string; layer: string } | undefined;
      expect(effective).toEqual({
        source: 'export function updated(): number { return 2; }\nexport function extra(): string { return "x"; }\n',
        layer: 'overlay',
      });
      expect(db.prepare('SELECT overlay_gen FROM dirty_files WHERE path = ?').get(fs.realpathSync(filePath)))
        .toEqual({ overlay_gen: 0 });
    } finally {
      db.close();
    }
  });

  it('records distinct branch revisions and only commits successful overlay HEADs', async () => {
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    const file = path.join(tmpDir, 'app.ts');
    fs.writeFileSync(file, 'export const main = 1;\n');
    git('add', 'app.ts');
    git('commit', '-m', 'main');
    const mainSha = git('rev-parse', 'HEAD');
    const main = createIndexService(dbPath, { rootDir: tmpDir, branch: 'main' }, undefined, {
      lsp: false, scip: false, validation: false,
    });
    await main.build();

    git('checkout', '-b', 'feature');
    fs.writeFileSync(file, 'export const feature = 1;\n');
    git('add', 'app.ts');
    git('commit', '-m', 'feature');
    const featureSha = git('rev-parse', 'HEAD');
    const feature = createIndexService(dbPath, { rootDir: tmpDir, branch: 'feature' }, undefined, {
      lsp: false, scip: false, validation: false,
    });
    await feature.build();
    expect(featureSha).not.toBe(mainSha);

    git('commit', '--allow-empty', '-m', 'feature overlay revision');
    const overlaySha = git('rev-parse', 'HEAD');
    fs.writeFileSync(file, 'export const feature = 2;\n');
    await feature.update([file]);

    git('commit', '--allow-empty', '-m', 'failed overlay revision');
    const failedSha = git('rev-parse', 'HEAD');
    fs.writeFileSync(file, 'export const feature = 3;\n');
    const seeded = openDb(dbPath);
    try {
      seeded.exec(`
        CREATE TRIGGER fail_overlay
        BEFORE INSERT ON files WHEN NEW.layer = 'overlay'
        BEGIN SELECT RAISE(ABORT, 'overlay failed'); END;
      `);
    } finally {
      seeded.close();
    }
    await expect(feature.update([file])).rejects.toThrow('overlay failed');

    const db = openDb(dbPath);
    try {
      expect(getBranchRevision(db, 'main')).toEqual({
        branch: 'main', baselineHeadSha: mainSha, overlayHeadSha: null, pendingGeneration: null,
      });
      expect(getBranchRevision(db, 'feature')).toEqual({
        branch: 'feature', baselineHeadSha: featureSha, overlayHeadSha: overlaySha, pendingGeneration: null,
      });
      expect(db.prepare("SELECT generation FROM baseline_generations WHERE branch = 'main'").get())
        .toEqual({ generation: 1 });
      expect(db.prepare("SELECT generation FROM baseline_generations WHERE branch = 'feature'").get())
        .toEqual({ generation: 2 });
      expect(getLoreMeta(db, 'generation_sequence')).toBe('2');
      expect(getFreshness(db, 'main').dirty_file_count).toBe(0);
      expect(getFreshness(db, 'feature').dirty_file_count).toBe(1);
      expect(getFreshness(db).dirty_file_count).toBe(1);
      expect(validateIndex(dbPath, { rootDir: tmpDir, branch: 'main' }).freshness.baselineHeadSha).toBe(mainSha);
      expect(validateIndex(dbPath, { rootDir: tmpDir, branch: 'feature' }).freshness.baselineHeadSha).toBe(featureSha);
      expect(db.prepare("SELECT source FROM effective_files WHERE branch = 'feature' AND path = ?").get(fs.realpathSync(file)))
        .toEqual({ source: 'export const feature = 2;\n' });
      const attempts = db.prepare(
        `SELECT branch, layer, head_sha, status FROM index_runs
         WHERE branch = 'feature' AND layer = 'overlay' ORDER BY rowid`,
      ).all();
      expect(attempts).toEqual([
        { branch: 'feature', layer: 'overlay', head_sha: overlaySha, status: 'degraded' },
        { branch: 'feature', layer: 'overlay', head_sha: failedSha, status: 'failed' },
      ]);
    } finally {
      db.close();
    }
  });

  it('handles empty directory build', async () => {
    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@test.com', 'commit', '--allow-empty', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });
    } catch {
      // git not available
    }

    const builder = createIndexService(dbPath, { rootDir: tmpDir }, undefined, {
      lsp: false,
      scip: false,
      validation: false,
    });

    await expect(builder.build()).resolves.not.toThrow();

    const db = openDb(dbPath);
    try {
      const files = db.prepare('SELECT * FROM files').all();
      expect(files.length).toBe(0);
    } finally {
      db.close();
    }
  });

  it('establishes a promoted baseline when only historical run provenance exists', async () => {
    fs.writeFileSync(path.join(tmpDir, 'first.ts'), 'export const first = 1;\n');
    const db = openDb(dbPath);
    try {
      db.prepare(
        `INSERT INTO index_runs
           (id, mode, root_dir, branch, layer, generation, status, completed_at)
         VALUES ('orphan-run', 'build', ?, 'main', 'baseline', 7, 'succeeded', unixepoch())`,
      ).run(tmpDir);
    } finally {
      db.close();
    }

    const builder = createIndexService(dbPath, { rootDir: tmpDir, branch: 'main' }, undefined, {
      lsp: false,
      scip: false,
      validation: false,
    });
    await builder.refresh();

    const inspected = openDb(dbPath);
    try {
      expect(inspected.prepare(
        "SELECT generation FROM baseline_generations WHERE branch = 'main'",
      ).get()).toEqual({ generation: 8 });
      expect(inspected.prepare(
        "SELECT layer FROM effective_files WHERE branch = 'main' AND path LIKE '%/first.ts'",
      ).get()).toEqual({ layer: 'baseline' });
    } finally {
      inspected.close();
    }
  });

  it('mutex prevents concurrent builds', async () => {
    const srcDir = path.join(tmpDir, 'src');
    fs.mkdirSync(srcDir);
    fs.writeFileSync(path.join(srcDir, 'a.ts'), `export const x = 1;\n`);

    try {
      const { execFileSync } = await import('node:child_process');
      execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@test.com', 'commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });
    } catch {
      // git not available
    }

    const builder = createIndexService(dbPath, { rootDir: tmpDir }, undefined, {
      lsp: false,
      scip: false,
      validation: false,
    });

    // Launch two builds concurrently — they should serialize via the mutex
    const [r1, r2] = await Promise.allSettled([builder.build(), builder.build()]);
    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('fulfilled');
    const db = openDb(dbPath);
    try {
      expect(db.prepare(
        "SELECT COUNT(DISTINCT generation) AS count FROM files WHERE layer = 'baseline'",
      ).get()).toEqual({ count: 1 });
      expect(db.prepare('SELECT COUNT(*) AS count FROM baseline_generations').get())
        .toEqual({ count: 1 });
    } finally {
      db.close();
    }
  });

  it('keeps a candidate baseline hidden without holding a write transaction during embedding', async () => {
    const fixtureRoot = path.resolve('tests/fixtures/scip-projects/typescript');
    const fixtureIndexRoot = path.resolve('tests/fixtures/scip-projects/scip-indexes');
    const walker = { rootDir: fixtureRoot, branch: 'atomic-test' };
    const options = {
      lsp: false,
      scip: { enabled: true, indexDir: '../scip-indexes' },
      execution: { allowedCwdRoots: [fixtureIndexRoot] },
      validation: false as const,
    };
    await createIndexService(dbPath, walker, undefined, options).build();

    let signalStarted!: () => void;
    let releaseEmbedding!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const gate = new Promise<void>((resolve) => { releaseEmbedding = resolve; });
    const embedder: EmbeddingProvider = {
      modelName: 'blocking-test-model',
      dims: 4,
      async init() {},
      async dispose() {},
      async embed(texts) {
        signalStarted();
        await gate;
        return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
      },
    };

    const rebuilding = createIndexService(dbPath, walker, embedder, options).rebuild();
    await started;

    const observer = new Database(dbPath);
    try {
      observer.pragma('busy_timeout = 100');
      expect(observer.prepare(
        "SELECT generation FROM baseline_generations WHERE branch = 'atomic-test'",
      ).get()).toEqual({ generation: 1 });
      const staged = observer.prepare(
        "SELECT COUNT(*) AS count FROM files WHERE branch = 'atomic-test' AND generation = 2",
      ).get() as { count: number };
      expect(staged.count).toBeGreaterThan(0);
      // A direct independent writer succeeds while the model/subprocess phase
      // is awaiting, proving there is no run-long BEGIN IMMEDIATE transaction.
      expect(() => observer.prepare(
        "INSERT OR REPLACE INTO lore_meta (key, value) VALUES ('concurrent_probe', 'ok')",
      ).run()).not.toThrow();
    } finally {
      observer.close();
    }

    releaseEmbedding();
    await rebuilding;
    const promoted = openDb(dbPath);
    try {
      expect(promoted.prepare(
        "SELECT generation FROM baseline_generations WHERE branch = 'atomic-test'",
      ).get()).toEqual({ generation: 2 });
    } finally {
      promoted.close();
    }
  });

  it('preserves the prior baseline and failed provider provenance when validation rejects a candidate', async () => {
    const filePath = path.join(tmpDir, 'app.ts');
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
    fs.writeFileSync(filePath, 'export const prior = 1;\n');
    execFileSync('git', ['add', 'app.ts'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'prior'], { cwd: tmpDir, stdio: 'ignore' });
    const priorSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    fs.writeFileSync(filePath, 'export const current = 2;\n');
    execFileSync('git', ['add', 'app.ts'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'candidate'], { cwd: tmpDir, stdio: 'ignore' });
    const candidateSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const canonicalPath = fs.realpathSync(filePath);
    const seeded = openDb(dbPath);
    try {
      seeded.prepare(
        `INSERT INTO files (path, branch, language, source, layer, generation)
         VALUES (?, 'main', 'typescript', 'export const prior = 1;\n', 'baseline', 1)`,
      ).run(canonicalPath);
      seeded.prepare(
        "INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)",
      ).run();
      setBranchBaselineRevision(seeded, 'main', priorSha);
    } finally {
      seeded.close();
    }

    const builder = createIndexService(dbPath, { rootDir: tmpDir, branch: 'main' }, undefined, {
      lsp: false,
      scip: false,
      validation: 'strict',
    });
    const failed = builder.build();
    await expect(failed).rejects.toBeInstanceOf(IndexValidationError);
    await expect(failed).rejects.toMatchObject({
      report: { freshness: { baselineHeadSha: candidateSha } },
    });

    const inspected = openDb(dbPath);
    try {
      expect(inspected.prepare(
        "SELECT source, generation FROM effective_files WHERE branch = 'main' AND path = ?",
      ).get(canonicalPath)).toEqual({ source: 'export const prior = 1;\n', generation: 1 });
      expect(inspected.prepare(
        "SELECT COUNT(*) AS count FROM files WHERE branch = 'main' AND generation = 2",
      ).get()).toEqual({ count: 0 });
      const failedRun = inspected.prepare(
        "SELECT id, status, head_sha FROM index_runs WHERE branch = 'main' ORDER BY rowid DESC LIMIT 1",
      ).get() as { id: string; status: string; head_sha: string };
      expect(failedRun.status).toBe('failed');
      expect(failedRun.head_sha).toBe(candidateSha);
      expect(getBranchRevision(inspected, 'main')).toEqual({
        branch: 'main', baselineHeadSha: priorSha, overlayHeadSha: null, pendingGeneration: null,
      });
      expect(inspected.prepare(
        "SELECT COUNT(*) AS count FROM indexer_runs WHERE run_id = ? AND provider = 'discovery'",
      ).get(failedRun.id)).toEqual({ count: 1 });
    } finally {
      inspected.close();
    }
  });

  it('clears pending generation and disposes owned embedder on pre-pipeline failure', async () => {
    const configBuilder = createIndexService(dbPath, { rootDir: tmpDir, branch: 'main' }, undefined, {
      lsp: false,
      scip: false,
      validation: false,
    });
    const configuration = await configBuilder.resolveConfiguration();

    // 1. Non-existent rootDir fails realpathSync before opening or reserving a generation.
    const missingRoot = path.join(tmpDir, 'does-not-exist');
    const missingDbPath = path.join(tmpDir, 'never-created.db');
    await expect(
      runIndexPipeline({
        dbPath: missingDbPath,
        walkerConfig: { rootDir: missingRoot, branch: 'main' },
        branch: 'main',
        request: { mode: 'build' },
        configuration,
        scipScope: undefined,
        history: false,
        responseFileLimits: undefined,
        pipelineTimeoutMs: undefined,
        runSignal: undefined,
        writerLease: null,
        resolveRunEmbedder: () => ({ provider: null, owned: false }),
      }),
    ).rejects.toThrow();
    expect(fs.existsSync(missingDbPath)).toBe(false);

    // Via the service, the DB may exist from writer-lease acquisition,
    // but no generation_pending or index_runs row is leaked.
    const missingBuilderDbPath = path.join(tmpDir, 'missing-root-builder.db');
    const missingBuilder = createIndexService(
      missingBuilderDbPath,
      { rootDir: missingRoot, branch: 'main' },
      undefined,
      { lsp: false, scip: false, validation: false },
    );
    await expect(missingBuilder.build()).rejects.toThrow();
    const missingChecked = openDb(missingBuilderDbPath);
    try {
      expect(getLoreMeta(missingChecked, LORE_META_GENERATION_PENDING)).toBeUndefined();
      expect(getBranchRevision(missingChecked, 'main').pendingGeneration).toBeNull();
      expect(missingChecked.prepare('SELECT COUNT(*) AS count FROM index_runs').get()).toEqual({ count: 0 });
    } finally {
      missingChecked.close();
    }

    // 2. Failure in beginIndexRun (after reserveBaselineGeneration) clears generation_pending
    //    and disposes owned embedder cleanly.
    const seeded = openDb(dbPath);
    try {
      seeded.exec(`
        CREATE TRIGGER fail_index_runs_insert
        BEFORE INSERT ON index_runs
        BEGIN
          SELECT RAISE(ABORT, 'simulated beginIndexRun failure');
        END;
      `);
    } finally {
      seeded.close();
    }

    const dispose = vi.fn(async () => {});
    const ownedProvider: EmbeddingProvider = {
      modelName: 'test-model',
      dims: 4,
      init: async () => {},
      dispose,
      embed: async () => [],
    };

    await expect(
      runIndexPipeline({
        dbPath,
        walkerConfig: { rootDir: tmpDir, branch: 'main' },
        branch: 'main',
        request: { mode: 'build' },
        configuration,
        scipScope: undefined,
        history: false,
        responseFileLimits: undefined,
        pipelineTimeoutMs: undefined,
        runSignal: undefined,
        writerLease: null,
        resolveRunEmbedder: () => ({ provider: ownedProvider, owned: true }),
      }),
    ).rejects.toThrow(/simulated beginIndexRun failure/u);

    expect(dispose).toHaveBeenCalledOnce();
    const inspected = openDb(dbPath);
    try {
      expect(getLoreMeta(inspected, LORE_META_GENERATION_PENDING)).toBeUndefined();
      expect(getBranchRevision(inspected, 'main').pendingGeneration).toBeNull();
    } finally {
      inspected.close();
    }
  });
});
