import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLore } from '../../src/index.js';
import type { EmbeddingProvider } from '../../src/embeddings/embedder.js';

it('injects the same index service and borrowed provider into the lazy runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-runtime-service-'));
  try {
    const file = join(root, 'source.ts');
    writeFileSync(file, 'export const value = 1;\n');
    const stop = vi.fn();
    const source = {
      start: vi.fn(), stop,
      onChanges: undefined as ((paths: string[]) => void | Promise<void>) | undefined,
    };
    const dispose = vi.fn(async () => {});
    const embedder: EmbeddingProvider = {
      modelName: 'borrowed', dims: 2, init: async () => {}, dispose,
      embed: async () => [[1, 0]],
    };
    const lore = createLore({
      dbPath: join(root, 'index.db'),
      workspace: { rootDir: root, branch: 'main' },
      indexing: { scip: false, lsp: false, validation: false, embeddings: false },
      providers: { embedding: embedder },
      runtime: { refreshMode: 'watch', changeSource: source },
    });
    expect(source.start).not.toHaveBeenCalled();
    await lore.runtime.start();
    expect(source.start).toHaveBeenCalledOnce();
    writeFileSync(file, 'export const value = 2;\n');
    await source.onChanges?.([file]);
    const read = lore.openRead();
    try {
      expect(read.health.freshness({ branch: 'main' }).dirtyFiles).toBe(1);
    } finally { read.close(); }
    await lore.close();
    expect(stop).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
