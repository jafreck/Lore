/**
 * @module indexer/stages/scip-indexer
 *
 * Pipeline stage: for SCIP-covered languages, populate `files`, `symbols`,
 * `symbol_refs`, `type_refs`, `symbol_relationships`, and `file_imports`
 * **directly from the SCIP index** in a single pass.
 *
 * This is the single-pass SCIP architecture.  SCIP is the source of truth
 * for the symbol table, the call graph, **and** enrichment metadata (type
 * signatures, definition locations).  All data is written in one pass.
 *
 * For each SCIP document:
 *
 * 1. **Symbols**: Definition occurrences → `symbols` rows; kinds inferred
 *    from SCIP descriptor suffixes; spans from `enclosing_range`.
 *    Enrichment columns (`resolved_type_signature`, `resolved_return_type`,
 *    `definition_uri`, `definition_path`) are populated inline.
 * 2. **Refs**: Non-definition, non-local reference occurrences →
 *    `symbol_refs` rows with both `caller_id` and `callee_id` resolved
 *    using containment (which symbol's span encloses this ref?) and
 *    definition lookup (where is the referenced SCIP symbol defined?).
 *    Enrichment columns are populated inline from the same SCIP data.
 *
 * 3. **Virtual dispatch**: Override edges materialised from SCIP
 *    `isImplementation` relationships.
 *
 * Resolved SCIP refs are inserted with `resolution_method =
 * 'scip_definition'`. The downstream enrichment/resolution stages can still
 * process references that SCIP ingestion leaves unresolved.
 *
 * ## Data written
 *
 * `files`, `symbols`, `symbol_refs`, `type_refs`,
 * `symbol_relationships`, `file_imports`.  Enrichment columns (type
 * signatures, definition locations) are populated inline. FTS is synchronized
 * by the later `FtsRefreshStage`.
 *
 * ## Pipeline ordering
 *
 * This stage runs **before** `FileDiscoveryStage`.  It stores which
 * languages and files it handled in `context.scipSourcedLanguages`,
 * `context.scipSourcedFiles`, and `context.scipCoveredLanguages` so
 * `FileDiscoveryStage` can skip those files and `LspEnrichmentStage`
 * knows not to re-enrich these languages.
 */

import * as fs from 'node:fs';
import * as crypto from 'node:crypto';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fromBinary } from '@bufbuild/protobuf';
import {
  IndexSchema,
  PositionEncoding,
  SymbolRole,
  type Index as ScipIndex,
  type Document as ScipDocument,
  type SymbolInformation as ScipSymbolInformation,
} from '../../scip/scip_pb.js';
import {
  deletePipelineLoreMeta,
  setPipelineLoreMeta,
  throwIfPipelineCancelled,
  type PipelineContext,
  type PipelineStage,
} from '../pipeline.js';
import { normalizeTypeName } from '../../resolution/call-graph.js';
import { extractReturnType } from '../../enrichment-types.js';
import {
  buildCFamilyLanguageEvidence,
  type CFamilyLanguageEvidence,
  walkFiles,
} from '../../discovery/walker.js';
import {
  discoverProjectUnits,
  persistProjectUnits,
} from '../../discovery/units.js';
import type {
  CompdbDiscoveryResult,
  CompilationCommandEntry,
} from '../../scip/compdb.js';

import {
  buildContainmentIndex,
  buildInternalPrefixes,
  buildSymbolDefinitionMap,
  findContainingSymbol,
  isExternalSymbol,
  resolveScipReferenceTarget,
  SymbolSpanIndex,
  type ScipReferenceCandidate,
  type SymbolSpan,
} from './scip-helpers/references.js';

// ─── Re-exports from helper modules ──────────────────────────────────────────

import {
  inferKindFromScipSymbol,
  extractParentScipSymbol,
  descriptorDepth,
  extractNameFromScipSymbol,
  extractSignatureFromDoc,
  classifyScipReference,
  extractParentTypeSymbol,
  extractMethodDescriptor,
} from './scip-helpers/symbol-kinds.js';

import {
  loadScipIndexes,
  type ScipIndexLoadDiagnostics,
} from './scip-helpers/process.js';

import {
  inferLoreLanguage,
  materializeVirtualDispatch,
} from './scip-helpers/ingest.js';
import {
  collectFileExplicitExports,
  inferIsExported,
} from './export-detection.js';
import { CSourceSpanResolver } from './scip-helpers/source-spans.js';
import { recoverCHeaderDeclarations, type DeclarationRecoveryDiagnostics } from './scip-helpers/declarations.js';
import { normalizeScipDocumentPositions } from '../../scip/source-position.js';
import {
  compareStableText,
  mergeScipDocumentsDetailed,
  type ScipDocumentMergeStats,
} from './scip-helpers/documents.js';
import { createFileDeleter } from './stage-helpers.js';
import { LORE_META_SCIP_C_CPP_REPRODUCIBILITY } from '../../db/meta.js';
import { recordIndexerRun } from '../../db/index-runs.js';

interface PositionConversionDiagnostics {
  documents: number;
  assumedUtf8ForUnspecifiedCFamily: number;
  conversionRequired: number;
  converted: number;
  skippedMissingSource: number;
  sourceEncodings: Record<string, number>;
}

function emptyPositionConversionDiagnostics(): PositionConversionDiagnostics {
  return {
    documents: 0,
    assumedUtf8ForUnspecifiedCFamily: 0,
    conversionRequired: 0,
    converted: 0,
    skippedMissingSource: 0,
    sourceEncodings: {},
  };
}

function positionEncodingName(encoding: PositionEncoding): string {
  switch (encoding) {
    case PositionEncoding.UTF8CodeUnitOffsetFromLineStart: return 'utf8';
    case PositionEncoding.UTF16CodeUnitOffsetFromLineStart: return 'utf16';
    case PositionEncoding.UTF32CodeUnitOffsetFromLineStart: return 'utf32';
    default: return 'unspecified';
  }
}

function portableCompdbPath(rootDir: string, compdbPath: string): string {
  const relativePath = relative(rootDir, compdbPath);
  return relativePath && !isAbsolute(relativePath)
    && relativePath !== '..' && !relativePath.startsWith(`..${sep}`)
    ? relativePath.split(sep).join('/')
    : basename(compdbPath);
}

function collectCombinedCompdbEntries(
  byUnit: ReadonlyMap<string, CompdbDiscoveryResult> | undefined,
): CompilationCommandEntry[] {
  if (!byUnit || byUnit.size === 0) return [];
  const entries: CompilationCommandEntry[] = [];
  for (const discovery of byUnit.values()) {
    if (discovery.database?.entries.length) {
      entries.push(...discovery.database.entries);
    }
  }
  return entries;
}

