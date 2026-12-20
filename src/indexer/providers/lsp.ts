import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  CoverageRead, EdgeFact, EnrichmentFact, FileKey, LspProvider, ProviderBatch, ProviderDiagnostic, ProviderInput,
  SymbolDeclaration, SymbolKey, Target, WorkspaceFile,
} from '../../services/contracts.js';
import type { ProjectUnit } from '../../discovery/units.js';
import type { LoreLogger } from '../../logger.js';
import { getLogger } from '../../logger.js';
import type { CallHierarchyOutgoingCall } from '../../lsp/client.js';
import { LspEnrichmentCoordinator, type LspServerRunDiagnostic } from '../../lsp/enrichment.js';
import {
  DEFAULT_LSP_MAX_CONCURRENT_SERVERS, DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY,
  DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES, type EffectiveLspSettings,
} from '../../lsp/config.js';
import { collectFileExplicitExports, inferIsExported } from '../stages/export-detection.js';
import { extractPreprocessorMacros, getLanguageSupplementProvider } from '../stages/lsp-language-supplements.js';
import {
  findDuplicateSupplement, flattenDocumentSymbols, mapLspSymbolKind, normalizeSignature,
  planLspSupplementation, spanNeedsRepair, stableMatchSymbols, type BaselineSupplementationPlan,
  type ExistingSupplementSymbol, type IncomingSupplementSymbol,
} from './lsp-planning.js';
import { groupFilesByLspServer, lookupFileUnit, mapWithConcurrency, type LspServerFileGroup } from './lsp-pooling.js';
import type { LspEnrichmentTarget, LspExistingSymbol, LspStructuralReader } from './lsp-state.js';
import { definitionPath, stableKey } from './facts.js';

export { extractPreprocessorMacros, mapLspSymbolKind };

export interface LspProviderOptions {
  settings: EffectiveLspSettings | null;
  log?: LoreLogger;
  reader?: LspStructuralReader;
  coordinatorFactory?: (settings: EffectiveLspSettings, rootDir: string) => LspEnrichmentCoordinator;
}

export type LspProviderInput = ProviderInput & { reader?: LspStructuralReader; coverage?: CoverageRead };

interface WorkFile extends WorkspaceFile { scipSourced: boolean }
interface PreparedFile extends WorkFile { source: string; candidates: IncomingSupplementSymbol[] }
interface CallableWork { file: PreparedFile; candidate: IncomingSupplementSymbol; caller: SymbolKey }
interface KnownSymbol { key: SymbolKey; file: FileKey; name: string; kind: string; line: number; character: number;
  startLine: number; startCharacter: number | null }
type ExistingWithKey = ExistingSupplementSymbol & { key: SymbolKey };
interface Metrics {
  symbolsInserted: number; callRefsInserted: number; scipSpansUpdated: number; scipSymbolsSupplemented: number;
  duplicatesPrevented: number; ambiguousMatches: number; sourceMissing: number; fileRowsMissing: number;
  macroDiagnostics: Record<string, number>; fallbackFiles: WorkspaceFile[]; candidateCounts: Map<string, number>;
  fallbackEnrichmentFailed: boolean;
}
interface GroupResult { group: LspServerFileGroup<WorkFile>; metrics: Metrics }

const emptyReader = (input: ProviderInput): LspStructuralReader => {
  const files = new Map(input.files.map(file => [stableKey(file.key), file]));
  return {
    file: key => {
      const file = files.get(stableKey(key));
      return file ? { key, language: file.language, symbols: [] } : undefined;
    },
    targets: () => [],
    findCallee: () => undefined,
  };
};

/** Default process-backed LSP adapter. All interpretation emits facts and diagnostics, never database operations. */
export class DefaultLspProvider implements LspProvider {
  readonly id = 'lsp';
  private enrichmentCoordinator: LspEnrichmentCoordinator | null = null;

  constructor(private readonly options: LspProviderOptions) {}

