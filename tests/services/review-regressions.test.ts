import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { expect, expectTypeOf, it, vi } from 'vitest';
import { createLore } from '../../src/index.js';
import type { Freshness, RunReport } from '../../src/queries/index.js';
import { openDb } from '../../src/db/schema.js';
import { clearQueryEmbeddingCache } from '../../src/embeddings/query-cache.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';
import { readIndexForTest } from '../helpers/read-index.js';

it('exports health result types from the query entry point', () => {
  expectTypeOf<Freshness>().toHaveProperty('scope');
  expectTypeOf<RunReport>().toHaveProperty('providers');
});

it('forwards workspace scope and units, and rejects cancelled snapshots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-scope-'));
  try {
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, 'b.py'), 'b = 1\n');
    const lore = createLore({
      dbPath: join(root, 'index.db'),
      workspace: {
        rootDir: root, branch: 'main', scipScope: { languages: ['python'] },
        units: { tiers: { python: 'best-effort' } },
      },
      indexing: { scip: false, lsp: false, validation: false },
    });
    const configuration = await lore.index.resolveConfiguration();
    expect(configuration.scipScope?.languages).toEqual(['python']);
    expect(configuration.units?.tiers?.python).toBe('best-effort');
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(lore.workspace.snapshot({ signal: controller.signal })).rejects.toThrow('stop');
    await lore.index.build();
    const read = lore.openRead();
    try {
      expect(read.catalog.files({ branch: 'main' }).map(file => file.language)).toEqual(['python']);
    } finally { read.close(); }
    await lore.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('relocates live blame to an explicit checkout without changing persisted result paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-checkout-'));
  const db = openDb(':memory:');
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'example.ts'), 'export const example = 1;\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'], { cwd: root });
    rmSync(join(root, 'src'), { recursive: true, force: true });
    const oldRoot = '/old/checkout';
    const persisted = `${oldRoot}/src/example.ts`;
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status) VALUES ('old', 'build', ?, 'main', 'baseline', 1, 'succeeded')")
      .run(oldRoot);
    db.prepare("INSERT INTO files (path, branch, language, source, layer, generation) VALUES (?, 'main', 'typescript', 'export const example = 1;', 'baseline', 1)")
      .run(persisted);
    const read = readIndexForTest(db, { checkoutRoot: root });
    const result = await read.git.blame({ path: 'src/example.ts', line: 1, branch: 'main' });
    expect(result.path).toBe(persisted);
    expect(result.lines[0]?.text).toBe('export const example = 1;');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('prefers the longest checkout suffix when no branch root was recorded', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-suffix-'));
  const db = openDb(':memory:');
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'example.ts'), 'root copy\n');
    writeFileSync(join(root, 'src', 'example.ts'), 'nested copy\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '.'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'], { cwd: root });
    const persisted = '/outside/src/example.ts';
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    db.prepare("INSERT INTO files (path, branch, language, source, layer, generation) VALUES (?, 'main', 'typescript', 'nested copy', 'baseline', 1)")
      .run(persisted);
    const read = readIndexForTest(db, { checkoutRoot: root });
    const result = await read.git.blame({ path: persisted, line: 1, branch: 'main' });
    expect(result.path).toBe(persisted);
    expect(result.lines[0]?.text).toBe('nested copy');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not use another branch root when checkout suffix matching is needed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-branch-suffix-'));
  const db = openDb(':memory:');
  try {
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'example.ts'), 'root copy\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', 'example.ts'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Root', '-c', 'user.email=root@example.com', 'commit', '-qm', 'root'], { cwd: root });
    writeFileSync(join(root, 'src', 'example.ts'), 'nested copy\n');
    execFileSync('git', ['add', 'src/example.ts'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Nested', '-c', 'user.email=nested@example.com', 'commit', '-qm', 'nested'], { cwd: root });
    const persisted = '/outside/src/example.ts';
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('feature', 1)").run();
    db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status) VALUES ('main-run', 'build', '/outside/src', 'main', 'baseline', 1, 'succeeded')")
      .run();
    db.prepare("INSERT INTO files (path, branch, language, source, layer, generation) VALUES (?, 'feature', 'typescript', 'nested copy', 'baseline', 1)")
      .run(persisted);
    const read = readIndexForTest(db, { checkoutRoot: root });
    const result = await read.git.blame({ path: persisted, line: 1, branch: 'feature' });
    expect(result.path).toBe(persisted);
    expect(result.lines[0]?.text).toBe('nested copy');
    const inferred = await read.git.blame({ path: persisted, line: 1 });
    expect(inferred.lines[0]?.text).toBe('nested copy');
    const ownership = await read.git.blame({ path: '/outside/src', mode: 'ownership', scope: 'directory' });
    expect(ownership.ownership).toEqual([expect.objectContaining({ author: 'Nested', lines: 1 })]);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('honors relative checkout symlink aliases for deleted files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-relative-alias-'));
  const checkout = join(root, 'checkout');
  const alias = join(root, 'alias');
  const persisted = join(alias, 'example.ts');
  const db = openDb(':memory:');
  try {
    mkdirSync(checkout);
    writeFileSync(join(checkout, 'example.ts'), 'aliased copy\n');
    execFileSync('git', ['init', '-q'], { cwd: checkout });
    execFileSync('git', ['add', '.'], { cwd: checkout });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'], { cwd: checkout });
    symlinkSync(checkout, alias, 'dir');
    rmSync(join(checkout, 'example.ts'));
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status) VALUES ('root', 'build', ?, 'main', 'baseline', 1, 'succeeded')")
      .run(root);
    db.prepare("INSERT INTO files (path, branch, language, source, layer, generation) VALUES (?, 'main', 'typescript', 'aliased copy', 'baseline', 1)")
      .run(persisted);
    const read = readIndexForTest(db, { checkoutRoot: relative(process.cwd(), alias) });
    const result = await read.git.blame({ path: persisted, line: 1, branch: 'main' });
    expect(result.lines[0]?.text).toBe('aliased copy');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('honors direct checkout paths nested under a recorded root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-nested-checkout-'));
  const checkout = join(root, 'nested');
  const persisted = join(checkout, 'example.ts');
  const db = openDb(':memory:');
  try {
    mkdirSync(checkout);
    writeFileSync(persisted, 'nested checkout\n');
    execFileSync('git', ['init', '-q'], { cwd: checkout });
    execFileSync('git', ['add', '.'], { cwd: checkout });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'], { cwd: checkout });
    db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 1)").run();
    db.prepare("INSERT INTO index_runs (id, mode, root_dir, branch, layer, generation, status) VALUES ('root', 'build', ?, 'main', 'baseline', 1, 'succeeded')")
      .run(root);
    db.prepare("INSERT INTO files (path, branch, language, source, layer, generation) VALUES (?, 'main', 'typescript', 'nested checkout', 'baseline', 1)")
      .run(persisted);
    const read = readIndexForTest(db, { checkoutRoot: checkout });
    const result = await read.git.blame({ path: persisted, line: 1, branch: 'main' });
    expect(result.path).toBe(persisted);
    expect(result.lines[0]?.text).toBe('nested checkout');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('isolates search caches per handle while preserving the legacy global reset', async () => {
  const db = openDb(':memory:');
  try {
    const embed = vi.fn(async () => [[1, 0]]);
    const provider: EmbeddingProvider = {
      modelName: 'same', dims: 2, embed, init: async () => {}, dispose: async () => {},
    };
    const a = readIndexForTest(db, { embedder: provider });
    const b = readIndexForTest(db, { embedder: provider });
    await a.search.symbols({ query: 'same', mode: 'semantic' });
    await b.search.symbols({ query: 'same', mode: 'semantic' });
    expect(embed).toHaveBeenCalledTimes(2);
    clearQueryEmbeddingCache();
    await b.search.symbols({ query: 'same', mode: 'semantic' });
    expect(embed).toHaveBeenCalledTimes(2);
    a.search.clearCache();
    await a.search.symbols({ query: 'same', mode: 'semantic' });
    await b.search.symbols({ query: 'same', mode: 'semantic' });
    expect(embed).toHaveBeenCalledTimes(3);
  } finally { db.close(); }
});