function recordCppReproducibilityMetadata(
  context: PipelineContext,
  diagnostics: ScipIndexLoadDiagnostics,
  parsedIndexes: readonly ScipIndex[],
  mergedDocuments: readonly ScipDocument[] = [],
  mergeStats?: ScipDocumentMergeStats,
  cFamilyEvidence?: CFamilyLanguageEvidence,
  positionConversion?: PositionConversionDiagnostics,
): void {
  const cCppEntries = Object.entries(diagnostics.cCppByUnit ?? {});
  if (cCppEntries.length === 0) return;

  const loadedEntries = cCppEntries.filter(([, entry]) => Boolean(entry.compilationDatabase.database));
  if (loadedEntries.length === 0) {
    deletePipelineLoreMeta(context, LORE_META_SCIP_C_CPP_REPRODUCIBILITY);
    return;
  }

  const rootDir = resolve(context.walkerConfig.rootDir);
  const cCppIndexes = parsedIndexes.filter(index => index.documents.some(document => {
    const language = inferLoreLanguage(document.language, document.relativePath, cFamilyEvidence);
    return language === 'c' || language === 'cpp';
  }));
  const cCppDocuments = mergedDocuments.filter(document => {
    const language = inferLoreLanguage(document.language, document.relativePath, cFamilyEvidence);
    return language === 'c' || language === 'cpp';
  });
  const toolInfo = cCppIndexes
    .map(index => index.metadata?.toolInfo)
    .find(info => info && (info.name.length > 0 || info.version.length > 0));

  const [, primary] = loadedEntries[0]!;
  const primaryDb = primary.compilationDatabase.database!;
  const portableCommand = primary.indexerCommand.split(/[\\/]/u).pop() || primary.indexerCommand;
  const portableToolName = (toolInfo?.name || portableCommand).split(/[\\/]/u).pop()
    || portableCommand;

  let compilationEntries = 0;
  let usableCompilationEntries = 0;
  let viableCompilationEntries = 0;
  let malformedCompilationEntries = 0;
  let sourceFilesPresent = 0;
  let sourceFilesMissing = 0;
  let workingDirectoriesPresent = 0;
  let workingDirectoriesMissing = 0;

  const unitsMetadata: Record<string, unknown> = {};
  for (const [unitKey, entry] of loadedEntries) {
    const db = entry.compilationDatabase.database!;
    const v = db.validation;
    compilationEntries += v.totalEntries;
    usableCompilationEntries += v.wellFormedEntries;
    viableCompilationEntries += v.viableEntries;
    malformedCompilationEntries += v.malformedEntries;
    sourceFilesPresent += v.existingFiles;
    sourceFilesMissing += v.missingFiles;
    workingDirectoriesPresent += v.existingDirectories;
    workingDirectoriesMissing += v.missingDirectories;
    unitsMetadata[unitKey] = {
      unitRoot: entry.unitRoot,
      compilationDatabase: {
        path: portableCompdbPath(rootDir, db.path),
        sha256: db.sha256,
        filtered: entry.compilationDatabase.filtered ?? null,
        buildSystem: entry.compilationDatabase.buildSystem ?? 'unknown',
        preExisting: entry.compilationDatabase.preExisting ?? null,
        status: v.status,
        warningCount: v.warnings.length,
      },
      indexer: {
        command: entry.indexerCommand.split(/[\\/]/u).pop() || entry.indexerCommand,
      },
    };
  }

  const metadata = {
    schemaVersion: 1,
    compilationDatabase: {
      path: portableCompdbPath(rootDir, primaryDb.path),
      sha256: primaryDb.sha256,
      filtered: primary.compilationDatabase.filtered ?? null,
      buildSystem: primary.compilationDatabase.buildSystem ?? 'unknown',
      preExisting: primary.compilationDatabase.preExisting ?? null,
      status: primaryDb.validation.status,
      warningCount: primaryDb.validation.warnings.length,
    },
    indexer: {
      name: portableToolName,
      ...(toolInfo?.version ? { version: toolInfo.version } : {}),
      command: portableCommand,
    },
    coverage: {
      compilationEntries,
      usableCompilationEntries,
      viableCompilationEntries,
      malformedCompilationEntries,
      sourceFilesPresent,
      sourceFilesMissing,
      workingDirectoriesPresent,
      workingDirectoriesMissing,
      indexedDocuments: cCppDocuments.length,
      indexedFiles: new Set(cCppDocuments.map(document => document.relativePath)).size,
    },
    units: unitsMetadata,
    documentMerge: {
      semantics: mergeStats?.semantics ?? 'none',
      duplicateDocuments: mergeStats?.duplicateDocuments ?? 0,
      mergedFiles: mergeStats?.mergedFiles ?? 0,
      provenance: mergeStats?.mergedFiles ? 'index-metadata-and-document-order' : 'not-applicable',
    },
    positionConversion: positionConversion ?? emptyPositionConversionDiagnostics(),
  };

  setPipelineLoreMeta(context, LORE_META_SCIP_C_CPP_REPRODUCIBILITY, JSON.stringify(metadata));
}