  async extract(input: LspProviderInput & { mode: 'baseline' | 'overlay' }): Promise<ProviderBatch> {
    const settings = this.options.settings;
    if (!settings?.enabled) return {
      facts: {}, diagnostics: [{
        provider: 'lsp', indexer: 'lsp', status: 'disabled', attempted: false,
        ...(input.mode === 'overlay' && { files: input.files.length, message: 'LSP disabled; changed overlay snapshots may have no structural facts' }),
      }],
    };
    if (input.mode === 'baseline' && settings.supplementation.enabled === false) return {
      facts: {}, diagnostics: [{ provider: 'lsp', indexer: 'lsp', status: 'skipped', attempted: false,
        message: 'baseline LSP supplementation disabled; live overlays remain independent' }],
    };

    const reader = input.reader ?? this.options.reader ?? emptyReader(input);
    const supplementation = {
      maxFiles: positiveInteger(settings.supplementation.maxFiles, DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES),
      fileConcurrency: positiveInteger(settings.supplementation.fileConcurrency, DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY, 64),
      strict: settings.supplementation.strict,
    };
    const maxConcurrentServers = positiveInteger(settings.maxConcurrentServers, DEFAULT_LSP_MAX_CONCURRENT_SERVERS, 16);
    const { files, plan } = selectFiles({ ...input, files: input.files.map(absoluteFile) }, reader,
      supplementation, this.options.log ?? getLogger());
    if (files.length === 0) return {
      facts: {}, diagnostics: [{ provider: 'lsp', indexer: 'lsp', status: 'skipped', attempted: false,
        message: 'no files required LSP structural extraction or supplementation' }],
    };

    const coordinator = this.coordinator(input.workspace.rootDir);
    const fileToUnit = input.workspace.units.fileToUnit;
    const groups = groupFilesByLspServer(files, coordinator, fileToUnit);
    const facts: { symbols: SymbolDeclaration[]; edges: EdgeFact[]; enrichments: EnrichmentFact[] } = {
      symbols: [], edges: [], enrichments: [],
    };
    const enrichedFiles: FileKey[] = [];
    const known = new Map<string, KnownSymbol[]>();
    const addKnown = (file: WorkspaceFile, key: SymbolKey, name: string, kind: string, line: number, character: number,
      startLine: number, startCharacter: number | null): void => {
      const byFile = known.get(stableKey(file.key)) ?? [];
      byFile.push({ key, file: file.key, name, kind, line, character, startLine, startCharacter });
      known.set(stableKey(file.key), byFile);
    };
    const groupResults = await (async (): Promise<GroupResult[]> => {
      try {
        return await mapWithConcurrency(groups, maxConcurrentServers, async group => {
          const metrics = metricsForGroup();
          const unitOptions = group.unit ? { unitRoot: group.unit.absRootPath, unitKey: group.unit.id } : undefined;
          try {
            await coordinator.start(new Set(group.files.map(file => file.language)), unitOptions);
            const prepared = await mapWithConcurrency(group.files, supplementation.fileConcurrency, async file => {
              const source = input.sources.get(file.key)?.source;
              if (source === undefined) { metrics.sourceMissing++; return null; }
              if (!reader.file(file.key)) { metrics.fileRowsMissing++; return null; }
              const documentSymbols = await coordinator.documentSymbol(file.path, file.language, source, unitOptions);
              const supplement = getLanguageSupplementProvider(file.language)?.collect({
                filePath: file.path, language: file.language, source, documentSymbols, nextIndex: 0,
              });
              const generic = flattenDocumentSymbols(file.path, documentSymbols, supplement?.consumedDocumentSymbols);
              const supplemental = (supplement?.symbols ?? []).map((symbol, offset) => ({ ...symbol, index: generic.length + offset }));
              for (const [key, value] of Object.entries(supplement?.diagnostics ?? {})) {
                metrics.macroDiagnostics[key] = (metrics.macroDiagnostics[key] ?? 0) + value;
              }
              const candidates = [...generic, ...supplemental];
              metrics.candidateCounts.set(file.path, candidates.length);
              return { ...file, source, candidates };
            });
            const ready = prepared.filter((file): file is PreparedFile => file !== null);
            const callable: CallableWork[] = [];
            const localTargets = new Map<string, LspEnrichmentTarget[]>();
            const callOccurrences = new Map<string, number>();
            for (const file of ready) {
              const existing = reader.file(file.key)?.symbols ?? [];
              const result = interpretSymbols(file, existing, facts.symbols, metrics);
              callable.push(...result.callable);
              localTargets.set(stableKey(file.key), result.targets);
              for (const symbol of result.known) addKnown(file, symbol.key, symbol.name, symbol.kind,
                symbol.line, symbol.character, symbol.startLine, symbol.startCharacter);
            }
            const outgoing = await mapWithConcurrency(callable, supplementation.fileConcurrency, async work => ({
              work, calls: await coordinator.outgoingCalls(work.file.path, work.file.language, work.file.source, {
                line: work.candidate.selectionLine ?? work.candidate.range.startLine,
                character: work.candidate.selectionCharacter ?? work.candidate.range.startCharacter ?? 0,
              }, unitOptions),
            }));
            for (const { work, calls } of outgoing) {
              for (const call of calls) {
                metrics.callRefsInserted += outgoingEdges(
                  input, reader, known, call, work, facts.edges, localTargets, callOccurrences,
                );
              }
            }
            if (metrics.fallbackFiles.length > 0) {
              try {
                const enriched = await enrichFiles(input, reader, metrics.fallbackFiles, coordinator, localTargets);
                facts.enrichments.push(...enriched);
                enrichedFiles.push(...metrics.fallbackFiles.map(file => file.key));
                (this.options.log ?? getLogger()).indexing('lsp-extraction: fallback enrichment complete', {
                  filesEnriched: metrics.fallbackFiles.length, ...(group.unit && { unitKey: group.unit.id }),
                });
              } catch (error) {
                metrics.fallbackEnrichmentFailed = true;
                (this.options.log ?? getLogger()).indexing('lsp-extraction: fallback enrichment failed', {
                  error: String(error), ...(group.unit && { unitKey: group.unit.id }),
                });
              }
            }
          } finally {
            await coordinator.disposeUnitServer(group.language, group.unit?.absRootPath);
          }
          return { group, metrics };
        });
      } finally {
        await coordinator.dispose();
      }
    })();

    const totals = summarize(groupResults);
    (this.options.log ?? getLogger()).indexing('lsp-extraction: extraction complete', {
      ...totals, filesProcessed: files.length, fallbackFiles: totals.fallbackFiles, ...totals.macroDiagnostics,
    });
    return {
      facts, diagnostics: extractionDiagnostics(input.workspace.rootDir, coordinator, groupResults, files, plan, fileToUnit),
      ...(enrichedFiles.length > 0 && { enrichedFiles }),
    };
  }

