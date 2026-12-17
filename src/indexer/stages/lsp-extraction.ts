/**
 * @module indexer/stages/lsp-extraction
 *
 * Pipeline stage: LSP-driven extraction for files not structurally covered by
 * SCIP, plus overlay (incremental) updates.
 *
 * For each planned baseline file or changed overlay file, uses one LSP
 * coordinator for the stage pass to:
 * 1. Discover symbols via `textDocument/documentSymbol`
 * 2. Extract call graph via `callHierarchy/outgoingCalls`
 * 3. Resolve type signatures via `textDocument/hover`
 * 4. Resolve cross-file definitions via `textDocument/definition`
 * 5. Enrich symbols + refs with hover/definition metadata (merged
 *    from `LspEnrichmentStage` for overlay mode)
 *
 * ## Symbol Identity
 *
 * Reconciliation uses stable one-to-one matching over source path, exact
 * selection position, kind, persisted parent chain, range, and signature.
 * Authoritative SCIP multiline spans are never replaced by LSP ranges.
 */

import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PipelineContext, PipelineStage } from '../pipeline.js';
import type { Database } from '../../db/schema.js';
import type { ProjectUnit } from '../../discovery/units.js';
import { recordIndexerRun } from '../../db/index-runs.js';
import {
  LspEnrichmentCoordinator,
  type LspServerRunDiagnostic,
} from '../../lsp/enrichment.js';
import { enrichProjectRefs } from './lsp-enrichment.js';
import type { CallHierarchyOutgoingCall } from '../../lsp/client.js';
import { extractReturnType } from '../../enrichment-types.js';
import {
  DEFAULT_LSP_MAX_CONCURRENT_SERVERS,
  DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY,
  DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES,
} from '../../lsp/config.js';
import {
  groupFilesByLspServer,
  lookupFileUnit,
  mapWithConcurrency,
  type LspServerFileGroup,
} from './lsp-helpers.js';
import {
  findDuplicateSupplement,
  flattenDocumentSymbols,
  mapLspSymbolKind,
  normalizeSignature,
  planBaselineLspSupplementation,
  spanNeedsRepair,
  stableMatchSymbols,
  type BaselineSupplementationPlan,
  type ExistingSupplementSymbol,
  type IncomingSupplementSymbol,
} from './lsp-supplementation.js';
import {
  extractPreprocessorMacros,
  getLanguageSupplementProvider,
} from './lsp-language-supplements.js';
import {
  collectFileExplicitExports,
  inferIsExported,
} from './export-detection.js';

export { mapLspSymbolKind, extractPreprocessorMacros };

// ─── Synthetic symbol ID construction ─────────────────────────────────────────

/**
 * Build a deterministic synthetic symbol ID from a DocumentSymbol hierarchy.
 *
 * Format: `lsp:<file_path>/<parent_chain>.<name>(<kind>)`
 *
 * The parent chain distinguishes nested symbols. Pass a source discriminator
 * when same-kind overloads are possible.
 */
export function buildSyntheticId(
  filePath: string,
  parentChain: string[],
  name: string,
  kind: number,
  discriminator?: { line: number; character: number; signature?: string | null },
): string {
  const prefix = parentChain.length > 0
    ? parentChain.join('.') + '.'
    : '';
  const suffix = discriminator
    ? `@${discriminator.line}:${discriminator.character}:${encodeURIComponent(normalizeSignature(discriminator.signature))}`
    : '';
  return `lsp:${filePath}/${prefix}${name}(${kind})${suffix}`;
}

// ─── Stage implementation ────────────────────────────────────────────────────

export class LspExtractionStage implements PipelineStage {
  readonly name = 'lsp-extraction';

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    const lspSettings = context.lsp;
    if (!lspSettings?.enabled) {
      if (context.runId) {
        recordIndexerRun(context.db, {
          runId: context.runId,
          provider: 'lsp',
          indexer: 'lsp',
          status: 'disabled',
          attempted: false,
          ...(context.layer === 'overlay' && {
            files: context.files.length,
            message: 'LSP disabled; changed overlay snapshots may have no structural facts',
          }),
        });
      }
      return;
    }
    if (context.layer === 'baseline' && lspSettings.supplementation.enabled === false) {
      if (context.runId) {
        recordIndexerRun(context.db, {
          runId: context.runId,
          provider: 'lsp',
          indexer: 'lsp',
          status: 'skipped',
          attempted: false,
          message: 'baseline LSP supplementation disabled; live overlays remain independent',
        });
      }
      return;
    }

