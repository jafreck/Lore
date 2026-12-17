import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
  executableCandidates,
  resolveSourceRevision,
  hasPersistedEmbeddings,
  openDb,
  setLoreMeta,
  listSymbols,
} from '../../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('hoisted SCIP binary discovery', () => {
  it('walks upward to discover hoisted ancestor node_modules/.bin directories', async () => {
    const tempDir = await makeTmp('lore-hoisted-');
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
    const tempDir = await makeTmp('lore-fp-');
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

  it('resolves git source revision (repo root, subdirectory, and non-git dir)', async () => {
    const nonGit = await makeTmp('lore-nongit-');
    expect(await resolveSourceRevision(nonGit)).toBeNull();

    const repo = await makeTmp('lore-git-');
    const sub = join(repo, 'pkg');
    await mkdir(sub, { recursive: true });
    await writeFile(join(sub, 'a.ts'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    const rootRev = await resolveSourceRevision(repo);
    expect(rootRev).toMatchObject({ sourcePath: '' });
    expect(rootRev!.headSha).toMatch(/^[0-9a-f]{40}$/);

    const subRev = await resolveSourceRevision(sub);
    expect(subRev).toMatchObject({ sourcePath: 'pkg', headSha: rootRev!.headSha });
  });

  it('enumerates executableCandidates and hashes compdb toolchains, scoped indexers, and precomputed SCIP dirs', async () => {
    const root = await makeTmp('lore-fp-full-');
    const binDir = join(root, 'bin');
    const scipDir = join(root, 'precomputed');
    const approvedExt = await makeTmp('lore-fp-ext-');
    await mkdir(binDir, { recursive: true });
    await mkdir(scipDir, { recursive: true });

    const fakeTool = join(binDir, 'fake-cc');
    await writeFile(fakeTool, '#!/bin/sh\nexit 0\n', 'utf8');
    await chmod(fakeTool, 0o755);
    await writeFile(join(root, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
    await writeFile(join(scipDir, 'c.scip'), 'scip-bytes-v1', 'utf8');
    await writeFile(join(root, '.lore.config'), JSON.stringify({ scip: { indexDir: 'precomputed' } }), 'utf8');
    await writeFile(
      join(root, 'compile_commands.json'),
      JSON.stringify([{ directory: root, file: 'main.c', arguments: [fakeTool, '-c', 'main.c'] }]),
      'utf8',
    );

    expect(executableCandidates('./bin/fake-cc', root, false)).toEqual([fakeTool]);
    expect(executableCandidates('fake-cc', root, true, [binDir])).toContain(fakeTool);

    const cfg = {
      scipScope: { languages: ['c'], includeGlobs: ['**/*.c'], excludeGlobs: ['**/gen/**'] },
      execution: { allowBuildExecution: true, allowAutoInstall: true, allowedCwdRoots: [approvedExt] },
    };
    const fp1 = await computeIndexFingerprints(root, { rootDir: root }, cfg, { hoistedBinDirs: [binDir] });
    expect(fp1.current).not.toBe(fp1.stable);

    // Changing precomputed .scip file changes both current and stable fingerprints
    await writeFile(join(scipDir, 'c.scip'), 'scip-bytes-v2', 'utf8');
    const fp2 = await computeIndexFingerprints(root, { rootDir: root }, cfg, { hoistedBinDirs: [binDir] });
    expect(fp2.current).not.toBe(fp1.current);
    expect(fp2.stable).not.toBe(fp1.stable);

    // Rejects external precomputed SCIP directory outside approved roots
    const outsideDir = await makeTmp('lore-fp-outside-');
    await writeFile(join(root, '.lore.config'), JSON.stringify({ scip: { indexDir: outsideDir } }), 'utf8');
    await expect(computeIndexFingerprints(root, { rootDir: root }, {})).rejects.toThrow(/approved root/);

    // Rejects external symlinked compilation database outside root
    await writeFile(join(root, '.lore.config'), '{}', 'utf8');
    const outsideCompdb = join(outsideDir, 'compile_commands.json');
    await writeFile(outsideCompdb, '[]', 'utf8');
    await rm(join(root, 'compile_commands.json'));
    await symlink(outsideCompdb, join(root, 'compile_commands.json'));
    await expect(computeIndexFingerprints(root, { rootDir: root }, {})).rejects.toThrow(/source root/);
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
