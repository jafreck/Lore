import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLore } from '../../src/index.js';
import type { IndexStage, LspProvider, ProviderBatch, ProviderInput, ScipProvider } from '../../src/services/contracts.js';

it('composes host providers and custom stages with the default indexing core', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-providers-'));
  try {
    const source = 'export function custom() {}\n';
    writeFileSync(join(root, 'app.ts'), source);
    const scip: ScipProvider = {
      id: 'custom-scip',
      baseline: vi.fn(async (input: ProviderInput): Promise<ProviderBatch> => {
        const file = input.files[0]!;
        return {
          facts: {
            files: [{ file: file.key, language: file.language, source }],
            symbols: [{
              key: { kind: 'provider', provider: 'custom-scip', id: 'custom', file: file.key },
              name: 'custom', kind: 'function', startLine: 0, endLine: 0,
            }],
          },
          diagnostics: [{ provider: 'custom-scip', indexer: 'fixture', status: 'succeeded', attempted: true }],
          coveredLanguages: ['typescript'],
        };
      }),
    };
    const lsp: LspProvider = {
      id: 'custom-lsp',
      extract: vi.fn(async () => ({ facts: {}, diagnostics: [] })),
      enrich: vi.fn(async () => ({ facts: {}, diagnostics: [] })),
    };
    const custom: IndexStage = { name: 'custom-stage', writes: ['custom'], execute: vi.fn(async (..._args: [Parameters<IndexStage['execute']>[0]]) => {}) };
    const lore = createLore({
      dbPath: join(root, 'index.db'), workspace: { rootDir: root, branch: 'main' },
      indexing: { scip: false, lsp: false, validation: false, plan: { entries: [custom] } },
      providers: { scip, lsp },
    });
    const publication = await lore.index.build();
    expect(publication.status).toBe('succeeded');
    expect(scip.baseline).toHaveBeenCalledOnce();
    expect(lsp.extract).toHaveBeenCalledOnce();
    expect(custom.execute).toHaveBeenCalledOnce();
    await lore.index.rebuild();
    expect(custom.execute).toHaveBeenLastCalledWith(expect.objectContaining({
      run: expect.objectContaining({ mode: 'rebuild' }),
    }));
    const read = lore.openRead();
    try {
      expect(read.catalog.symbol({ name: 'custom', branch: 'main' }).name).toBe('custom');
    } finally { read.close(); }
    await lore.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