    const log = context.log;
    const db = context.db;
    const rootDir = context.walkerConfig.rootDir;
    const branch = context.branch;
    const layer = context.layer;
    const generation = context.generation;
    const supplementation = {
      maxFiles: positiveInteger(
        lspSettings.supplementation.maxFiles,
        DEFAULT_LSP_SUPPLEMENTATION_MAX_FILES,
      ),
      fileConcurrency: positiveInteger(
        lspSettings.supplementation.fileConcurrency,
        DEFAULT_LSP_SUPPLEMENTATION_FILE_CONCURRENCY,
        64,
      ),
      strict: lspSettings.supplementation.strict,
    };
    const maxConcurrentServers = positiveInteger(
      lspSettings.maxConcurrentServers,
      DEFAULT_LSP_MAX_CONCURRENT_SERVERS,
      16,
    );

    const { filesToProcess, baselinePlan } = selectExtractionFiles(context, supplementation);
    if (filesToProcess.length === 0) {
      if (context.runId) {
        recordIndexerRun(db, {
          runId: context.runId,
          provider: 'lsp',
          indexer: 'lsp',
          status: 'skipped',
          attempted: false,
          message: 'no files required LSP structural extraction or supplementation',
        });
      }
      return;
    }

    const coordinator = new LspEnrichmentCoordinator(lspSettings, rootDir);
    const insertCallRef = db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_character, call_kind, resolution_method, resolved_type_signature, resolved_return_type, definition_uri, definition_path, definition_line, definition_character, layer, generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const fileToUnit = context.projectUnits?.fileToUnit;
    const groups = groupFilesByLspServer(filesToProcess, coordinator, fileToUnit);
    let groupResults: GroupExtractionResult[] = [];