function recordScipRunProvenance(
  context: PipelineContext,
  diagnostics: ScipIndexLoadDiagnostics,
  parsedIndexes: readonly ScipIndex[],
  coveredFilesByIndex: readonly (readonly string[])[] = [],
  selectedByRelPath: ReadonlyMap<string, string> = new Map(),
  cFamilyEvidence?: CFamilyLanguageEvidence,
  positionConversion: PositionConversionDiagnostics = emptyPositionConversionDiagnostics(),
  declarationRecovery: DeclarationRecoveryDiagnostics = { files: 0, declarations: 0 },
): void {
  if (!context.runId) return;

  for (const diagnostic of diagnostics.indexers ?? []) {
    const index = diagnostic.bufferIndex === undefined
      ? undefined
      : parsedIndexes[diagnostic.bufferIndex];
    const coveredFiles = diagnostic.bufferIndex === undefined
      ? []
      : [...(coveredFilesByIndex[diagnostic.bufferIndex] ?? [])];
    const inferredLanguages = coveredFiles.length > 0
      ? [...new Set(
          coveredFiles
            .map((relPath) =>
              inferLoreLanguage('', relPath, cFamilyEvidence) ?? selectedByRelPath.get(relPath))
            .filter((language): language is string => Boolean(language)),
        )]
      : [];
    const toolInfo = index?.metadata?.toolInfo;
    recordIndexerRun(context.db, {
      runId: context.runId,
      provider: 'scip',
      indexer: toolInfo?.name || diagnostic.indexer,
      languages: inferredLanguages.length > 0 ? inferredLanguages : diagnostic.languages,
      status: diagnostic.status === 'succeeded'
        && (coveredFiles.length === 0 || positionConversion.skippedMissingSource > 0)
        ? 'degraded'
        : diagnostic.status,
      attempted: diagnostic.attempted,
      files: diagnostic.bufferIndex !== undefined ? coveredFiles.length : undefined,
      symbols: index?.documents.reduce((total, document) => total + document.symbols.length, 0),
      startedAt: diagnostic.startedAt,
      completedAt: diagnostic.completedAt,
      message: diagnostic.message,
      unitKey: diagnostic.unitKey,
      unitRoot: diagnostic.unitRoot,
      details: {
        source: diagnostic.source,
        command: diagnostic.indexer,
        compilerDiagnostics: diagnostic.compilerDiagnostics ?? null,
        coveredFiles,
        outputPath: diagnostic.outputPath,
        outputBytes: diagnostic.outputBytes,
        outputSha256: diagnostic.outputSha256,
        commandArguments: diagnostic.arguments ?? [],
        toolVersion: toolInfo?.version || null,
        toolArguments: toolInfo?.arguments ?? [],
        positionConversion,
        declarationRecovery,
      },
    });
  }

  for (const [unitKey, cCpp] of Object.entries(diagnostics.cCppByUnit ?? {})) {
    const result = cCpp.compilationDatabase;
    const validation = result.database?.validation;
    recordIndexerRun(context.db, {
      runId: context.runId,
      provider: 'compdb',
      indexer: result.buildSystem ?? 'compile_commands',
      languages: ['c', 'cpp'],
      status: !result.path
        ? 'failed'
        : validation?.status === 'valid' ? 'succeeded' : 'degraded',
      attempted: result.generationAttempted === true || (result.candidateDiagnostics?.length ?? 0) > 0,
      message: result.path
        ? undefined
        : result.failure ?? validation?.reason ?? 'no usable compilation database was available',
      unitKey,
      unitRoot: cCpp.unitRoot,
      details: {
        path: result.filtered ? `sha256:${result.filtered.sha256}` : result.path,
        filtered: result.filtered ?? null,
        preExisting: result.preExisting ?? null,
        generationAttempted: result.generationAttempted ?? false,
        failure: result.failure ?? null,
        sha256: result.database?.sha256 ?? null,
        validation: validation ?? null,
        candidates: result.candidateDiagnostics?.map((candidate) => ({
          path: candidate.path,
          validation: candidate.validation,
        })) ?? [],
      },
    });
  }
}

// ─── Stage implementation ────────────────────────────────────────────────────

export class ScipIndexerStage implements PipelineStage {
  readonly name = 'scip-indexer';

  async execute(context: PipelineContext, _mode: 'build' | 'update'): Promise<void> {
    if (!context.scip?.enabled) {
      if (context.runId) {
        recordIndexerRun(context.db, {
          runId: context.runId,
          provider: 'scip',
          indexer: 'scip',
          status: 'disabled',
          attempted: false,
        });
      }
      return;
    }
    // SCIP only runs during baseline builds — never during overlay updates.
    if (context.layer === 'overlay') {
      if (context.runId) {
        recordIndexerRun(context.db, {
          runId: context.runId,
          provider: 'scip',
          indexer: 'scip',
          status: 'skipped',
          attempted: false,
          message: 'SCIP runs only for baseline indexing',
        });
      }
      return;
    }

    const log = context.log;
    const rootDir = context.walkerConfig.rootDir;
    const selectedFiles = context.walkedFiles ?? await walkFiles(context.walkerConfig);
    context.projectUnits ??= discoverProjectUnits(rootDir, selectedFiles, {
      config: context.unitsConfig,
    });
    context.unitRowIds ??= persistProjectUnits(
      context.db,
      context.branch,
      context.generation,
      context.projectUnits.units,
    );

    // Load SCIP indexes (one per unit/indexer invocation that succeeds)
    const loadDiagnostics: ScipIndexLoadDiagnostics = {};
    const indexBuffers = await loadScipIndexes(
      context.scip,
      rootDir,
      undefined,
      loadDiagnostics,
      context.signal,
      context.responseFileLimits,
      {
        files: selectedFiles,
        scope: context.scipScope,
        units: context.projectUnits.units,
      },
    );
    if (loadDiagnostics.cCppByUnit) {
      const byUnit = (context.compilationDatabasesByUnit ??= new Map());
      for (const [unitKey, entry] of Object.entries(loadDiagnostics.cCppByUnit)) {
        const compdb = entry.compilationDatabase;
        if (compdb.database !== undefined) {
          byUnit.set(unitKey, {
            database: compdb.database ?? null,
            candidates: compdb.candidateDiagnostics ?? [],
          });
        }
      }
    }
    if (indexBuffers.length === 0) {
      recordScipRunProvenance(context, loadDiagnostics, []);
      recordCppReproducibilityMetadata(context, loadDiagnostics, []);
      log.indexing('scip-indexer: no SCIP index available');
      return;
    }

    // Decode all SCIP index buffers once and keep the decoded objects alive.
    const parsedIndexes = indexBuffers.map(buf => fromBinary(IndexSchema, buf));
    const { allDocuments, cFamilyEvidence } = await prepareScopedNormalizedDocuments(
      context,
      parsedIndexes,
      selectedFiles,
      loadDiagnostics,
    );

    if (allDocuments.length === 0) return;

    const coveredLanguages = new Set<string>();
    for (const doc of allDocuments) {
      // scip-typescript (and some other indexers) leave language blank;
      // fall back to file-extension inference.
      const loreLang = inferLoreLanguage(doc.language, doc.relativePath, cFamilyEvidence);
      if (loreLang) coveredLanguages.add(loreLang);
    }

    log.indexing('scip-indexer: languages covered', { languages: [...coveredLanguages] });

    const internalPrefixes = buildInternalPrefixes(parsedIndexes);
    const symbolDefinitions = buildSymbolDefinitionMap([{ documents: allDocuments }], rootDir);
    const symbolInfoMap = new Map<string, ScipSymbolInformation>();
    for (const doc of allDocuments) {
      for (const sym of doc.symbols) {
        if (sym.symbol) symbolInfoMap.set(sym.symbol, sym);
      }
    }

    // Drop binary/decoded index roots so duplicate embedded source texts can be
    // reclaimed during large runs.
    indexBuffers.length = 0;
    parsedIndexes.length = 0;

    // Pass 1: Insert files, symbols, and imports
    const ingested = ingestFilesSymbolsAndImports(
      context,
      allDocuments,
      cFamilyEvidence,
      symbolDefinitions,
    );

    rebuildCanonicalSymbolMap(
      ingested.symbolRows,
      symbolDefinitions,
      ingested.scipToLoreId,
      ingested.scipToLoreName,
    );

    insertScipRelationships(
      context,
      allDocuments,
      ingested,
      symbolInfoMap,
      symbolDefinitions,
    );

    log.indexing('scip-indexer: symbols inserted', {
      files: ingested.fileIdMap.size,
      symbols: ingested.scipToLoreId.size,
      recoveredSpans: ingested.recoveredSpans,
    });

    // Pass 2+3: Containment index + call/type ref insertion
    ingestDocumentReferences(
      context,
      allDocuments,
      ingested,
      symbolInfoMap,
      symbolDefinitions,
      internalPrefixes,
    );

    // Pass 4: Virtual dispatch
    materializeVirtualDispatch(
      context.db,
      ingested.scipToLoreId,
      symbolInfoMap,
      symbolDefinitions,
      context.layer,
      context.generation,
      log,
    );

    // Communicate coverage to downstream stages
    context.scipSourcedLanguages = coveredLanguages;
    context.scipSourcedFiles = ingested.coveredFiles;
    context.scipCoveredLanguages = coveredLanguages;

    for (const doc of allDocuments) {
      const absPath = resolve(rootDir, doc.relativePath);
      const loreLang = inferLoreLanguage(doc.language, doc.relativePath, cFamilyEvidence);
      if (loreLang && ingested.fileIdMap.has(absPath)) {
        context.files.push({ path: absPath, language: loreLang });
      }
    }
  }