  async enrich(input: LspProviderInput): Promise<ProviderBatch> {
    if (!this.options.settings?.enabled || input.run.layer === 'overlay' || input.files.length === 0
      || this.options.settings.supplementation.enabled === false) return { facts: {}, diagnostics: [] };
    const reader = input.reader ?? this.options.reader ?? emptyReader(input);
    const coordinator = this.enrichmentCoordinator ??= this.coordinator(input.workspace.rootDir);
    const fileToUnit = input.workspace.units.fileToUnit;
    const groups = groupFilesByLspServer(input.files.map(absoluteFile), coordinator, fileToUnit);
    const facts: EnrichmentFact[] = [];
    await mapWithConcurrency(groups, this.options.settings.maxConcurrentServers, async group => {
      const unitOptions = group.unit ? { unitRoot: group.unit.absRootPath, unitKey: group.unit.id } : undefined;
      try {
        await coordinator.start(new Set(group.files.map(file => file.language)), unitOptions);
        facts.push(...await enrichFiles(input, reader, group.files, coordinator));
      } finally {
        await coordinator.disposeUnitServer(group.language, group.unit?.absRootPath);
      }
    });
    return { facts: { enrichments: facts }, diagnostics: [] };
  }

  async dispose(): Promise<void> {
    if (this.enrichmentCoordinator) {
      const coordinator = this.enrichmentCoordinator;
      this.enrichmentCoordinator = null;
      await coordinator.dispose();
    }
  }

  private coordinator(root: string): LspEnrichmentCoordinator {
    return this.options.coordinatorFactory?.(this.options.settings!, root) ?? new LspEnrichmentCoordinator(this.options.settings!, root);
  }
}