    try {
      groupResults = await mapWithConcurrency(
        groups,
        maxConcurrentServers,
        async (group): Promise<GroupExtractionResult> => {
          const metrics = createGroupMetrics();
          const unitOptions = group.unit
            ? { unitRoot: group.unit.absRootPath, unitKey: group.unit.id }
            : undefined;
          try {
            await coordinator.start(
              new Set(group.files.map((file) => file.language)),
              unitOptions,
            );
            const prepared = await mapWithConcurrency(
              group.files,
              supplementation.fileConcurrency,
              async (file): Promise<PreparedFile | null> => {
                const source = context.sourceCache.get(file.path);
                if (source === undefined) {
                  metrics.sourceMissing++;
                  return null;
                }
                const fileId = file.fileId ?? getFileId(db, file.path, branch, layer, generation);
                if (fileId === null) {
                  metrics.fileRowsMissing++;
                  return null;
                }

                const documentSymbols = await coordinator.documentSymbol(
                  file.path,
                  file.language,
                  source,
                  unitOptions,
                );
                const providerResult = getLanguageSupplementProvider(file.language)?.collect({
                  filePath: file.path,
                  language: file.language,
                  source,
                  documentSymbols,
                  nextIndex: 0,
                });
                const genericSymbols = flattenDocumentSymbols(
                  file.path,
                  documentSymbols,
                  providerResult?.consumedDocumentSymbols,
                );
                const providerSymbols = (providerResult?.symbols ?? []).map((symbol, offset) => ({
                  ...symbol,
                  index: genericSymbols.length + offset,
                }));
                for (const [key, value] of Object.entries(providerResult?.diagnostics ?? {})) {
                  metrics.macroDiagnostics[key] = (metrics.macroDiagnostics[key] ?? 0) + value;
                }
                metrics.candidateCounts.set(file.path, genericSymbols.length + providerSymbols.length);
                return {
                  ...file,
                  fileId,
                  source,
                  candidates: [...genericSymbols, ...providerSymbols],
                };
              },
            );

            const readyFiles = prepared.filter((file): file is PreparedFile => file !== null);
            const callableWork = persistExtractedSymbols(db, readyFiles, layer, generation, metrics);

            const outgoingResults = await mapWithConcurrency(
              callableWork,
              supplementation.fileConcurrency,
              async (work) => ({
                work,
                calls: await coordinator.outgoingCalls(
                  work.file.path,
                  work.file.language,
                  work.file.source,
                  {
                    line: work.candidate.selectionLine ?? work.candidate.range.startLine,
                    character: work.candidate.selectionCharacter
                      ?? work.candidate.range.startCharacter
                      ?? 0,
                  },
                  unitOptions,
                ),
              }),
            );

            if (outgoingResults.length > 0) {
              db.transaction(() => {
                for (const { work, calls } of outgoingResults) {
                  for (const call of calls) {
                    metrics.callRefsInserted += insertOutgoingCallRefs(
                      db,
                      insertCallRef,
                      call,
                      work.callerId,
                      work.file.fileId,
                      branch,
                      rootDir,
                      layer,
                      generation,
                    );
                  }
                }
              })();
            }

            if (metrics.fallbackFiles.length > 0) {
              try {
                await enrichProjectRefs(
                  db,
                  branch,
                  metrics.fallbackFiles,
                  coordinator,
                  context.sourceCache,
                  fileToUnit,
                );
                context.lspEnrichedFiles ??= new Set();
                for (const file of metrics.fallbackFiles) context.lspEnrichedFiles.add(file.path);
                log.indexing('lsp-extraction: fallback enrichment complete', {
                  filesEnriched: metrics.fallbackFiles.length,
                  ...(group.unit && { unitKey: group.unit.id }),
                });
              } catch (enrichErr) {
                metrics.fallbackEnrichmentFailed = true;
                log.indexing('lsp-extraction: fallback enrichment failed', {
                  error: String(enrichErr),
                  ...(group.unit && { unitKey: group.unit.id }),
                });
              }
            }
          } finally {
            await coordinator.disposeUnitServer(group.language, group.unit?.absRootPath);
          }
          return { group, metrics };
        },
      );
    } finally {
      await coordinator.dispose();
    }

    const totals = summarizeGroupMetrics(groupResults);
    if (totals.symbolsInserted > 0 || totals.callRefsInserted > 0 || totals.scipSpansUpdated > 0
      || filesToProcess.length > 0) {
      log.indexing('lsp-extraction: extraction complete', {
        symbolsInserted: totals.symbolsInserted,
        callRefsInserted: totals.callRefsInserted,
        scipSpansUpdated: totals.scipSpansUpdated,
        scipSymbolsSupplemented: totals.scipSymbolsSupplemented,
        duplicatesPrevented: totals.duplicatesPrevented,
        ambiguousMatches: totals.ambiguousMatches,
        sourceMissing: totals.sourceMissing,
        fileRowsMissing: totals.fileRowsMissing,
        filesProcessed: filesToProcess.length,
        fallbackFiles: totals.fallbackFiles,
        ...totals.macroDiagnostics,
      });
    }

    if (context.runId) {
      recordExtractionProvenance(
        db,
        context.runId,
        rootDir,
        coordinator,
        groupResults,
        filesToProcess,
        baselinePlan,
        fileToUnit,
      );
    }
  }

  async dispose(): Promise<void> {}
}

interface GroupExtractionMetrics {
  symbolsInserted: number;
  callRefsInserted: number;
  scipSpansUpdated: number;
  scipSymbolsSupplemented: number;
  duplicatesPrevented: number;
  ambiguousMatches: number;
  sourceMissing: number;
  fileRowsMissing: number;
  macroDiagnostics: Record<string, number>;
  fallbackFiles: Array<{ path: string; language: string }>;
  candidateCounts: Map<string, number>;
  fallbackEnrichmentFailed: boolean;
}

interface GroupExtractionResult {
  group: LspServerFileGroup<WorkFile>;
  metrics: GroupExtractionMetrics;
}