  async dispose(): Promise<void> {
    // No persistent resources to clean up
  }
}

// ─── Stage pass helpers ──────────────────────────────────────────────────────

interface ScipDefinitionLocation {
  filePath: string;
  line: number;
  character: number;
}

interface SymbolRowRecord {
  id: number;
  filePath: string;
  line: number;
  character: number;
  name: string;
  isForward: boolean;
  unitId: number | null;
}

interface DocumentDefinitionLoc {
  line: number;
  character: number;
  endCharacter: number;
  startLine: number;
  startCharacter: number;
  endLine: number;
  spanEndCharacter: number;
  symbolRoles: number;
}

interface ScipIngestionState {
  fileIdMap: Map<string, number>;
  fileUnitMap: Map<string, number | null>;
  coveredFiles: Set<string>;
  scipToLoreId: Map<string, number>;
  scipToLoreName: Map<string, string>;
  documentSymbolIds: Map<string, number>;
  symbolRows: Map<string, SymbolRowRecord[]>;
  recoveredSpans: number;
}

const SCIP_BATCH_SIZE = 200;

function documentSymbolKey(filePath: string, scipSymbol: string): string {
  return `${filePath}\0${scipSymbol}`;
}

function readCachedSource(
  context: PipelineContext,
  absolutePath: string,
  fallbackText?: string,
): string | undefined {
  const cached = context.sourceCache?.get(absolutePath);
  if (cached !== undefined) return cached;
  let source: string | undefined;
  try {
    source = fs.readFileSync(absolutePath, 'utf8');
  } catch {
    source = fallbackText || undefined;
  }
  if (source !== undefined) context.sourceCache?.set(absolutePath, source);
  return source;
}

async function prepareScopedNormalizedDocuments(
  context: PipelineContext,
  parsedIndexes: ScipIndex[],
  selectedFiles: readonly { path: string; language: string }[],
  loadDiagnostics: ScipIndexLoadDiagnostics,
): Promise<{
  allDocuments: ScipDocument[];
  cFamilyEvidence: CFamilyLanguageEvidence;
}> {
  const rootDir = context.walkerConfig.rootDir;
  const canonicalRoot = fs.realpathSync(rootDir);
  const selectedByRelPath = new Map<string, string>();
  for (const file of selectedFiles) {
    let canonicalFile: string;
    try {
      canonicalFile = fs.realpathSync(file.path);
    } catch {
      canonicalFile = resolve(file.path);
    }
    const rel = relative(canonicalRoot, canonicalFile).split(sep).join('/');
    if (rel && !rel.startsWith('../') && !isAbsolute(rel)) {
      selectedByRelPath.set(rel, file.language);
    }
  }

  const fallbackProjectRoots: Array<string | undefined> = new Array(parsedIndexes.length);
  for (const diagnostic of loadDiagnostics.indexers ?? []) {
    if (
      diagnostic.bufferIndex !== undefined
      && diagnostic.bufferIndex >= 0
      && diagnostic.bufferIndex < parsedIndexes.length
    ) {
      fallbackProjectRoots[diagnostic.bufferIndex] = diagnostic.unitRoot;
    }
  }

  const totalDocuments = parsedIndexes.reduce((n, idx) => n + idx.documents.length, 0);
  const totalExternalSymbols = parsedIndexes.reduce((n, idx) => n + idx.externalSymbols.length, 0);
  const mergeResult = mergeScipDocumentsDetailed(parsedIndexes, rootDir, fallbackProjectRoots);
  const combinedCompdbEntries = collectCombinedCompdbEntries(context.compilationDatabasesByUnit);
  const cFamilyOptions = {
    rootDir,
    compilationDatabase: combinedCompdbEntries.length > 0 ? { entries: combinedCompdbEntries } : null,
    sourceCache: context.sourceCache,
  };

  const scopedDocuments: ScipDocument[] = [];
  for (const document of mergeResult.documents) {
    const language = selectedByRelPath.get(document.relativePath);
    if (!language) continue;
    if (context.scipScope && document.language !== language) {
      scopedDocuments.push({ ...document, language });
    } else {
      scopedDocuments.push(document);
    }
  }
  const coveredFilesByIndex = mergeResult.coveredFilesByIndex.map((files) =>
    files.filter((relPath) => selectedByRelPath.has(relPath)),
  );
  const cFamilyEvidence = buildCFamilyLanguageEvidence(
    scopedDocuments.map(document => document.relativePath),
    cFamilyOptions,
  );
  const positionConversion = emptyPositionConversionDiagnostics();
  const allDocuments = scopedDocuments.map((document) => {
    positionConversion.documents++;
    const loreLanguage = inferLoreLanguage(document.language, document.relativePath, cFamilyEvidence);
    const sourceEncoding = document.positionEncoding === PositionEncoding.UnspecifiedPositionEncoding
      && (loreLanguage === 'c' || loreLanguage === 'cpp')
      ? PositionEncoding.UTF8CodeUnitOffsetFromLineStart
      : document.positionEncoding;
    if (document.positionEncoding === PositionEncoding.UnspecifiedPositionEncoding
      && sourceEncoding === PositionEncoding.UTF8CodeUnitOffsetFromLineStart) {
      positionConversion.assumedUtf8ForUnspecifiedCFamily++;
    }
    const encodingName = positionEncodingName(sourceEncoding);
    positionConversion.sourceEncodings[encodingName] =
      (positionConversion.sourceEncodings[encodingName] ?? 0) + 1;
    if (
      sourceEncoding === PositionEncoding.UnspecifiedPositionEncoding
      || sourceEncoding === PositionEncoding.UTF16CodeUnitOffsetFromLineStart
    ) {
      return document;
    }
    positionConversion.conversionRequired++;

    const source = readCachedSource(context, resolve(rootDir, document.relativePath), document.text);
    if (source === undefined) {
      positionConversion.skippedMissingSource++;
      return document;
    }
    positionConversion.converted++;
    return normalizeScipDocumentPositions(document, source, sourceEncoding);
  });

  const declarationRecovery = context.scipScope
    ? recoverCHeaderDeclarations(
        allDocuments,
        (document) => readCachedSource(context, resolve(rootDir, document.relativePath)),
        (document) => inferLoreLanguage(document.language, document.relativePath, cFamilyEvidence),
      )
    : { files: 0, declarations: 0 };

  recordScipRunProvenance(
    context,
    loadDiagnostics,
    parsedIndexes,
    coveredFilesByIndex,
    selectedByRelPath,
    cFamilyEvidence,
    positionConversion,
    declarationRecovery,
  );
  recordCppReproducibilityMetadata(
    context,
    loadDiagnostics,
    parsedIndexes,
    allDocuments,
    mergeResult.stats,
    cFamilyEvidence,
    positionConversion,
  );
  context.log.indexing('scip-indexer: loaded index', {
    documents: totalDocuments,
    uniqueDocuments: allDocuments.length,
    externalSymbols: totalExternalSymbols,
    documentMerge: mergeResult.stats.semantics,
    duplicateDocuments: mergeResult.stats.duplicateDocuments,
    mergedFiles: mergeResult.stats.mergedFiles,
    mergeFastPath: mergeResult.stats.fastPath,
    skippedDocuments: mergeResult.stats.skippedDocuments
      + (mergeResult.documents.length - scopedDocuments.length),
  });

  return { allDocuments, cFamilyEvidence };
}