function selectFiles(input: LspProviderInput, reader: LspStructuralReader, options: {
  maxFiles: number; fileConcurrency: number; strict: boolean;
}, log: LoreLogger): { files: WorkFile[]; plan: BaselineSupplementationPlan | null } {
  const unique = new Map(input.files.map(file => [file.path, file]));
  if (input.run.layer !== 'baseline') return {
    files: [...unique.values()].map(file => ({ ...file, scipSourced: false })), plan: null,
  };
  const state = new Map<string, NonNullable<ReturnType<LspStructuralReader['file']>>>();
  for (const file of unique.values()) {
    const value = reader.file(file.key);
    if (value) state.set(file.path, value);
  }

  const sourced = input.coverage?.sourcedFilesKnown ? new Set([...unique.values()]
    .filter(file => input.coverage!.sourcedFiles.has(file.path) || input.coverage!.sourcedFiles.has(file.key.path))
    .map(file => file.path)) : undefined;
  const plan = planLspSupplementation([...unique.values()], state, sourced, options, input.workspace.units.fileToUnit);
  log.indexing('lsp-extraction: baseline supplementation planned', {
    eligibleFiles: plan.eligibleFiles, selectedFiles: plan.files.length, skippedByCap: plan.skippedByCap,
    skippedScipFiles: plan.skippedScipFiles, unsourcedFiles: plan.unsourcedFiles, zeroSymbolFiles: plan.zeroSymbolFiles,
    degenerateSpanFiles: plan.degenerateSpanFiles, maxFiles: plan.options.maxFiles, fileConcurrency: plan.options.fileConcurrency,
    complete: plan.complete, strict: plan.options.strict,
  });
  if (!plan.complete) {
    const diagnostics = { eligibleFiles: plan.eligibleFiles, selectedFiles: plan.files.length,
      skippedByCap: plan.skippedByCap, maxFiles: plan.options.maxFiles };
    if (plan.options.strict) {
      log.error('lsp-extraction', 'baseline supplementation cap would make the index incomplete', diagnostics);
      throw new Error(`Baseline LSP supplementation requires ${plan.eligibleFiles} files, exceeding the strict maxFiles cap of ${plan.options.maxFiles}`);
    }
    log.warn('lsp-extraction', 'baseline supplementation is incomplete because maxFiles was reached', diagnostics);
  }
  return { files: plan.files.map(file => ({ ...unique.get(file.path)!, scipSourced: file.scipSourced })), plan };
}

function absoluteFile(file: WorkspaceFile): WorkspaceFile {
  return { ...file, path: file.absolutePath ?? file.path };
}

