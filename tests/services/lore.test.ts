import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
      expect(read.catalog.files({ branch: 'main' })).toHaveLength(1);
    } finally { read.close(); }
    await lore.close();
    expect(dispose).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