function selectDocumentDefinitions(
  doc: ScipDocument,
  absPath: string,
  symbolDefinitions: ReadonlyMap<string, ScipDefinitionLocation>,
): Map<string, DocumentDefinitionLoc> {
  const docDefs = new Map<string, DocumentDefinitionLoc>();
  const defOccs: Array<{
    symbol: string;
    line: number;
    character: number;
    endCharacter: number;
    enclosingRange: number[];
    symbolRoles: number;
  }> = [];

  for (const occ of doc.occurrences) {
    if ((occ.symbolRoles & SymbolRole.Definition) === 0) continue;
    if (!occ.symbol || occ.symbol.startsWith('local ')) continue;
    const endChar = occ.range.length === 4 ? (occ.range[3] ?? 0) : (occ.range[2] ?? 0);
    defOccs.push({
      symbol: occ.symbol,
      line: occ.range[0] ?? 0,
      character: occ.range[1] ?? 0,
      endCharacter: endChar,
      enclosingRange: [...occ.enclosingRange],
      symbolRoles: occ.symbolRoles,
    });
  }
  defOccs.sort((a, b) => a.line - b.line);

  for (const occ of defOccs) {
    const { symbol, line, character, endCharacter, enclosingRange, symbolRoles: occRoles } = occ;
    let startLine = line;
    let startCharacter = character;
    let endLine = line;
    let spanEndCharacter = endCharacter;
    if (enclosingRange.length >= 4) {
      startLine = enclosingRange[0] ?? line;
      startCharacter = enclosingRange[1] ?? character;
      endLine = enclosingRange[2] ?? line;
      spanEndCharacter = enclosingRange[3] ?? endCharacter;
    } else if (enclosingRange.length === 3) {
      startLine = enclosingRange[0] ?? line;
      startCharacter = enclosingRange[1] ?? character;
      endLine = startLine;
      spanEndCharacter = enclosingRange[2] ?? endCharacter;
    }

    const existingDef = docDefs.get(symbol);
    const isForwardDefinition = (occRoles & SymbolRole.ForwardDefinition) !== 0;
    const existingIsForward = existingDef
      ? (existingDef.symbolRoles & SymbolRole.ForwardDefinition) !== 0
      : false;
    const canonical = symbolDefinitions.get(symbol);
    const isCanonical = canonical?.filePath === absPath
      && canonical.line === line
      && canonical.character === character;
    const existingIsCanonical = existingDef !== undefined
      && canonical?.filePath === absPath
      && canonical.line === existingDef.line
      && canonical.character === existingDef.character;
    const sameDefinitionClass = existingDef !== undefined
      && existingIsForward === isForwardDefinition;
    const isEarlierStablePosition = existingDef !== undefined
      && (line < existingDef.line
        || (line === existingDef.line && character < existingDef.character));

    if (
      !existingDef
      || (isCanonical && !existingIsCanonical)
      || (!existingIsCanonical && existingIsForward && !isForwardDefinition)
      || (!existingIsCanonical && sameDefinitionClass && isEarlierStablePosition)
    ) {
      docDefs.set(symbol, {
        line,
        character,
        endCharacter,
        startLine,
        startCharacter,
        endLine,
        spanEndCharacter,
        symbolRoles: occRoles,
      });
    }
  }
  return docDefs;
}

function resolveParentLoreId(
  symInfo: ScipSymbolInformation,
  localSymbolIds: ReadonlyMap<string, number>,
  scipToLoreId: ReadonlyMap<string, number>,
): number | null {
  if (symInfo.enclosingSymbol) {
    const enclosingId = localSymbolIds.get(symInfo.enclosingSymbol)
      ?? scipToLoreId.get(symInfo.enclosingSymbol);
    if (enclosingId !== undefined) return enclosingId;
  }
  let candidateScip = extractParentScipSymbol(symInfo.symbol);
  while (candidateScip) {
    const id = localSymbolIds.get(candidateScip) ?? scipToLoreId.get(candidateScip);
    if (id !== undefined) return id;
    candidateScip = extractParentScipSymbol(candidateScip);
  }
  return null;
}