function interpretSymbols(
  file: PreparedFile, existing: readonly LspExistingSymbol[], facts: SymbolDeclaration[], metrics: Metrics,
): { callable: CallableWork[]; targets: LspEnrichmentTarget[]; known: KnownSymbol[] } {
  let nextHandle = 0;
  const handles = new Map<string, number>();
  const handle = (key: SymbolKey): number => {
    let id = handles.get(stableKey(key));
    if (id === undefined) { id = ++nextHandle; handles.set(stableKey(key), id); }
    return id;
  };
  const old = existing.map((symbol): ExistingWithKey => ({
    ...symbol, id: handle(symbol.key), parentId: symbol.parent ? handle(symbol.parent) : null,
  }));
  const matching = stableMatchSymbols(old, file.candidates);
  metrics.ambiguousMatches += matching.ambiguousIncoming.length;
  const mutable: ExistingWithKey[] = [...old];
  const existingById = new Map(old.map(symbol => [symbol.id, symbol]));
  const keysByHandle = new Map(old.map(symbol => [symbol.id, symbol.key]));
  const candidateKeys = new Map<number, SymbolKey>();
  const candidateIds = new Map<number, number>();
  const callable: CallableWork[] = [];
  const targets: LspEnrichmentTarget[] = [];
  const known: KnownSymbol[] = [];
  const lines = file.source.split('\n');
  const explicit = collectFileExplicitExports(file.language, file.source);
  for (const candidate of file.candidates) {
    const matchedId = matching.matches.get(candidate.index);
    if (matchedId !== undefined) {
      const matched = existingById.get(matchedId)!;
      candidateIds.set(candidate.index, matchedId);
      candidateKeys.set(candidate.index, matched.key);
      if (file.scipSourced) {
        const needsRepair = spanNeedsRepair({ kind: matched.kind, start_line: matched.range.startLine, end_line: matched.range.endLine });
        if (needsRepair) metrics.scipSpansUpdated++;
        facts.push({ key: matched.key, name: matched.name, kind: matched.kind, ...(!needsRepair ? {
          startLine: matched.range.startLine, endLine: matched.range.endLine,
        } : { startLine: candidate.range.startLine, endLine: candidate.range.endLine }),
          startCharacter: candidate.range.startCharacter, endCharacter: candidate.range.endCharacter,
          selectionLine: candidate.selectionLine, selectionCharacter: candidate.selectionCharacter,
        });
      }
      if (!file.scipSourced && candidate.documentSymbol && isCallable(candidate.kind)) {
        callable.push({ file, candidate, caller: matched.key });
      }
      targets.push({ key: matched.key, line: candidate.selectionLine ?? candidate.range.startLine,
        character: candidate.selectionCharacter ?? candidate.range.startCharacter ?? 0 });
      known.push({ key: matched.key, file: file.key, name: matched.name, kind: matched.kind,
        line: matched.selectionLine ?? matched.range.startLine, character: matched.selectionCharacter ?? matched.range.startCharacter ?? 0,
        startLine: matched.range.startLine, startCharacter: matched.range.startCharacter });
      continue;
    }
    const parentId = candidate.parentIndex === null ? null : candidateIds.get(candidate.parentIndex) ?? null;
    const duplicate = findDuplicateSupplement(candidate, parentId, mutable);
    if (duplicate) {
      candidateIds.set(candidate.index, duplicate.id);
      const duplicateKey = keysByHandle.get(duplicate.id);
      if (duplicateKey) {
        candidateKeys.set(candidate.index, duplicateKey);
        if (!file.scipSourced && candidate.documentSymbol && isCallable(candidate.kind)) {
          callable.push({ file, candidate, caller: duplicateKey });
        }
        known.push({ key: duplicateKey, file: file.key, name: duplicate.name, kind: duplicate.kind,
          line: duplicate.selectionLine ?? duplicate.range.startLine, character: duplicate.selectionCharacter ?? duplicate.range.startCharacter ?? 0,
          startLine: duplicate.range.startLine, startCharacter: duplicate.range.startCharacter });
      }
      metrics.duplicatesPrevented++;
      continue;
    }
    const parent = candidate.parentIndex === null ? undefined : candidateKeys.get(candidate.parentIndex);
    const parentNames = candidate.parentChain.map(value => value.slice(value.indexOf(':') + 1));
    const key: SymbolKey = { kind: 'provider', provider: 'lsp', file: file.key,
      id: buildSyntheticId(file.path, parentNames, candidate.name, candidate.documentSymbol?.kind ?? 0, {
        line: candidate.selectionLine ?? candidate.range.startLine,
        character: candidate.selectionCharacter ?? candidate.range.startCharacter ?? 0, signature: candidate.signature,
      }) };
    const id = handle(key);
    keysByHandle.set(id, key);
    const parentHandle = parent ? handle(parent) : null;
    const isExported = inferIsExported({
      language: file.language, name: candidate.name, kind: candidate.kind, parentSymbolId: parentHandle,
      sourceLine: lines[candidate.range.startLine] ?? (candidate.selectionLine !== null ? lines[candidate.selectionLine] : undefined) ?? '',
      signature: candidate.signature, filePath: file.path, explicitExports: explicit,
    });
    facts.push({ key, ...(parent && { parent }), name: candidate.name, kind: candidate.kind,
      startLine: candidate.range.startLine, startCharacter: candidate.range.startCharacter,
      endLine: candidate.range.endLine, endCharacter: candidate.range.endCharacter,
      selectionLine: candidate.selectionLine, selectionCharacter: candidate.selectionCharacter,
      signature: candidate.signature, docComment: candidate.docComment, resolvedTypeSignature: candidate.signature,
      definitionUri: pathToFileURL(file.path).toString(), definitionPath: file.path, isExported });
    candidateIds.set(candidate.index, id);
    candidateKeys.set(candidate.index, key);
    mutable.push({ ...candidate, id, parentId, key });
    metrics.symbolsInserted++;
    if (file.scipSourced) metrics.scipSymbolsSupplemented++;
    const line = candidate.selectionLine ?? candidate.range.startLine;
    const character = candidate.selectionCharacter ?? candidate.range.startCharacter ?? 0;
    targets.push({ key, line, character });
    known.push({ key, file: file.key, name: candidate.name, kind: candidate.kind, line, character,
      startLine: candidate.range.startLine, startCharacter: candidate.range.startCharacter });
    if (!file.scipSourced && candidate.documentSymbol && isCallable(candidate.kind)) callable.push({ file, candidate, caller: key });
  }
  if (!file.scipSourced) metrics.fallbackFiles.push(file);
  return { callable, targets, known };
}

