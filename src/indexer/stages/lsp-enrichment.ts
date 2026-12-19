/** Baseline LSP enrichment stage; process pooling and interpretation live in the provider. */
import * as fs from 'node:fs';
import type { PipelineContext, PipelineStage } from '../pipeline.js';
import type { ProjectUnit } from '../../discovery/units.js';
import type { LspProvider } from '../../services/contracts.js';
import type { LspEnrichmentCoordinator } from '../../lsp/enrichment.js';
import { getIndexRun } from '../run-state.js';
import { DefaultLspProvider, enrichFiles } from '../providers/lsp.js';
import {
  applyLegacyProviderBatch, legacyFactStore, legacyProviderInput, legacyStructuralReader, legacyWorkspaceFile,
} from './lsp-helpers.js';
import type { ProviderInput } from '../../services/contracts.js';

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
      reader: context.stagePorts?.lspReader ?? legacyStructuralReader(context),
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

/** Legacy compatibility entry for callers that already own a coordinator. */
export async function enrichProjectRefs(
  db: PipelineContext['db'], branch: string, files: Array<{ path: string; language: string }>,
  coordinator: LspEnrichmentCoordinator, sourceCache?: Map<string, string>,
  fileToUnit?: ReadonlyMap<string, ProjectUnit>,
): Promise<void> {
  if (files.length === 0) return;
  const root = files[0]!.path.slice(0, files[0]!.path.lastIndexOf('/')) || '/';
  const context = {
    db, run: { kind: 'baseline', branch, generation: 1, scope: { files, ...(fileToUnit && {
      units: { units: [...new Set(fileToUnit.values())], fileToUnit, unitById: new Map([...new Set(fileToUnit.values())].map(unit => [unit.id, unit])) },
    }) } },
    walkerConfig: { rootDir: root }, sourceCache, log: { indexing() {}, warn() {}, error() {} },
  } as unknown as PipelineContext;
  const input: ProviderInput = legacyProviderInput(context, files);
  const facts = await enrichFiles(input, legacyStructuralReader(context, branch),
    files.map(file => legacyWorkspaceFile(context, file)), coordinator);
  if (facts.length > 0) legacyFactStore(context).apply({ enrichments: facts });
}
