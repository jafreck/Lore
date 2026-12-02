import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  LORE_VERSION,
  COMPILATION_DATABASE_PATHS,
  SCIP_CONFIGURATION_PATHS,
  collectHoistedBinDirs,
  resolveScipExecutablePath,
  computeIndexFingerprints,
  computeIndexFingerprint,
  hasPersistedEmbeddings,
  openDb,
  setLoreMeta,
  listSymbols,
} from '../../src/index.js';

let tempDir: string | undefined;

afterEach(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe('hoisted SCIP binary discovery', () => {
  it('walks upward to discover hoisted ancestor node_modules/.bin directories', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lore-hoisted-'));
    const rootBin = join(tempDir, 'node_modules', '.bin');
    const nestedPkg = join(tempDir, 'node_modules', '@jafreck', 'lore');
    await mkdir(rootBin, { recursive: true });
    await mkdir(nestedPkg, { recursive: true });

    const fakeBin = join(rootBin, 'scip-fake-hoisted');
    await writeFile(fakeBin, '#!/bin/sh\necho ok\n', 'utf8');
    await chmod(fakeBin, 0o755);

    const bins = collectHoistedBinDirs({ startDirs: [nestedPkg] });
    expect(bins).toContain(rootBin);

    const resolved = resolveScipExecutablePath('scip-fake-hoisted', { PATH: '' }, bins);
    expect(resolved).toBe(fakeBin);
  });
});

describe('index fingerprinting and persisted embeddings', () => {
  it('exposes LORE_VERSION and canonical path constants', () => {
    expect(LORE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(COMPILATION_DATABASE_PATHS).toContain('compile_commands.json');
    expect(SCIP_CONFIGURATION_PATHS).toContain('.lore.config');
  });

  it('computes deterministic fingerprints that change on source modification', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'lore-fp-'));
    const srcFile = join(tempDir, 'index.ts');
    await writeFile(srcFile, 'export function alpha() { return 1; }\n', 'utf8');

    const fp1 = await computeIndexFingerprints(tempDir, { rootDir: tempDir }, { scip: true });
    const fp1Single = await computeIndexFingerprint(tempDir, { rootDir: tempDir }, { scip: true });
    const fp1Stable = await computeIndexFingerprint(tempDir, { rootDir: tempDir }, { scip: true }, { stabilityCheck: true });
    expect(fp1.current).toBe(fp1Single);
    expect(fp1.stable).toBe(fp1Stable);

    await writeFile(srcFile, 'export function alpha() { return 2; }\n', 'utf8');
    const fp2 = await computeIndexFingerprints(tempDir, { rootDir: tempDir }, { scip: true });
    expect(fp2.current).not.toBe(fp1.current);
    expect(fp2.stable).not.toBe(fp1.stable);
  });

  it('checks persisted embedding compatibility via hasPersistedEmbeddings', () => {
    const db = openDb(':memory:');
    try {
      expect(hasPersistedEmbeddings(db, undefined)).toBe(true);
      expect(hasPersistedEmbeddings(db, 'test-model')).toBe(false);

      setLoreMeta(db, 'embedding_model', 'test-model');
      setLoreMeta(db, 'embedding_dims', '384');
      expect(hasPersistedEmbeddings(db, 'test-model')).toBe(true);
      expect(hasPersistedEmbeddings(db, 'other-model')).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe('listSymbols unlimited mode', () => {
  it('returns all symbols beyond default 100 limit when limit is null', () => {
    const db = openDb(':memory:');
    try {
      db.prepare("INSERT OR IGNORE INTO baseline_generations (branch, generation) VALUES ('', 0)").run();
      const fileId = Number(
        db.prepare("INSERT INTO files (path, language, branch, layer) VALUES ('big.ts', 'typescript', '', 'baseline')").run().lastInsertRowid,
      );
      const insertSym = db.prepare(
        "INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer) VALUES (?, ?, 'function', ?, ?, 'baseline')",
      );
      for (let i = 0; i < 150; i++) {
        insertSym.run(fileId, `fn_${String(i).padStart(3, '0')}`, i * 2, i * 2 + 1);
      }

      expect(listSymbols(db)).toHaveLength(100);
      expect(listSymbols(db, { limit: null })).toHaveLength(150);
      expect(listSymbols(db, { limit: null, offset: 140 })).toHaveLength(10);
    } finally {
      db.close();
    }
  });
});