function createGroupMetrics(): GroupExtractionMetrics {
  return {
    symbolsInserted: 0,
    callRefsInserted: 0,
    scipSpansUpdated: 0,
    scipSymbolsSupplemented: 0,
    duplicatesPrevented: 0,
    ambiguousMatches: 0,
    sourceMissing: 0,
    fileRowsMissing: 0,
    macroDiagnostics: {},
    fallbackFiles: [],
    candidateCounts: new Map(),
    fallbackEnrichmentFailed: false,
  };
}

function summarizeGroupMetrics(results: readonly GroupExtractionResult[]): {
  symbolsInserted: number;
  callRefsInserted: number;
  scipSpansUpdated: number;
  scipSymbolsSupplemented: number;
  duplicatesPrevented: number;
  ambiguousMatches: number;
  sourceMissing: number;
  fileRowsMissing: number;
  fallbackFiles: number;
  macroDiagnostics: Record<string, number>;
} {
  const macroDiagnostics: Record<string, number> = {};
  const totals = {
    symbolsInserted: 0,
    callRefsInserted: 0,
    scipSpansUpdated: 0,
    scipSymbolsSupplemented: 0,
    duplicatesPrevented: 0,
    ambiguousMatches: 0,
    sourceMissing: 0,
    fileRowsMissing: 0,
    fallbackFiles: 0,
    macroDiagnostics,
  };
  for (const { metrics } of results) {
    totals.symbolsInserted += metrics.symbolsInserted;
    totals.callRefsInserted += metrics.callRefsInserted;
    totals.scipSpansUpdated += metrics.scipSpansUpdated;
    totals.scipSymbolsSupplemented += metrics.scipSymbolsSupplemented;
    totals.duplicatesPrevented += metrics.duplicatesPrevented;
    totals.ambiguousMatches += metrics.ambiguousMatches;
    totals.sourceMissing += metrics.sourceMissing;
    totals.fileRowsMissing += metrics.fileRowsMissing;
    totals.fallbackFiles += metrics.fallbackFiles.length;
    for (const [key, value] of Object.entries(metrics.macroDiagnostics)) {
      macroDiagnostics[key] = (macroDiagnostics[key] ?? 0) + value;
    }
  }
  return totals;
}

function selectExtractionFiles(
  context: PipelineContext,
  supplementation: { maxFiles: number; fileConcurrency: number; strict: boolean },
): { filesToProcess: WorkFile[]; baselinePlan: BaselineSupplementationPlan | null } {
  if (context.layer !== 'baseline') {
    const unique = new Map(context.files.map((file) => [file.path, file]));
    return {
      filesToProcess: [...unique.values()].map((file) => ({
        fileId: null,
        path: file.path,
        language: file.language,
        scipSourced: false,
      })),
      baselinePlan: null,
    };
  }

  const plan = planBaselineLspSupplementation(
    context.db,
    context.branch,
    context.files,
    context.scipSourcedFiles,
    supplementation,
    context.projectUnits?.fileToUnit,
  );
  context.log.indexing('lsp-extraction: baseline supplementation planned', {
    eligibleFiles: plan.eligibleFiles,
    selectedFiles: plan.files.length,
    skippedByCap: plan.skippedByCap,
    skippedScipFiles: plan.skippedScipFiles,
    unsourcedFiles: plan.unsourcedFiles,
    zeroSymbolFiles: plan.zeroSymbolFiles,
    degenerateSpanFiles: plan.degenerateSpanFiles,
    maxFiles: plan.options.maxFiles,
    fileConcurrency: plan.options.fileConcurrency,
    complete: plan.complete,
    strict: plan.options.strict,
  });
  if (!plan.complete) {
    const diagnostics = {
      eligibleFiles: plan.eligibleFiles,
      selectedFiles: plan.files.length,
      skippedByCap: plan.skippedByCap,
      maxFiles: plan.options.maxFiles,
    };
    if (plan.options.strict) {
      context.log.error('lsp-extraction', 'baseline supplementation cap would make the index incomplete', diagnostics);
      throw new Error(
        `Baseline LSP supplementation requires ${plan.eligibleFiles} files, `
        + `exceeding the strict maxFiles cap of ${plan.options.maxFiles}`,
      );
    }
    context.log.warn('lsp-extraction', 'baseline supplementation is incomplete because maxFiles was reached', diagnostics);
  }
  return {
    filesToProcess: plan.files.map((file) => ({
      fileId: file.fileId,
      path: file.path,
      language: file.language,
      scipSourced: file.scipSourced,
    })),
    baselinePlan: plan,
  };
}

