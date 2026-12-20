/** Baseline LSP enrichment stage; process pooling and interpretation live in the provider. */
import * as fs from 'node:fs';
import type { PipelineContext, PipelineStage } from '../pipeline.js';
import type { LspProvider } from '../../services/contracts.js';
import { getIndexRun } from '../run-state.js';
import { DefaultLspProvider } from '../providers/lsp.js';
import {
  applyLegacyProviderBatch, legacyProviderInput, stageStructuralReader,
} from './lsp-helpers.js';

export class LspEnrichmentStage implements PipelineStage {
  readonly name = 'lsp-enrichment';
  readonly reads = ['files', 'symbols', 'edges', 'coverage', 'sources'];
  readonly writes = ['enrichment'];

  private ownedProvider: DefaultLspProvider | null = null;

  constructor(private readonly provider?: LspProvider) {}

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    const provider = this.provider ?? context.providers?.lsp;
    if ((!provider && !context.lsp?.enabled) || context.run.scope.files.length === 0 || context.run.kind === 'overlay'
      || (!provider && context.lsp?.supplementation.enabled === false)) {
      context.sourceCache.clear();
      return;
    }
    const coverage = getIndexRun(context).coverage;
    const files = context.run.scope.files.filter(file => {
      if (coverage.enrichedFiles.has(file.path)) return false;
      if (coverage.sourcedFilesKnown) return !coverage.sourcedFiles.has(file.path);
      return !coverage.coveredLanguages.has(file.language);
    });
    if (files.length === 0) {
      context.sourceCache.clear();
      return;
    }
    await preCacheFiles(files, context.sourceCache);
    const input = {
      ...legacyProviderInput(context, files),
      reader: stageStructuralReader(context),
    };
    if (provider) {
      applyLegacyProviderBatch(context, await provider.enrich(input));
    } else {
      const adapter = this.ownedProvider ??= new DefaultLspProvider({ settings: context.lsp, log: context.log });
      applyLegacyProviderBatch(context, await adapter.enrich(input));
    }
    context.sourceCache.clear();
  }

  async dispose(): Promise<void> {
    if (this.ownedProvider) {
      const provider = this.ownedProvider;
      this.ownedProvider = null;
      await provider.dispose();
    }
  }
}

async function preCacheFiles(files: readonly { path: string }[], cache: Map<string, string> | undefined): Promise<void> {
  if (!cache) return;
  const uncached = files.filter(file => !cache.has(file.path));
  for (let offset = 0; offset < uncached.length; offset += 50) {
    const results = await Promise.allSettled(uncached.slice(offset, offset + 50).map(async file => ({
      path: file.path, source: await fs.promises.readFile(file.path, 'utf8'),
    })));
    for (const result of results) if (result.status === 'fulfilled') cache.set(result.value.path, result.value.source);
  }
}