function outgoingEdges(
  input: ProviderInput, reader: LspStructuralReader, known: ReadonlyMap<string, KnownSymbol[]>,
  call: CallHierarchyOutgoingCall, work: CallableWork, facts: EdgeFact[],
  targets: Map<string, LspEnrichmentTarget[]>,
  occurrences: Map<string, number>,
): number {
  const uri = call.to.uri;
  const calleePath = uri ? uriToFilePath(uri) : null;
  const position = { line: call.to.selectionRange.start.line, character: call.to.selectionRange.start.character };
  let target: SymbolKey | undefined;
  if (calleePath) {
    try {
      const key = { branch: input.run.branch, path: input.repoPath(calleePath) };
      target = reader.findCallee(key, call.to.name, mapLspSymbolKind(call.to.kind), position);
      if (!target) {
        const rows = (known.get(stableKey(key)) ?? []).filter(symbol => symbol.name === call.to.name
          && symbol.kind === mapLspSymbolKind(call.to.kind)
          && ((symbol.line === position.line && symbol.character === position.character)
            || (symbol.startLine === position.line && symbol.startCharacter === position.character)));
        if (rows.length === 1) target = rows[0]!.key;
      }
    } catch { /* external definitions are retained as names/URIs */ }
  }
  const external = Boolean(uri && !uri.startsWith('file://'))
    || (calleePath !== null && !isInside(input.workspace.rootDir, calleePath));
  const method = target ? 'lsp_definition' : external ? 'external_definition' : 'unresolved';
  const definition = calleePath ? definitionPath(calleePath, input.repoPath) : undefined;
  const edgeTarget: Target = target ? { kind: 'symbol', key: target } : external ? { kind: 'external', name: call.to.name }
    : { kind: 'name', name: call.to.name, ...(definition && { definition: { path: definition, position, ...(uri && { uri }) } }) };
  let inserted = 0;
  for (const from of call.fromRanges) {
    const position = { line: from.start.line, character: from.start.character };
    const occurrenceKey = stableKey([work.file.key, position.line, position.character]);
    const occurrence = occurrences.get(occurrenceKey) ?? 0;
    occurrences.set(occurrenceKey, occurrence + 1);
    const fileKey = stableKey(work.file.key);
    const fileTargets = targets.get(fileKey) ?? [];
    fileTargets.push({
      key: { file: work.file.key, kind: 'call', position, occurrence },
      line: position.line,
      character: position.character,
    });
    targets.set(fileKey, fileTargets);
    facts.push({ kind: 'call', file: work.file.key, source: work.caller, target: edgeTarget,
      data: { targetName: call.to.name, line: position.line, character: position.character, kind: 'direct', method,
        definitionUri: uri, definitionPath: calleePath, definitionLine: position.line, definitionCharacter: position.character } });
    inserted++;
  }
  return inserted;
}

