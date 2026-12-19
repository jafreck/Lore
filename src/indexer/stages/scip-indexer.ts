/** SCIP baseline stage: adapts legacy context to typed workspace, source and fact ports. */
import { walkFiles } from '../../discovery/walker.js';
import { discoverProjectUnits, persistProjectUnits } from '../../discovery/units.js';
import type { ScipProvider } from '../../services/contracts.js';
import type { PipelineContext, PipelineStage } from '../pipeline.js';
import { getIndexRun, setIndexUnits } from '../run-state.js';
import { DefaultScipProvider, type ScipProviderBatch } from '../providers/scip.js';
import { IndexWriter } from '../fact-writer.js';
import {
  applyLegacyProviderBatch, legacyAbsolutePath, legacyFactStore, legacyProviderInput, legacyStageContext,
} from './lsp-helpers.js';

export class ScipIndexerStage implements PipelineStage {
  readonly name = 'scip-indexer';
  readonly reads = ['workspace', 'sources'];
  readonly writes = ['files', 'symbols', 'edges', 'imports', 'coverage', 'units'];

  constructor(private readonly provider?: ScipProvider) {}

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    const provider = this.provider ?? context.providers?.scip;
    const stage = legacyStageContext(context);
    if (context.run.kind === 'overlay') {
      if (context.scip?.enabled || provider) stage.provenance.record({
        provider: 'scip', indexer: 'scip', status: 'skipped', attempted: false,
        message: 'SCIP runs only for baseline indexing',
      });
      else stage.provenance.record({ provider: 'scip', indexer: 'scip', status: 'disabled', attempted: false });
      return;
    }
    if (!provider && !context.scip?.enabled) {
      stage.provenance.record({ provider: 'scip', indexer: 'scip', status: 'disabled', attempted: false });
      return;
    }

    const rootDir = context.walkerConfig.rootDir;
    const scope = getIndexRun(context).scope;
    const selected: Array<{ path: string; language: string }> = scope.selectedFiles
      ? [...scope.selectedFiles] : await walkFiles(context.walkerConfig);
    if (!scope.units) setIndexUnits(context, discoverProjectUnits(rootDir, selected, { config: context.unitsConfig }));
    if (!scope.unitRowIds && scope.units!.units.length > 0) {
      setIndexUnits(context, scope.units!, persistProjectUnits(context.db, context.run.branch, context.run.generation, scope.units!.units));
    }
    legacyFactStore(context, () => new IndexWriter(context.db, context.run.kind, context.run.generation));
    const input = legacyProviderInput(context, selected);
    const adapter = provider ?? new DefaultScipProvider({
      settings: context.scip, responseFileLimits: context.responseFileLimits, log: context.log,
    });
    const batch = await adapter.baseline({ ...input, ...(context.scipScope && { scope: context.scipScope }) }) as ScipProviderBatch;
    const sourcedFiles = batch.sourcedFiles ?? batch.facts.files?.map(file => file.file);
    applyLegacyProviderBatch(context, { ...batch, ...(sourcedFiles && { sourcedFiles }) });
    for (const [key, value] of Object.entries(batch.metadata ?? {})) {
      if (key === 'scip_c_cpp_reproducibility') stage.provenance.metadata(key, value);
    }
    if (batch.compilationDatabases?.size) {
      const byUnit = context.compilationDatabasesByUnit ??= new Map();
      for (const [unit, entry] of batch.compilationDatabases) byUnit.set(unit, entry);
    }
    for (const key of sourcedFiles ?? []) {
      const file = legacyAbsolutePath(rootDir, key);
      if (!scope.files.some(entry => entry.path === file)) {
        const language = input.files.find(entry => entry.absolutePath === file)?.language
          ?? batch.facts.files?.find(entry => entry.file.path === key.path)?.language;
        if (language) scope.files.push({ path: file, language });
      }
    }
  }

  async dispose(): Promise<void> {}
}

export {
  buildContainmentIndex, buildInternalPrefixes, buildSymbolDefinitionMap, findContainingSymbol, isExternalSymbol,
  resolveScipReferenceTarget, SymbolSpanIndex, type ScipReferenceCandidate, type SymbolSpan,
} from './scip-helpers/references.js';
export {
  inferKindFromScipSymbol as _inferKindFromScipSymbol, classifyScipReference as _classifyScipReference,
  extractNameFromScipSymbol as _extractNameFromScipSymbol, extractParentTypeSymbol as _extractParentTypeSymbol,
  extractMethodDescriptor as _extractMethodDescriptor, extractParentScipSymbol as _extractParentScipSymbol,
} from './scip-helpers/symbol-kinds.js';
export { inferLoreLanguage as _inferLoreLanguage } from './scip-helpers/language.js';