function ingestFilesSymbolsAndImports(
  context: PipelineContext,
  allDocuments: readonly ScipDocument[],
  cFamilyEvidence: CFamilyLanguageEvidence,
  symbolDefinitions: ReadonlyMap<string, ScipDefinitionLocation>,
): ScipIngestionState {
  const { db, branch, layer, generation } = context;
  const rootDir = context.walkerConfig.rootDir;

  const insertFile = db.prepare(
    `INSERT INTO files (path, branch, language, size_bytes, last_hash, source, layer, generation, unit_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertSymbol = db.prepare(
    `INSERT INTO symbols (file_id, name, kind, start_line, start_character, end_line, end_character, selection_line, selection_character, signature, doc_comment, resolved_type_signature, resolved_return_type, definition_uri, definition_path, is_exported, parent_symbol_id, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertImport = db.prepare(
    `INSERT INTO file_imports
       (file_id, raw_import, resolved_id, resolution_method, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const selectExistingFile = db.prepare(
    'SELECT id FROM files WHERE path = ? AND branch = ? AND layer = ? AND generation = ?',
  );
  const deleteExistingFile = createFileDeleter(db);
  const updateDuplicateImport = db.prepare(
    `UPDATE file_imports
     SET resolved_id = ?, resolution_method = 'scip_definition'
     WHERE file_id = ? AND raw_import = ?`,
  );

  const state: ScipIngestionState = {
    fileIdMap: new Map(),
    fileUnitMap: new Map(),
    coveredFiles: new Set(),
    scipToLoreId: new Map(),
    scipToLoreName: new Map(),
    documentSymbolIds: new Map(),
    symbolRows: new Map(),
    recoveredSpans: 0,
  };

  const processDocumentBatch = db.transaction((documents: readonly ScipDocument[], start: number, end: number) => {
    for (let documentIndex = start; documentIndex < end; documentIndex++) {
      const doc = documents[documentIndex]!;
      const absPath = resolve(rootDir, doc.relativePath);
      const loreLang = inferLoreLanguage(doc.language, doc.relativePath, cFamilyEvidence);
      if (!loreLang) continue;

      const source = readCachedSource(context, absPath, doc.text);
      if (source === undefined) continue;

      const sizeBytes = Buffer.byteLength(source, 'utf8');
      const hash = crypto.createHash('sha256').update(source).digest('hex');
      let sourceSpanResolver: CSourceSpanResolver | null = null;
      const getSourceSpanResolver = (): CSourceSpanResolver | null => {
        if (loreLang !== 'c' && loreLang !== 'cpp' && loreLang !== 'go') return null;
        sourceSpanResolver ??= new CSourceSpanResolver(source, doc.positionEncoding, {}, loreLang);
        return sourceSpanResolver;
      };

      const existing = selectExistingFile.get(absPath, branch, layer, generation) as
        | { id: number } | undefined;
      if (existing) {
        deleteExistingFile(existing.id);
      }

      const fileUnit = context.projectUnits?.fileToUnit.get(absPath)
        ?? (() => {
          try {
            return context.projectUnits?.fileToUnit.get(fs.realpathSync(absPath));
          } catch {
            return undefined;
          }
        })();
      const unitId = fileUnit ? (context.unitRowIds?.get(fileUnit.id) ?? null) : null;
      const fileInfo = insertFile.run(absPath, branch, loreLang, sizeBytes, hash, source, layer, generation, unitId) as { lastInsertRowid: number | bigint };
      const fileId = Number(fileInfo.lastInsertRowid);
      state.fileIdMap.set(absPath, fileId);
      state.fileUnitMap.set(absPath, unitId);
      state.coveredFiles.add(absPath);

      const localSymbolIds = new Map<string, number>();
      const docDefs = selectDocumentDefinitions(doc, absPath, symbolDefinitions);
      const insertableSymbols = doc.symbols
        .filter(si => si.symbol && !si.symbol.startsWith('local ') && docDefs.has(si.symbol))
        .sort((a, b) => descriptorDepth(a.symbol) - descriptorDepth(b.symbol));
      const sourceLines = source.split('\n');
      const explicitExports = collectFileExplicitExports(loreLang, source);

      for (const symInfo of insertableSymbols) {
        const defLoc = docDefs.get(symInfo.symbol)!;
        let name = symInfo.displayName || extractNameFromScipSymbol(symInfo.symbol);
        const firstDoc = symInfo.documentation[0] ?? '';
        const kind = inferKindFromScipSymbol(symInfo.symbol, firstDoc.toLowerCase(), symInfo.kind);

        let symbolStartLine = defLoc.startLine;
        let symbolEndLine = defLoc.endLine;
        if ((loreLang === 'c' || loreLang === 'cpp' || loreLang === 'go') && symbolEndLine <= symbolStartLine) {
          const resolver = getSourceSpanResolver();
          const isBraceBlockKind = kind === 'function' || kind === 'method' || kind === 'constructor'
            || kind === 'class' || kind === 'interface' || kind === 'enum'
            || (loreLang === 'go' && kind === 'type_alias');
          const inferredSpan = (loreLang === 'c' || loreLang === 'cpp') && kind === 'macro'
            ? resolver?.findMacroSpan(defLoc.line) ?? null
            : isBraceBlockKind
              ? resolver?.findBraceDelimitedSpan(defLoc.line, defLoc.character, kind) ?? null
              : null;
          if (inferredSpan && inferredSpan.endLine > symbolEndLine) {
            symbolStartLine = inferredSpan.startLine;
            symbolEndLine = inferredSpan.endLine;
            defLoc.spanEndCharacter = inferredSpan.endCharacter;
            state.recoveredSpans++;
          }
        }

        if ((kind === 'constant' || kind === 'macro') && /:\d+$/.test(name)) {
          const token = getSourceSpanResolver()?.sliceRange([
            defLoc.line,
            defLoc.character,
            defLoc.endCharacter,
          ]);
          if (token) name = token;
        }

        if (kind === 'parameter' || kind === 'module') continue;

        const signature = extractSignatureFromDoc(firstDoc);
        const docComment = symInfo.documentation.slice(1).join('\n').trim() || null;
        const resolvedTypeSig = signature || null;
        const resolvedReturnType = extractReturnType(resolvedTypeSig);

        const isForwardDef = (defLoc.symbolRoles & SymbolRole.ForwardDefinition) !== 0;
        let defPath = absPath;
        if (isForwardDef) {
          const canonicalDef = symbolDefinitions.get(symInfo.symbol);
          if (canonicalDef && canonicalDef.filePath !== absPath) {
            defPath = canonicalDef.filePath;
          }
        }
        const definitionUri = pathToFileURL(defPath).toString();
        const parentLoreId = resolveParentLoreId(symInfo, localSymbolIds, state.scipToLoreId);

        const isExported = inferIsExported({
          language: loreLang,
          name,
          kind,
          parentSymbolId: parentLoreId,
          sourceLine: sourceLines[symbolStartLine] ?? sourceLines[defLoc.line] ?? '',
          signature,
          isForwardDeclaration: isForwardDef,
          filePath: absPath,
          explicitExports,
        });

        const info = insertSymbol.run(
          fileId, name, kind,
          symbolStartLine, defLoc.startCharacter,
          symbolEndLine, defLoc.spanEndCharacter,
          defLoc.line, defLoc.character,
          signature || null, docComment,
          resolvedTypeSig, resolvedReturnType, definitionUri, defPath,
          isExported,
          parentLoreId,
          layer, generation,
        ) as { lastInsertRowid: number | bigint };
        const loreId = Number(info.lastInsertRowid);
        localSymbolIds.set(symInfo.symbol, loreId);
        state.documentSymbolIds.set(documentSymbolKey(absPath, symInfo.symbol), loreId);
        let rows = state.symbolRows.get(symInfo.symbol);
        if (!rows) {
          rows = [];
          state.symbolRows.set(symInfo.symbol, rows);
        }
        rows.push({
          id: loreId,
          filePath: absPath,
          line: defLoc.line,
          character: defLoc.character,
          name,
          isForward: isForwardDef,
          unitId,
        });

        const canonical = symbolDefinitions.get(symInfo.symbol);
        const isCanonical = canonical?.filePath === absPath
          && canonical.line === defLoc.line
          && canonical.character === defLoc.character;
        if (isCanonical || !state.scipToLoreId.has(symInfo.symbol)) {
          state.scipToLoreId.set(symInfo.symbol, loreId);
          state.scipToLoreName.set(symInfo.symbol, name);
        }
      }

      // Insert imports (from Import-role occurrences)
      const seenImports = new Map<string, number | null>();
      for (const occ of doc.occurrences) {
        if ((occ.symbolRoles & SymbolRole.Import) === 0 || !occ.symbol) continue;
        const parts = occ.symbol.split(' ');
        const rawImport = parts.length >= 4 ? parts[3]! : occ.symbol;
        if (!rawImport) continue;

        const defLoc = symbolDefinitions.get(occ.symbol);
        const resolvedFileId = defLoc ? (state.fileIdMap.get(defLoc.filePath) ?? null) : null;

        if (seenImports.has(rawImport)) {
          if (resolvedFileId && !seenImports.get(rawImport)) {
            seenImports.set(rawImport, resolvedFileId);
            updateDuplicateImport.run(resolvedFileId, fileId, rawImport);
          }
        } else {
          seenImports.set(rawImport, resolvedFileId);
          insertImport.run(
            fileId,
            rawImport,
            resolvedFileId,
            resolvedFileId ? 'scip_definition' : 'unresolved',
            layer,
            generation,
          );
        }
      }

      doc.text = '';
    }
  });

  for (let batchStart = 0; batchStart < allDocuments.length; batchStart += SCIP_BATCH_SIZE) {
    throwIfPipelineCancelled(context);
    processDocumentBatch(
      allDocuments,
      batchStart,
      Math.min(batchStart + SCIP_BATCH_SIZE, allDocuments.length),
    );
  }

  return state;
}

function rebuildCanonicalSymbolMap(
  symbolRows: ReadonlyMap<string, readonly SymbolRowRecord[]>,
  symbolDefinitions: ReadonlyMap<string, ScipDefinitionLocation>,
  scipToLoreId: Map<string, number>,
  scipToLoreName: Map<string, string>,
): void {
  for (const [scipSymbol, rows] of symbolRows) {
    const canonical = symbolDefinitions.get(scipSymbol);
    const matchingCanonical = canonical
      ? rows.filter((row) => row.filePath === canonical.filePath
          && row.line === canonical.line
          && row.character === canonical.character)
      : [];
    const candidates = matchingCanonical.length > 0 ? matchingCanonical : rows;
    const selected = [...candidates].sort((left, right) =>
      compareStableText(left.filePath, right.filePath)
        || left.line - right.line
        || left.character - right.character
        || left.id - right.id,
    )[0];
    if (!selected) continue;
    scipToLoreId.set(scipSymbol, selected.id);
    scipToLoreName.set(scipSymbol, selected.name);
  }
}

function insertScipRelationships(
  context: PipelineContext,
  allDocuments: readonly ScipDocument[],
  state: ScipIngestionState,
  symbolInfoMap: ReadonlyMap<string, ScipSymbolInformation>,
  symbolDefinitions: ReadonlyMap<string, ScipDefinitionLocation>,
): void {
  const { db, layer, generation } = context;
  const rootDir = context.walkerConfig.rootDir;
  const insertRelationship = db.prepare(
    `INSERT INTO symbol_relationships (file_id, source_symbol_id, target_symbol_name, relationship_type, line, character, resolution_method, definition_uri, definition_path, definition_line, definition_character, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateRelationshipTarget = db.prepare(
    `UPDATE symbol_relationships SET target_symbol_id = ?
     WHERE file_id = ? AND source_symbol_id = ?
       AND target_symbol_name = ? AND relationship_type = ?`,
  );

  const run = db.transaction((documents: readonly ScipDocument[]) => {
    for (const doc of documents) {
      const absPath = resolve(rootDir, doc.relativePath);
      const fileId = state.fileIdMap.get(absPath);
      if (!fileId) continue;
      const referencingUnitId = state.fileUnitMap.get(absPath) ?? null;
      for (const symInfo of doc.symbols) {
        if (!symInfo.symbol || symInfo.relationships.length === 0) continue;
        const localSourceId = state.documentSymbolIds.get(documentSymbolKey(absPath, symInfo.symbol));
        const sourceId = localSourceId ?? state.scipToLoreId.get(symInfo.symbol) ?? null;
        const sourceRow = localSourceId === undefined
          ? undefined
          : state.symbolRows.get(symInfo.symbol)?.find((row) => row.id === localSourceId);

        for (const rel of symInfo.relationships) {
          if (!rel.symbol) continue;
          let relType: string | null = null;
          if (rel.isImplementation) {
            const targetInfo = symbolInfoMap.get(rel.symbol);
            const targetKind = targetInfo
              ? inferKindFromScipSymbol(
                  rel.symbol,
                  (targetInfo.documentation[0] ?? '').toLowerCase(),
                  targetInfo.kind,
                )
              : null;
            relType = targetKind === 'class' ? 'extends' : 'implements';
          } else if (rel.isTypeDefinition) {
            relType = 'type_definition';
          } else if (rel.isDefinition) {
            relType = 'defines';
          }
          if (!relType) continue;

          const canonicalTargetId = state.scipToLoreId.get(rel.symbol) ?? null;
          const resolvedTarget = resolveScipReferenceTarget(
            absPath,
            state.symbolRows.get(rel.symbol),
            canonicalTargetId,
            referencingUnitId,
          );
          const targetId = resolvedTarget?.id ?? canonicalTargetId;
          const targetName = resolvedTarget?.name
            ?? state.scipToLoreName.get(rel.symbol)
            ?? extractNameFromScipSymbol(rel.symbol);
          const sourceDef = symbolDefinitions.get(symInfo.symbol);
          const targetDef = resolvedTarget
            ? { filePath: resolvedTarget.filePath, line: resolvedTarget.line, character: resolvedTarget.character }
            : symbolDefinitions.get(rel.symbol);
          const relDefUri = targetDef ? pathToFileURL(targetDef.filePath).toString() : null;

          insertRelationship.run(
            fileId,
            sourceId,
            targetName,
            relType,
            sourceRow?.line ?? sourceDef?.line ?? null,
            sourceRow?.character ?? sourceDef?.character ?? null,
            targetId ? 'scip_definition' : 'unresolved',
            relDefUri,
            targetDef?.filePath ?? null,
            targetDef?.line ?? null,
            targetDef?.character ?? null,
            layer,
            generation,
          );
          if (targetId) {
            updateRelationshipTarget.run(targetId, fileId, sourceId, targetName, relType);
          }
        }
      }
    }
  });
  run(allDocuments);
}

function ingestDocumentReferences(
  context: PipelineContext,
  allDocuments: readonly ScipDocument[],
  state: ScipIngestionState,
  symbolInfoMap: ReadonlyMap<string, ScipSymbolInformation>,
  symbolDefinitions: ReadonlyMap<string, ScipDefinitionLocation>,
  internalPrefixes: ReadonlySet<string>,
): void {
  const { db, branch, layer, generation, log } = context;
  const rootDir = context.walkerConfig.rootDir;

  const insertCallRef = db.prepare(
    `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_character, call_kind, resolution_method, resolved_type_signature, resolved_return_type, definition_uri, definition_path, definition_line, definition_character, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertTypeRef = db.prepare(
    `INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_kind, ref_line, ref_character, resolution_method, resolved_type_signature, definition_uri, definition_path, definition_line, definition_character, layer, generation)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const fileSymbolSpans = buildContainmentIndex(
    db.prepare(
      `SELECT s.id, s.file_id, s.start_line, s.end_line
       FROM symbols s
       JOIN files f ON f.id = s.file_id
       WHERE f.branch = ?
         AND s.layer = ?
         AND s.generation = ?
       ORDER BY s.file_id, (s.end_line - s.start_line) ASC`,
    ).iterate(branch, layer, generation) as IterableIterator<{
      id: number;
      file_id: number;
      start_line: number;
      end_line: number;
    }>,
  );

  let refsInserted = 0;
  let refsExternal = 0;
  let refsNoCaller = 0;
  let refsLocal = 0;
  let refsSkippedNonCall = 0;
  let typeRefsInserted = 0;

  const processRefBatch = db.transaction((documents: readonly ScipDocument[], start: number, end: number) => {
    for (let documentIndex = start; documentIndex < end; documentIndex++) {
      const doc = documents[documentIndex]!;
      const absPath = resolve(rootDir, doc.relativePath);
      const fileId = state.fileIdMap.get(absPath);
      if (!fileId) continue;
      const referencingUnitId = state.fileUnitMap.get(absPath) ?? null;

      for (const occ of doc.occurrences) {
        if ((occ.symbolRoles & SymbolRole.Definition) !== 0 || !occ.symbol) continue;
        if (occ.symbol.startsWith('local ')) {
          refsLocal++;
          continue;
        }

        const refKind = classifyScipReference(occ.symbol, occ.syntaxKind);
        const line = occ.range[0] ?? 0;
        const character = occ.range[1] ?? 0;
        if (refKind === 'skip') {
          refsSkippedNonCall++;
          continue;
        }

        const callerId = findContainingSymbol(fileSymbolSpans, fileId, line);
        if (!callerId) {
          refsNoCaller++;
          continue;
        }

        const canonicalId = state.scipToLoreId.get(occ.symbol) ?? null;
        const resolvedTarget = resolveScipReferenceTarget(
          absPath,
          state.symbolRows.get(occ.symbol),
          canonicalId,
          referencingUnitId,
        );
        const calleeId = resolvedTarget?.id ?? canonicalId;
        const calleeName = resolvedTarget?.name ?? state.scipToLoreName.get(occ.symbol) ?? extractNameFromScipSymbol(occ.symbol);
        const isExternal = !calleeId && isExternalSymbol(occ.symbol, internalPrefixes);
        const method = calleeId ? 'scip_definition' : (isExternal ? 'external_definition' : 'unresolved');
        const refDef = resolvedTarget
          ? { filePath: resolvedTarget.filePath, line: resolvedTarget.line, character: resolvedTarget.character }
          : symbolDefinitions.get(occ.symbol);
        const refInfo = symbolInfoMap.get(occ.symbol);
        const refSig = refInfo ? extractSignatureFromDoc(refInfo.documentation[0] ?? '') || null : null;
        const refDefUri = refDef ? pathToFileURL(refDef.filePath).toString() : null;

        if (refKind === 'type') {
          insertTypeRef.run(
            fileId, callerId, calleeId ?? null,
            calleeName, normalizeTypeName(calleeName), 'other',
            line, character, method, refSig,
            refDefUri, refDef?.filePath ?? null, refDef?.line ?? null, refDef?.character ?? null,
            layer, generation,
          );
          typeRefsInserted++;
        } else {
          insertCallRef.run(
            callerId, fileId, calleeId ?? null, calleeName,
            line, character, 'direct', method, refSig, extractReturnType(refSig),
            refDefUri, refDef?.filePath ?? null, refDef?.line ?? null, refDef?.character ?? null,
            layer, generation,
          );
          refsInserted++;
          if (isExternal) refsExternal++;
        }
      }
    }
  });

  for (let batchStart = 0; batchStart < allDocuments.length; batchStart += SCIP_BATCH_SIZE) {
    throwIfPipelineCancelled(context);
    processRefBatch(
      allDocuments,
      batchStart,
      Math.min(batchStart + SCIP_BATCH_SIZE, allDocuments.length),
    );
  }

  log.indexing('scip-indexer: refs inserted', {
    callRefs: refsInserted,
    typeRefs: typeRefsInserted,
    external: refsExternal,
    noCaller: refsNoCaller,
    skippedLocal: refsLocal,
    skippedNonCall: refsSkippedNonCall,
  });
}

// ─── Test-visible & helper re-exports ───────────────────────────────────────
// Re-exported from helper modules for unit testing.  Not part of the public API.

export {
  buildContainmentIndex,
  buildInternalPrefixes,
  buildSymbolDefinitionMap,
  findContainingSymbol,
  isExternalSymbol,
  resolveScipReferenceTarget,
  SymbolSpanIndex,
  type ScipReferenceCandidate,
  type SymbolSpan,
  inferKindFromScipSymbol as _inferKindFromScipSymbol,
  inferLoreLanguage as _inferLoreLanguage,
  classifyScipReference as _classifyScipReference,
  extractNameFromScipSymbol as _extractNameFromScipSymbol,
  extractParentTypeSymbol as _extractParentTypeSymbol,
  extractMethodDescriptor as _extractMethodDescriptor,
  extractParentScipSymbol as _extractParentScipSymbol,
};
