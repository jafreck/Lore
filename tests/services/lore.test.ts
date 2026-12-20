import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLore } from '../../src/index.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';

it('constructs lazy services and keeps read handles separate from borrowed resources', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-composition-'));
  try {
    writeFileSync(join(root, 'source.ts'), 'export const value = 1;\n');
    const dbPath = join(root, 'index.db');
    const dispose = vi.fn(async () => {});
    const provider: EmbeddingProvider = {
      modelName: 'borrowed', dims: 2, dispose,
      init: vi.fn(async () => {}), embed: vi.fn(async () => [[1, 0]]),
    };
    const lore = createLore({
      dbPath,
      workspace: { rootDir: root, branch: 'main' },
      indexing: { scip: false, lsp: false, validation: false, embeddings: false },
      providers: { embedding: provider },
    });

    expect(existsSync(dbPath)).toBe(false);
    expect(lore.runtime.started).toBe(false);
    expect(() => lore.openRead()).toThrow();
    const publication = await lore.index.build();
    expect(publication).toMatchObject({ kind: 'baseline', branch: 'main', generation: 1 });
    const read = lore.openRead({ embedder: provider });
    try {
      expect(read).not.toHaveProperty('db');
      expect(read.health.schema().status).toBe('current');
      expect(read.health.run(publication.runId)?.run.id).toBe(publication.runId);
      expect(read.catalog.files({ branch: 'main' })).toHaveLength(1);
      expect(read.catalog.file('source.ts', { branch: 'main', language: 'typescript' })).toBeDefined();
      expect(read.catalog.file('source.ts', { branch: 'main', language: 'python' })).toBeUndefined();
    } finally { read.close(); }
    await lore.close();
    expect(dispose).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('reports exact invocations under concurrent builds and no publication for unchanged refresh', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-publication-'));
  try {
    const file = join(root, 'source.ts');
    writeFileSync(file, 'export const value = 1;\n');
    const lore = createLore({
      dbPath: join(root, 'index.db'),
      workspace: { rootDir: root, branch: 'main' },
      indexing: { scip: false, lsp: false, validation: false },
    });
    const [first, second] = await Promise.all([lore.index.build(), lore.index.build()]);
    expect(first.runId).not.toBe(second.runId);
    expect(second.generation).toBe(first.generation + 1);
    expect(await lore.index.refresh()).toEqual({ changedPaths: [], publication: null });
    writeFileSync(file, 'export const value = 2;\n');
    const refresh = await lore.index.refresh();
    expect(refresh.changedPaths).toEqual([realpathSync(file)]);
    expect(refresh.publication).toMatchObject({ kind: 'overlay', generation: 0 });
    await lore.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('resolves workspace units and SCIP scope from the same repository configuration as indexing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-workspace-config-'));
  try {
    const nested = join(root, 'packages', 'nested');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(nested, 'package.json'), '{}');
    writeFileSync(join(nested, 'b.ts'), 'export const b = 2;\n');
    writeFileSync(join(root, '.lore.config'), JSON.stringify({ units: { exclude: ['packages/nested'] } }));
    const scope = { units: ['js-ts:.', 'js-ts:packages/nested'] };
    const lore = createLore({
      dbPath: join(root, 'index.db'),
      workspace: { rootDir: root, branch: 'main', scipScope: scope },
      indexing: { scip: false, lsp: false, validation: false, scipScope: scope },
    });
    try {
      const snapshot = await lore.workspace.snapshot();
      expect(snapshot.units.unitById.has('js-ts:packages/nested')).toBe(false);
      expect(snapshot.units.unitById.has('js-ts:.')).toBe(true);
      expect(snapshot.scipScope?.unitCounts).toEqual({ 'js-ts:.': 2 });
    } finally {
      await lore.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