/** Enrichment interpretation shared by extraction fallback and the baseline enrichment stage. */
async function enrichFiles(
  input: ProviderInput, reader: LspStructuralReader, files: readonly WorkspaceFile[],
  coordinator: LspEnrichmentCoordinator, extra?: ReadonlyMap<string, readonly LspEnrichmentTarget[]>,
): Promise<EnrichmentFact[]> {
  const facts: EnrichmentFact[] = [];
  for (let offset = 0; offset < files.length; offset += 3) {
    const batch = files.slice(offset, offset + 3);
    const results = await Promise.all(batch.map(async file => {
      const source = input.sources.get(file.key)?.source;
      if (source === undefined) return [];
      const targets = [...new Map([...reader.targets(file.key), ...(extra?.get(stableKey(file.key)) ?? [])]
        .map(target => [stableKey(target.key), target])).values()];
      if (targets.length === 0 || typeof coordinator.enrich !== 'function') return [];
      const unit = lookupFileUnit(input.workspace.units.fileToUnit, file.path);
      const metadata = await coordinator.enrich({
        filePath: file.path, language: file.language, source,
        targets: targets.map(target => ({ line: target.line, character: target.character })),
        ...(unit && { unitRoot: unit.absRootPath, unitKey: unit.id }),
      });
      return targets.flatMap((target, index): EnrichmentFact[] => {
        const value = metadata[index];
        if (!value) return [];
        const definition = value.definitionPath ? definitionPath(value.definitionPath, input.repoPath) : undefined;
        return [{ key: target.key, data: {
          resolvedTypeSignature: value.resolvedTypeSignature, resolvedReturnType: value.resolvedReturnType,
          definition: { ...(value.definitionUri && { uri: value.definitionUri }), ...(definition && { path: definition }),
            ...(value.definitionLine !== null && value.definitionCharacter !== null && {
              position: { line: value.definitionLine, character: value.definitionCharacter },
            }) },
        } }];
      });
    }));
    facts.push(...results.flat());
  }
  return facts;
}

function extractionDiagnostics(
  root: string, coordinator: LspEnrichmentCoordinator, groups: readonly GroupResult[], files: readonly WorkFile[],
  plan: BaselineSupplementationPlan | null, fileToUnit: ReadonlyMap<string, ProjectUnit>,
): ProviderDiagnostic[] {
  const diagnostics: ProviderDiagnostic[] = [];
  const byKey = new Map<string, LspServerRunDiagnostic>();
  for (const diagnostic of coordinator.getDiagnostics()) {
    const unitRoot = diagnostic.unitRoot ? path.resolve(root, diagnostic.unitRoot) : undefined;
    byKey.set(coordinator.getServerGroupKey(diagnostic.language, unitRoot), diagnostic);
  }
  for (const { group, metrics } of groups) {
    const diagnostic = byKey.get(group.key);
    if (!diagnostic) continue;
    const fallback = group.files.filter(file => !file.scipSourced);
    const empty = group.files.filter(file => (metrics.candidateCounts.get(file.path) ?? 0) === 0);
    const symbolLess = fallback.filter(file => (metrics.candidateCounts.get(file.path) ?? 0) === 0);
    const skipped = plan?.skippedFiles.filter(file =>
      coordinator.getServerGroupKey(file.language, lookupFileUnit(fileToUnit, file.path)?.absRootPath) === group.key).length ?? 0;
    const degraded = skipped > 0 || metrics.sourceMissing > 0 || metrics.fileRowsMissing > 0
      || metrics.ambiguousMatches > 0 || (metrics.fallbackEnrichmentFailed && fallback.length > 0);
    diagnostics.push({
      provider: 'lsp', indexer: diagnostic.command, languages: [...new Set(group.files.map(file => file.language))].sort(),
      status: diagnostic.status === 'succeeded' && (empty.length > 0 || degraded) ? 'degraded' : diagnostic.status,
      attempted: diagnostic.attempted, fallback: fallback.length > 0, files: group.files.length,
      symbols: sumPaths(metrics.candidateCounts, group.files), message: diagnostic.message,
      ...(diagnostic.unitKey !== null && { unitKey: diagnostic.unitKey }),
      ...(diagnostic.unitRoot !== null && { unitRoot: diagnostic.unitRoot }),
      ...((diagnostic.unitKey === null || diagnostic.unitKey === undefined) && group.unit && { unitKey: group.unit.id }),
      ...((diagnostic.unitRoot === null || diagnostic.unitRoot === undefined) && group.unit && { unitRoot: group.unit.rootPath }),
      details: { fallbackFiles: fallback.length, emptyStructuralResultFiles: empty.length, symbolLessFallbackFiles: symbolLess.length,
        symbolsInserted: metrics.symbolsInserted, callRefsInserted: metrics.callRefsInserted, scipSpansUpdated: metrics.scipSpansUpdated,
        positionEncoding: 'utf16', supplementation: { eligibleFiles: plan?.eligibleFiles ?? files.length,
          selectedFiles: plan?.files.length ?? files.length, skippedByCap: plan?.skippedByCap ?? 0, skippedByCapForGroup: skipped,
          complete: plan?.complete ?? true, sourceMissing: metrics.sourceMissing, fileRowsMissing: metrics.fileRowsMissing,
          ambiguousMatches: metrics.ambiguousMatches, fallbackEnrichmentFailed: metrics.fallbackEnrichmentFailed && fallback.length > 0,
          macroDiagnostics: metrics.macroDiagnostics } },
    });
  }
  if (plan && plan.skippedByCap > 0) diagnostics.push({
    provider: 'lsp', indexer: 'lsp-supplementation-cap', languages: [...new Set(plan.skippedFiles.map(file => file.language))],
    status: 'degraded', attempted: false, fallback: true, files: plan.skippedByCap,
    message: 'baseline supplementation file cap omitted required files',
    details: { supplementation: { eligibleFiles: plan.eligibleFiles, selectedFiles: plan.files.length,
      skippedByCap: plan.skippedByCap, complete: false, skippedPaths: plan.skippedFiles.map(file => file.path) } },
  });
  return diagnostics;
}

