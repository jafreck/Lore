import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createLore,
  openDb,
  setLoreMeta,
  validateIndex,
} from '../../src/index.js';
import { setBranchBaselineRevision } from '../../src/db/meta.js';

let tempDir: string | undefined;

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe('validateIndex — expectedHeadSha and requireExecutedCompilerDiagnostics', () => {
  it('emits SOURCE_REVISION_MISMATCH when expectedHeadSha differs from baselineHeadSha', () => {
    const db = openDb(':memory:');
    try {
      db.prepare("INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 1)").run();
      db.prepare("INSERT INTO files (path, language, branch, layer, generation) VALUES ('src/a.ts', 'typescript', '', 'baseline', 1)").run();
      db.prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation) VALUES (1, 'fn', 'function', 0, 5, 'baseline', 1)").run();
      setBranchBaselineRevision(db, '', 'aaaa1111');
      setLoreMeta(db, 'baseline_head_sha', 'wrong-global-sha');
      setLoreMeta(db, 'last_known_head_sha', 'wrong-last-sha');

      const mismatch = validateIndex(db, { expectedHeadSha: 'bbbb2222' });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.errors.some(issue => issue.code === 'SOURCE_REVISION_MISMATCH')).toBe(true);

      const matching = validateIndex(db, { expectedHeadSha: 'aaaa1111' });
      expect(matching.errors.some(issue => issue.code === 'SOURCE_REVISION_MISMATCH')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('rejects precomputed-only C/C++ SCIP baselines when requireExecutedCompilerDiagnostics is true', () => {
    const db = openDb(':memory:');
    try {
      db.prepare("INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 1)").run();
      db.prepare("INSERT INTO files (path, language, branch, layer, generation) VALUES ('src/lib.c', 'c', '', 'baseline', 1)").run();
      db.prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation) VALUES (1, 'init', 'function', 0, 5, 'baseline', 1)").run();
      db.prepare(
        `INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, started_at, completed_at, status)
         VALUES ('run-1', 'build', '/repo', '', 'baseline', 1, 1000, 1001, 'succeeded')`,
      ).run();
      db.prepare(
        `INSERT INTO indexer_runs (run_id, provider, indexer, languages_json, status, attempted, fallback, details_json)
         VALUES ('run-1', 'scip', 'scip-clang', '["c"]', 'succeeded', 0, 0, '{"source":"precomputed"}')`,
      ).run();

      const relaxed = validateIndex(db, { profile: 'standard' });
      expect(relaxed.errors.some(issue => issue.code === 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED')).toBe(false);
      expect(relaxed.warnings.some(issue => issue.code === 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED')).toBe(true);

      const strict = validateIndex(db, {
        profile: 'migration-grade',
        requireExecutedCompilerDiagnostics: true,
      });
      expect(strict.ok).toBe(false);
      expect(strict.errors.some(issue => issue.code === 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED')).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe('index service per-call AbortSignal cancellation', () => {
  it('aborts build() and update() immediately when given an already-aborted signal', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lore-abort-'));
    const dbPath = join(tempDir, 'lore.db');
    const filePath = join(tempDir, 'a.ts');
    await writeFile(filePath, 'export const x = 1;\n', 'utf8');

    const lore = createLore({ dbPath, workspace: { rootDir: tempDir }, indexing: { lsp: false, scip: false } });
    const ac = new AbortController();
    ac.abort(new Error('cancelled by test'));

    await expect(lore.index.build({ signal: ac.signal })).rejects.toThrow('cancelled by test');
    await expect(lore.index.update([filePath], { signal: ac.signal })).rejects.toThrow('cancelled by test');
  });
});