function persistExtractedSymbols(
  db: Database.Database,
  readyFiles: readonly PreparedFile[],
  layer: 'baseline' | 'overlay',
  generation: number,
  metrics: GroupExtractionMetrics,
): CallableWork[] {
  const insertSymbol = db.prepare(
    `INSERT INTO symbols (file_id, name, kind, start_line, start_character, end_line, end_character, selection_line, selection_character, signature, doc_comment, resolved_type_signature, resolved_return_type, definition_uri, definition_path, is_exported, parent_symbol_id, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateScipSpan = db.prepare(
    `UPDATE symbols
     SET start_line = ?, start_character = ?, end_line = ?, end_character = ?,
         selection_line = COALESCE(selection_line, ?),
         selection_character = COALESCE(selection_character, ?)
     WHERE id = ?
       AND (start_line IS NULL OR end_line IS NULL OR start_line < 0
            OR end_line < start_line
            OR (end_line = start_line AND kind IN ('class', 'constructor', 'enum', 'function', 'interface', 'method', 'struct')))`,
  );
  const backfillScipCoordinates = db.prepare(
    `UPDATE symbols
     SET start_character = COALESCE(start_character, ?),
         end_character = COALESCE(end_character, ?),
         selection_line = COALESCE(selection_line, ?),
         selection_character = COALESCE(selection_character, ?)
     WHERE id = ?`,
  );

  const callableWork: CallableWork[] = [];
  for (const file of readyFiles) {
    const existing = loadExistingSymbols(db, file.fileId, file.path);
    const matching = stableMatchSymbols(existing, file.candidates);
    metrics.ambiguousMatches += matching.ambiguousIncoming.length;
    const candidateIds = new Map<number, number>();
    const mutableExisting = [...existing];
    const existingById = new Map(existing.map((symbol) => [symbol.id, symbol]));
    const definitionUri = pathToFileURL(file.path).toString();
    const fileSourceLines = file.source.split('\n');
    const explicitExports = collectFileExplicitExports(file.language, file.source);

    db.transaction(() => {
      for (const candidate of file.candidates) {
        const matchedId = matching.matches.get(candidate.index);
        if (matchedId !== undefined) {
          candidateIds.set(candidate.index, matchedId);
          const matched = existingById.get(matchedId);
          if (file.scipSourced && matched) {
            if (spanNeedsRepair({
              kind: matched.kind,
              start_line: matched.range.startLine,
              end_line: matched.range.endLine,
            })) {
              const result = updateScipSpan.run(
                candidate.range.startLine,
                candidate.range.startCharacter,
                candidate.range.endLine,
                candidate.range.endCharacter,
                candidate.selectionLine,
                candidate.selectionCharacter,
                matchedId,
              );
              metrics.scipSpansUpdated += result.changes;
            } else {
              backfillScipCoordinates.run(
                candidate.range.startCharacter,
                candidate.range.endCharacter,
                candidate.selectionLine,
                candidate.selectionCharacter,
                matchedId,
              );
            }
          }
          continue;
        }

        const parentId = candidate.parentIndex === null
          ? null
          : candidateIds.get(candidate.parentIndex) ?? null;
        const duplicate = findDuplicateSupplement(candidate, parentId, mutableExisting);
        if (duplicate) {
          candidateIds.set(candidate.index, duplicate.id);
          metrics.duplicatesPrevented++;
          continue;
        }

        const signature = candidate.signature;
        const isExported = inferIsExported({
          language: file.language,
          name: candidate.name,
          kind: candidate.kind,
          parentSymbolId: parentId,
          sourceLine:
            fileSourceLines[candidate.range.startLine]
            ?? (candidate.selectionLine !== null ? fileSourceLines[candidate.selectionLine] : undefined)
            ?? '',
          signature,
          filePath: file.path,
          explicitExports,
        });
        const result = insertSymbol.run(
          file.fileId,
          candidate.name,
          candidate.kind,
          candidate.range.startLine,
          candidate.range.startCharacter,
          candidate.range.endLine,
          candidate.range.endCharacter,
          candidate.selectionLine,
          candidate.selectionCharacter,
          signature,
          candidate.docComment,
          signature,
          signature ? extractReturnType(signature) : null,
          definitionUri,
          file.path,
          isExported,
          parentId,
          layer,
          generation,
        ) as { lastInsertRowid: number | bigint };
        const symbolId = Number(result.lastInsertRowid);
        candidateIds.set(candidate.index, symbolId);
        mutableExisting.push(toExistingSymbol(candidate, symbolId, parentId));
        metrics.symbolsInserted++;
        if (file.scipSourced) metrics.scipSymbolsSupplemented++;
      }
    })();

    if (!file.scipSourced) {
      metrics.fallbackFiles.push({ path: file.path, language: file.language });
      for (const candidate of file.candidates) {
        const callerId = candidateIds.get(candidate.index);
        if (callerId !== undefined && candidate.documentSymbol && isCallable(candidate.kind)) {
          callableWork.push({ file, candidate, callerId });
        }
      }
    }
  }
  return callableWork;
}

function recordExtractionProvenance(
  db: Database.Database,
  runId: string,
  rootDir: string,
  coordinator: LspEnrichmentCoordinator,
  groupResults: readonly GroupExtractionResult[],
  filesToProcess: readonly WorkFile[],
  baselinePlan: BaselineSupplementationPlan | null,
  fileToUnit: ReadonlyMap<string, ProjectUnit> | undefined,
): void {
  const diagnosticByKey = new Map<string, LspServerRunDiagnostic>();
  for (const diagnostic of coordinator.getDiagnostics()) {
    const diagUnitRoot = diagnostic.unitRoot
      ? path.resolve(rootDir, diagnostic.unitRoot)
      : undefined;
    diagnosticByKey.set(
      coordinator.getServerGroupKey(diagnostic.language, diagUnitRoot),
      diagnostic,
    );
  }

  for (const { group, metrics } of groupResults) {
    const diagnostic = diagnosticByKey.get(group.key);
    if (!diagnostic) continue;

    const groupLanguages = [...new Set(group.files.map((file) => file.language))].sort();
    const fallbackGroupFiles = group.files.filter((file) => !file.scipSourced);
    const emptyStructuralResultFiles = group.files.filter(
      (file) => (metrics.candidateCounts.get(file.path) ?? 0) === 0,
    );
    const symbolLessFallbackFiles = fallbackGroupFiles.filter(
      (file) => (metrics.candidateCounts.get(file.path) ?? 0) === 0,
    );
    const skippedByCapForGroup = baselinePlan?.skippedFiles.filter(
      (file) =>
        coordinator.getServerGroupKey(
          file.language,
          lookupFileUnit(fileToUnit, file.path)?.absRootPath,
        ) === group.key,
    ).length ?? 0;
    const supplementationDegraded = skippedByCapForGroup > 0
      || metrics.sourceMissing > 0
      || metrics.fileRowsMissing > 0
      || metrics.ambiguousMatches > 0
      || (metrics.fallbackEnrichmentFailed && fallbackGroupFiles.length > 0);
    const unitKey = diagnostic.unitKey ?? group.unit?.id;
    const unitRoot = diagnostic.unitRoot ?? group.unit?.rootPath;

    recordIndexerRun(db, {
      runId,
      provider: 'lsp',
      indexer: diagnostic.command,
      languages: groupLanguages,
      status: diagnostic.status === 'succeeded'
        && (emptyStructuralResultFiles.length > 0 || supplementationDegraded)
        ? 'degraded'
        : diagnostic.status,
      attempted: diagnostic.attempted,
      fallback: fallbackGroupFiles.length > 0,
      files: group.files.length,
      symbols: sumPaths(metrics.candidateCounts, group.files),
      message: diagnostic.message,
      ...(unitKey !== undefined && unitKey !== null && { unitKey }),
      ...(unitRoot !== undefined && unitRoot !== null && { unitRoot }),
      details: {
        fallbackFiles: fallbackGroupFiles.length,
        emptyStructuralResultFiles: emptyStructuralResultFiles.length,
        symbolLessFallbackFiles: symbolLessFallbackFiles.length,
        symbolsInserted: metrics.symbolsInserted,
        callRefsInserted: metrics.callRefsInserted,
        scipSpansUpdated: metrics.scipSpansUpdated,
        positionEncoding: 'utf16',
        supplementation: {
          eligibleFiles: baselinePlan?.eligibleFiles ?? filesToProcess.length,
          selectedFiles: baselinePlan?.files.length ?? filesToProcess.length,
          skippedByCap: baselinePlan?.skippedByCap ?? 0,
          skippedByCapForGroup,
          complete: baselinePlan?.complete ?? true,
          sourceMissing: metrics.sourceMissing,
          fileRowsMissing: metrics.fileRowsMissing,
          ambiguousMatches: metrics.ambiguousMatches,
          fallbackEnrichmentFailed: metrics.fallbackEnrichmentFailed
            && fallbackGroupFiles.length > 0,
          macroDiagnostics: metrics.macroDiagnostics,
        },
      },
    });
  }
  if (baselinePlan && baselinePlan.skippedByCap > 0) {
    recordIndexerRun(db, {
      runId,
      provider: 'lsp',
      indexer: 'lsp-supplementation-cap',
      languages: [...new Set(baselinePlan.skippedFiles.map((file) => file.language))],
      status: 'degraded',
      attempted: false,
      fallback: true,
      files: baselinePlan.skippedByCap,
      message: 'baseline supplementation file cap omitted required files',
      details: {
        supplementation: {
          eligibleFiles: baselinePlan.eligibleFiles,
          selectedFiles: baselinePlan.files.length,
          skippedByCap: baselinePlan.skippedByCap,
          complete: false,
          skippedPaths: baselinePlan.skippedFiles.map((file) => file.path),
        },
      },
    });
  }
}

interface WorkFile {
  fileId: number | null;
  path: string;
  language: string;
  scipSourced: boolean;
}

interface PreparedFile extends WorkFile {
  fileId: number;
  source: string;
  candidates: IncomingSupplementSymbol[];
}

interface CallableWork {
  file: PreparedFile;
  candidate: IncomingSupplementSymbol;
  callerId: number;
}

function getFileId(
  db: PipelineContext['db'],
  filePath: string,
  branch: string,
  layer: 'baseline' | 'overlay',
  generation: number,
): number | null {
  const row = db.prepare(
    'SELECT id FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?',
  ).get(filePath, branch, layer, generation) as { id: number } | undefined;
  return row?.id ?? null;
}

interface ExistingSymbolRow {
  id: number;
  name: string;
  kind: string;
  start_line: number;
  start_character: number | null;
  end_line: number;
  end_character: number | null;
  selection_line: number | null;
  selection_character: number | null;
  signature: string | null;
  parent_symbol_id: number | null;
}

function loadExistingSymbols(
  db: PipelineContext['db'],
  fileId: number,
  filePath: string,
): ExistingSupplementSymbol[] {
  const rows = db.prepare(
    `SELECT id, name, kind, start_line, start_character, end_line, end_character,
            selection_line, selection_character, signature, parent_symbol_id
     FROM symbols
     WHERE file_id = ?
     ORDER BY id`,
  ).all(fileId) as ExistingSymbolRow[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chainCache = new Map<number, string[]>();
  const parentChain = (row: ExistingSymbolRow, visiting = new Set<number>()): string[] => {
    const cached = chainCache.get(row.id);
    if (cached) return cached;
    if (row.parent_symbol_id === null || visiting.has(row.id)) return [];
    const parent = byId.get(row.parent_symbol_id);
    if (!parent) return [];
    const nextVisiting = new Set(visiting).add(row.id);
    const chain = [...parentChain(parent, nextVisiting), `${parent.kind}:${parent.name}`];
    chainCache.set(row.id, chain);
    return chain;
  };

  return rows.map((row) => ({
    id: row.id,
    parentId: row.parent_symbol_id,
    path: filePath,
    name: row.name,
    kind: row.kind,
    parentChain: parentChain(row),
    signature: row.signature,
    range: {
      startLine: row.start_line,
      startCharacter: row.start_character,
      endLine: row.end_line,
      endCharacter: row.end_character,
    },
    selectionLine: row.selection_line,
    selectionCharacter: row.selection_character,
  }));
}

function toExistingSymbol(
  candidate: IncomingSupplementSymbol,
  id: number,
  parentId: number | null,
): ExistingSupplementSymbol {
  return {
    id,
    parentId,
    path: candidate.path,
    name: candidate.name,
    kind: candidate.kind,
    parentChain: candidate.parentChain,
    signature: candidate.signature,
    range: candidate.range,
    selectionLine: candidate.selectionLine,
    selectionCharacter: candidate.selectionCharacter,
  };
}

function isCallable(kind: string): boolean {
  return kind === 'function' || kind === 'method' || kind === 'constructor';
}

function insertOutgoingCallRefs(
  db: PipelineContext['db'],
  insertCallRef: Database.Statement,
  call: CallHierarchyOutgoingCall,
  callerId: number,
  fileId: number,
  branch: string,
  rootDir: string,
  layer: 'baseline' | 'overlay',
  generation: number,
): number {
  const calleeUri = call.to.uri;
  const calleePath = calleeUri ? uriToFilePath(calleeUri) : null;
  const calleeDefLine = call.to.selectionRange.start.line;
  const calleeDefChar = call.to.selectionRange.start.character;
  const calleeId = calleePath
    ? findExactCallee(
        db,
        calleePath,
        branch,
        call.to.name,
        mapLspSymbolKind(call.to.kind),
        calleeDefLine,
        calleeDefChar,
      )
    : null;
  const resolutionMethod = calleeId
    ? 'lsp_definition'
    : calleePath && (calleePath === rootDir || calleePath.startsWith(`${rootDir}/`))
      ? 'unresolved'
      : 'external_definition';
  let inserted = 0;
  for (const fromRange of call.fromRanges) {
    try {
      insertCallRef.run(
        callerId,
        fileId,
        calleeId,
        call.to.name,
        fromRange.start.line,
        fromRange.start.character,
        'direct',
        resolutionMethod,
        null,
        null,
        calleeUri,
        calleePath,
        calleeDefLine,
        calleeDefChar,
        layer,
        generation,
      );
      inserted++;
    } catch (error: unknown) {
      if (!(error instanceof Error && error.message.includes('UNIQUE constraint'))) throw error;
    }
  }
  return inserted;
}

function findExactCallee(
  db: PipelineContext['db'],
  filePath: string,
  branch: string,
  name: string,
  kind: string,
  line: number,
  character: number,
): number | null {
  const rows = db.prepare(
    `SELECT s.id
     FROM effective_symbols s
     JOIN effective_files f ON f.id = s.file_id
     WHERE f.path = ? AND f.branch = ? AND s.name = ? AND s.kind = ?
       AND ((s.selection_line = ? AND s.selection_character = ?)
         OR (s.start_line = ? AND s.start_character = ?))
     ORDER BY s.id`,
  ).all(filePath, branch, name, kind, line, character, line, character) as Array<{ id: number }>;
  return rows.length === 1 ? rows[0]!.id : null;
}

function positiveInteger(value: number | undefined, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(Math.floor(value), maximum);
}

function sumPaths(
  counts: ReadonlyMap<string, number>,
  files: ReadonlyArray<{ path: string }>,
): number {
  return files.reduce((total, file) => total + (counts.get(file.path) ?? 0), 0);
}

function uriToFilePath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}
