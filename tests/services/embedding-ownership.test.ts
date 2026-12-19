import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LazyEmbeddingProvider } from '../../src/embeddings/embedder.js';
import { createLore } from '../../src/index.js';
import { LoreRuntime } from '../../src/runtime.js';

it('shares the composition-owned auto embedder across indexing and runtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-shared-embedding-'));
  const initialized = new Set<LazyEmbeddingProvider>();
  const init = vi.spyOn(LazyEmbeddingProvider.prototype, 'init').mockImplementation(function (this: LazyEmbeddingProvider) {
    initialized.add(this);
    return Promise.resolve();
  });
  const dims = vi.spyOn(LazyEmbeddingProvider.prototype, 'dims', 'get').mockReturnValue(2);
  const embed = vi.spyOn(LazyEmbeddingProvider.prototype, 'embed').mockResolvedValue([[1, 0]]);
  const dispose = vi.spyOn(LazyEmbeddingProvider.prototype, 'dispose').mockResolvedValue();
  try {
    writeFileSync(join(root, 'app.ts'), 'export function custom() {}\n');
    const lore = createLore({
      dbPath: join(root, 'index.db'), workspace: { rootDir: root, branch: 'main' },
      indexing: { scip: false, lsp: false, validation: false, embeddings: true, embeddingModel: 'fixture' },
      providers: { scip: { id: 'fixture', baseline: async input => {
        const file = input.files[0]!;
        return { facts: {
          files: [{ file: file.key, language: file.language, source: 'export function custom() {}\n' }],
          symbols: [{ key: { kind: 'provider', provider: 'fixture', id: 'custom', file: file.key },
            name: 'custom', kind: 'function', startLine: 0, endLine: 0 }],
        }, diagnostics: [], sourcedFiles: [file.key] };
      } } },
    });
    await lore.index.build();
    expect(init).toHaveBeenCalledOnce();
    const runtime = lore.runtime;
    if (!(runtime instanceof LoreRuntime)) throw new Error('expected concrete runtime');
    await runtime.start();
    expect(runtime.embedder?.modelName).toBe('fixture');
    expect(runtime.embedder).toBeDefined();
    await runtime.embedder!.init();
    expect(init).toHaveBeenCalledTimes(2);
    expect(initialized.size).toBe(1);
    await runtime.shutdown();
    expect(dispose).not.toHaveBeenCalled();
    await lore.index.rebuild();
    expect(dispose).not.toHaveBeenCalled();
    await lore.close();
    expect(dispose).toHaveBeenCalledOnce();
  } finally {
    init.mockRestore(); dims.mockRestore(); embed.mockRestore(); dispose.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
