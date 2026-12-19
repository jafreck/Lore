/** LSP structural extraction stage; legacy facts and source state are adapted at this boundary. */
import type { LspProvider } from '../../services/contracts.js';
import type { PipelineContext, PipelineStage } from '../pipeline.js';
import { DefaultLspProvider, type LspProviderInput } from '../providers/lsp.js';
import { IndexWriter } from '../fact-writer.js';
import {
  applyLegacyProviderBatch, legacyFactStore, legacyProviderInput, legacyStructuralReader,
} from './lsp-helpers.js';

export { buildSyntheticId, extractPreprocessorMacros, mapLspSymbolKind } from '../providers/lsp.js';

export class LspExtractionStage implements PipelineStage {
  readonly name = 'lsp-extraction';
  readonly reads = ['files', 'coverage', 'units', 'sources'];
  readonly writes = ['symbols', 'edges', 'enrichment', 'coverage'];

  constructor(private readonly provider?: LspProvider) {}

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    const provider = this.provider ?? context.providers?.lsp;
    if (!provider && !context.lsp?.enabled) {
      if (context.runId || context.stagePorts?.provenance) {
        applyLegacyProviderBatch(context, { facts: {}, diagnostics: [{
          provider: 'lsp', indexer: 'lsp', status: 'disabled', attempted: false,
          ...(context.run.kind === 'overlay' && { files: context.run.scope.files.length,
            message: 'LSP disabled; changed overlay snapshots may have no structural facts' }),
        }] });
      }
      return;
    }
    if (!provider && context.run.kind === 'baseline' && context.lsp?.supplementation.enabled === false) {
      if (context.runId || context.stagePorts?.provenance) applyLegacyProviderBatch(context, { facts: {}, diagnostics: [{
        provider: 'lsp', indexer: 'lsp', status: 'skipped', attempted: false,
        message: 'baseline LSP supplementation disabled; live overlays remain independent',
      }] });
      return;
    }
    legacyFactStore(context, () => new IndexWriter(context.db, context.run.kind, context.run.generation));
    const input: LspProviderInput = {
      ...legacyProviderInput(context), reader: context.stagePorts?.lspReader ?? legacyStructuralReader(context),
      coverage: context.run.coverage,
    };
    const adapter = provider ?? new DefaultLspProvider({ settings: context.lsp, log: context.log });
    const batch = await adapter.extract({ ...input, mode: context.run.kind });
    applyLegacyProviderBatch(context, batch);
  }

  async dispose(): Promise<void> {}
}