function metricsForGroup(): Metrics {
  return { symbolsInserted: 0, callRefsInserted: 0, scipSpansUpdated: 0, scipSymbolsSupplemented: 0,
    duplicatesPrevented: 0, ambiguousMatches: 0, sourceMissing: 0, fileRowsMissing: 0, macroDiagnostics: {},
    fallbackFiles: [], candidateCounts: new Map(), fallbackEnrichmentFailed: false };
}

function summarize(groups: readonly GroupResult[]) {
  const totals = { symbolsInserted: 0, callRefsInserted: 0, scipSpansUpdated: 0, scipSymbolsSupplemented: 0,
    duplicatesPrevented: 0, ambiguousMatches: 0, sourceMissing: 0, fileRowsMissing: 0, fallbackFiles: 0,
    macroDiagnostics: {} as Record<string, number> };
  for (const { metrics } of groups) {
    for (const key of ['symbolsInserted', 'callRefsInserted', 'scipSpansUpdated', 'scipSymbolsSupplemented',
      'duplicatesPrevented', 'ambiguousMatches', 'sourceMissing', 'fileRowsMissing'] as const) totals[key] += metrics[key];
    totals.fallbackFiles += metrics.fallbackFiles.length;
    for (const [key, value] of Object.entries(metrics.macroDiagnostics)) totals.macroDiagnostics[key] = (totals.macroDiagnostics[key] ?? 0) + value;
  }
  return totals;
}

function sumPaths(counts: ReadonlyMap<string, number>, files: ReadonlyArray<{ path: string }>): number {
  return files.reduce((total, file) => total + (counts.get(file.path) ?? 0), 0);
}

function positiveInteger(value: number | undefined, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(Math.floor(value), maximum);
}

function isCallable(kind: string): boolean { return kind === 'function' || kind === 'method' || kind === 'constructor'; }

function uriToFilePath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try { return fileURLToPath(uri); } catch { return null; }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

/** Deterministic synthetic symbol ID, with optional overload discriminator. */
export function buildSyntheticId(filePath: string, parentChain: string[], name: string, kind: number,
  discriminator?: { line: number; character: number; signature?: string | null }): string {
  const prefix = parentChain.length > 0 ? `${parentChain.join('.')}.` : '';
  const suffix = discriminator ? `@${discriminator.line}:${discriminator.character}:${encodeURIComponent(normalizeSignature(discriminator.signature))}` : '';
  return `lsp:${filePath}/${prefix}${name}(${kind})${suffix}`;
}
