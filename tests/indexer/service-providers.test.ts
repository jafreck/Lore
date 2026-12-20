import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLore } from '../../src/index.js';
import type { IndexStage, LspProvider, ProviderBatch, ProviderInput, ScipProvider, StageContext } from '../../src/services/contracts.js';
import { DEFAULT_STAGE_ORDER } from '../../src/indexer/pipeline.js';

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
    const observed: Array<{ files: string[]; units: boolean; stale: boolean }> = [];
    const custom: IndexStage = { name: 'custom-stage', writes: ['custom'], execute: vi.fn(async (...args: [StageContext]) => {
      const [context] = args;
      observed.push({ files: context.scope.files.map(file => file.key.path), units: context.scope.units !== undefined,
        stale: context.delta?.staleSymbols.some(key => key.kind === 'local' && key.name === 'custom') ?? false });
    }) };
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
    expect(observed[0]).toEqual({ files: ['app.ts'], units: true, stale: false });
    await lore.index.rebuild();
    expect(custom.execute).toHaveBeenLastCalledWith(expect.objectContaining({
      run: expect.objectContaining({ mode: 'rebuild' }),
    }));
    const read = lore.openRead();
    try {
      expect(read.catalog.symbol({ name: 'custom', branch: 'main' }).name).toBe('custom');
    } finally { read.close(); }
    writeFileSync(join(root, 'app.ts'), 'export function changed() {}\n');
    await lore.index.update([join(root, 'app.ts')]);
    expect(observed.at(-1)).toEqual({ files: ['app.ts'], units: true, stale: true });
    await lore.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('preserves core order when a custom plan replaces every default stage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-plan-'));
  try {
    const stage = (name: string): IndexStage => ({ name, execute: async () => {} });
    const entries = DEFAULT_STAGE_ORDER.flatMap(entry => typeof entry === 'string' ? [stage(entry)] : [entry.map(stage)]);
    const lore = createLore({ dbPath: join(root, 'index.db'), workspace: { rootDir: root, branch: 'main' },
      indexing: { scip: false, lsp: false, validation: false, plan: { entries: [entries[1]!, entries[0]!, ...entries.slice(2)] } } });
    await expect(lore.index.build()).rejects.toThrow('must preserve the default order');
    await lore.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('rejects duplicate core overrides in a partial custom plan', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-duplicate-plan-'));
  try {
    const stage = (name: string): IndexStage => ({ name, execute: async () => {} });
    const lore = createLore({ dbPath: join(root, 'index.db'), workspace: { rootDir: root, branch: 'main' },
      indexing: { scip: false, lsp: false, validation: false, plan: { entries: [stage('file-discovery'), stage('file-discovery')] } } });
    await expect(lore.index.build()).rejects.toThrow('Duplicate pipeline stage: file-discovery');
    await lore.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('rejects partial plans that mix core replacements with additional stages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lore-service-mixed-plan-'));
  try {
    const stage = (name: string): IndexStage => ({ name, execute: async () => {} });
    const lore = createLore({ dbPath: join(root, 'index.db'), workspace: { rootDir: root, branch: 'main' },
      indexing: { scip: false, lsp: false, validation: false,
        plan: { entries: [[stage('file-discovery'), stage('custom-before-files')]] } } });
    await expect(lore.index.build()).rejects.toThrow('cannot group core replacements with additional stages');
    await lore.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
