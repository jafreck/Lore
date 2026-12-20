import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileKey, repoPath } from '../../src/services/keys.js';
import { createSourceReader, getPipelineSourceReader } from '../../src/indexer/source-reader.js';
import { ByteBudgetLRU } from '../../src/indexer/byte-budget-lru.js';

let dir: string;

beforeEach(() => { dir = realpathSync(mkdtempSync(join(process.cwd(), '.test-work-sources-'))); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('run-bound SourceReader', () => {
  it('hashes UTF-8 bytes and shares source text with legacy path caches', () => {
    const root = join(dir, 'repo');
    mkdirSync(root);
    const alias = join(dir, 'alias');
    symlinkSync(root, alias, 'dir');
    const path = join(root, 'a.ts');
    const legacy = new ByteBudgetLRU();
    writeFileSync(path, '€');
    const reader = createSourceReader(alias, { branch: 'main', cache: legacy });
    const key = fileKey('main', repoPath(alias, path));
    const snapshot = reader.get(key);
    expect(snapshot).toMatchObject({ key, source: '€', sizeBytes: 3, hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(legacy.get(path)).toBe('€');
    expect(reader.get(fileKey('feature', key.path))).toBeUndefined();
    expect(reader.get(fileKey('main', repoPath(alias, 'missing.ts')))).toBeUndefined();
  });

  it('evicts LRU sources by bytes, admits one oversized source, and reloads evicted files', () => {
    const a = fileKey('main', repoPath(dir, 'a.ts'));
    const b = fileKey('main', repoPath(dir, 'b.ts'));
    const c = fileKey('main', repoPath(dir, 'c.ts'));
    const reader = createSourceReader(dir, { maxBytes: 4 });
    reader.set(a, 'aa');
    reader.set(b, 'bb');
    reader.get(a);
    reader.set(c, 'cc');
    expect(reader.currentBytesUsed).toBe(4);
    writeFileSync(join(dir, 'b.ts'), 'new');
    expect(reader.get(b)?.source).toBe('new');
    expect(reader.currentBytesUsed).toBe(3);
    reader.set(a, 'oversized');
    expect(reader.currentBytesUsed).toBe(9);
    expect(reader.get(a)?.source).toBe('oversized');
  });

  it('shares a single bounded cache and releases both snapshots and stage sources on clear', () => {
    const key = fileKey('main', repoPath(dir, 'a.ts'));
    const cache = new ByteBudgetLRU(4);
    const reader = createSourceReader(dir, { branch: 'main', cache });
    reader.set(key, 'seed');
    expect(cache.get(join(dir, 'a.ts'))).toBe('seed');
    cache.set(join(dir, 'a.ts'), 'new');
    expect(reader.get(key)?.source).toBe('new');
    reader.clear();
    expect(cache.size).toBe(0);
    expect(reader.currentBytesUsed).toBe(0);
    expect(reader.get(key)).toBeUndefined();
  });

  it('empties the original stage map when transferring its sources to the bounded cache', () => {
    const key = fileKey('main', repoPath(dir, 'a.ts'));
    const original = new Map([[join(dir, 'a.ts'), 'seed']]);
    const context = { walkerConfig: { rootDir: dir }, run: { branch: 'main' }, sourceCache: original };
    const reader = getPipelineSourceReader(context);
    expect(context.sourceCache).toBeInstanceOf(ByteBudgetLRU);
    expect(context.sourceCache).not.toBe(original);
    expect(original.size).toBe(0);
    expect(reader.get(key)?.source).toBe('seed');
    expect(getPipelineSourceReader(context)).toBe(reader);
    reader.set(key, 'updated');
    expect(original.size).toBe(0);
    expect(context.sourceCache.get(join(dir, 'a.ts'))).toBe('updated');
    reader.clear();
    expect(original.size).toBe(0);
    expect(context.sourceCache.size).toBe(0);
  });

  it('does not read symlinks escaping the workspace', () => {
    const root = join(dir, 'repo');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, 'a.ts'), 'outside');
    symlinkSync(outside, join(root, 'escape'), 'dir');
    const reader = createSourceReader(root);
    expect(() => reader.get({ branch: 'main', path: 'escape/a.ts' as ReturnType<typeof repoPath> })).toThrow('symlink escapes');
  });
});
