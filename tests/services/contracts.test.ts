import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it } from 'vitest';
import type { IndexService, ReadIndex, RepoPath, ScipProvider, SymbolKey } from '../../src/index.js';
import type { FactStore, IndexPlan } from '../../src/indexing.js';
import { fileKey, repoPath } from '../../src/services/keys.js';

it('exposes composable service contracts without a database handle', () => {
  expectTypeOf<ReadIndex>().not.toHaveProperty('db');
  expectTypeOf<ReadIndex>().toHaveProperty('catalog');
  expectTypeOf<IndexService>().toHaveProperty('refresh');
  expectTypeOf<FactStore>().toHaveProperty('reconcileTargets');
  expectTypeOf<IndexPlan>().toHaveProperty('entries');
  expectTypeOf<ScipProvider>().toHaveProperty('baseline');
  expectTypeOf<SymbolKey>().toMatchTypeOf<{ kind: 'provider' | 'local' }>();
});

it('brands only canonical repository-relative file keys and rejects symlink escapes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lore-service-key-'));
  try {
    const root = join(dir, 'repo');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(root, 'a.ts'), '');
    symlinkSync(outside, join(root, 'escape'));
    symlinkSync(join(outside, 'missing'), join(root, 'dangling'));
    expect(repoPath(root, 'a.ts')).toBe('a.ts');
    expect(repoPath(root, join(root, 'a.ts'))).toBe('a.ts');
    expect(repoPath(root, 'missing/a.ts')).toBe('missing/a.ts');
    expect(repoPath(root, '.')).toBe('.');
    expect(() => repoPath(root, '../outside/a.ts')).toThrow('escapes repository root');
    expect(() => repoPath(root, join(outside, 'a.ts'))).toThrow('escapes repository root');
    expect(() => repoPath(root, 'escape/a.ts')).toThrow('symlink escapes repository root');
    expect(() => repoPath(root, 'dangling')).toThrow('symlink escapes repository root');
    const path = repoPath(root, 'a.ts');
    expectTypeOf(path).toEqualTypeOf<RepoPath>();
    expect(fileKey('main', path)).toEqual({ branch: 'main', path: 'a.ts' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
