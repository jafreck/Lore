/**
 * @module validation/index-health
 *
 * SQL-backed index health reporting and policy enforcement.
 *
 * Orchestrates schema inspection, queries (`./queries.ts`), policy rules
 * (`./rules.ts`), SCIP scope validation, and terminal report formatting.
 */

import { extname, resolve } from 'node:path';
import type Database from 'better-sqlite3';
import { openReadOnly } from '../db/read-only.js';
import { clampInt } from '../db/queries/helpers.js';
import {
  inspectLoreSchema,
  tableHasColumns,
  type LoreSchemaInspection,
} from '../db/schema-info.js';
import {
  nullableStorageCharacterToPresentation,
  storageLineToPresentation,
} from '../source-coordinates.js';
import {
  resolveIndexValidationPolicy,
  type IndexValidationPolicy,
} from './config.js';
import { evaluateRequiredFacts } from './required-facts.js';
import { validateScipScope } from './scip-scope.js';
import {
  aggregateCoverage,
  aggregateCoverageBy,
  aggregateCoverageByUnit,
  aggregateRelationshipCoverage,
  aggregateResolutionMethods,
  applyCandidateProvenance,
  buildSpanEntityMetrics,
  classifyInternalImports,
  countBy,
  countRowsByFileLanguage,
  detailObject,
  emptyCoverage,
  excessCount,
  invalidSpanReason,
  ratio,
  readCandidateBranch,
  readDuplicatePaths,
  readDuplicateSymbols,
  readFileCoverage,
  readFreshness,
  readInternalUnresolved,
  readOnlyBranch,
  readProvenance,
  readResolutionMethods,
  readSpanRows,
  readUtf16LineLengths,
  referenceCoverage,
} from './queries.js';
import {
  evaluateGeneralHealth,
  evaluateRequiredGlobs,
  evaluateThresholds,
  pathSelected,
  relativeIndexPath,
} from './rules.js';
import {
  IndexValidationError,
  type CoverageMetrics,
  type DuplicatePathSample,
  type DuplicateSymbolSample,
  type FileHealthSample,
  type ImportCoverage,
  type IndexHealthIssue,
  type IndexHealthReport,
  type IndexRunInfo,
  type IndexValidationTarget,
  type IndexerDiagnosticInfo,
  type IndexerRunInfo,
  type InternalFileCoverageRow,
  type ReferenceCoverage,
  type ResolutionMethodMetric,
  type SpanHealthSample,
  type SpanRow,
  type UnitCoverageMetrics,
  type UnresolvedInternalSample,
  type ValidateIndexOptions,
} from './types.js';

export {
  IndexValidationError,
  type CoverageMetrics,
  type DuplicatePathSample,
  type DuplicateSymbolSample,
  type FileHealthSample,
  type ImportCoverage,
  type IndexHealthIssue,
  type IndexHealthReport,
  type IndexRunInfo,
  type IndexValidationTarget,
  type IndexerDiagnosticInfo,
  type IndexerRunInfo,
  type ReferenceCoverage,
  type ResolutionMethodMetric,
  type SpanHealthSample,
  type UnitCoverageMetrics,
  type UnresolvedInternalSample,
  type ValidateIndexOptions,
};

/** Validate an index file or an already-open database handle. */
export function validateIndex(
  target: IndexValidationTarget,
  options: ValidateIndexOptions = {},
): IndexHealthReport {
  const owned = typeof target === 'string';
  const db = owned ? openReadOnly(target, { allowIncompatibleSchema: true }) : target;
  try {
    return validateOpenDatabase(db, options);
  } finally {
    if (owned) db.close();
  }
}

/** Return the root persisted by the latest relevant index run, if run metadata exists. */
export function readRecordedIndexRoot(
  target: IndexValidationTarget,
  branch?: string,
): string | undefined {
  const owned = typeof target === 'string';
  const db = owned ? openReadOnly(target, { allowIncompatibleSchema: true }) : target;
  try {
    if (!tableHasColumns(
      db,
      'index_runs',
      branch === undefined ? ['root_dir', 'started_at'] : ['root_dir', 'started_at', 'branch'],
    )) return undefined;
    const row = (branch === undefined
      ? db.prepare(
          `SELECT root_dir FROM index_runs
           ORDER BY started_at DESC, rowid DESC LIMIT 1`,
        ).get()
      : db.prepare(
          `SELECT root_dir FROM index_runs WHERE branch = ?
           ORDER BY started_at DESC, rowid DESC LIMIT 1`,
        ).get(branch)) as { root_dir: string } | undefined;
    return row?.root_dir;
  } finally {
    if (owned) db.close();
  }
}

function validateOpenDatabase(
  db: Database.Database,
  options: ValidateIndexOptions,
): IndexHealthReport {
  const databaseSchema = inspectLoreSchema(db);
  if (databaseSchema.status !== 'current') {
    return incompatibleSchemaReport(options, databaseSchema);
  }

  const explicitPolicy: IndexValidationPolicy = {
    ...policyFieldsFromOptions(options),
    ...(options.policy ?? {}),
    ...(options.profile !== undefined && { profile: options.profile }),
  };
  const policy = resolveIndexValidationPolicy({}, explicitPolicy);
  const maxSamples = normalizeSampleLimit(options.maxSamples);
  const candidateBranch = options.branch === undefined
    ? readCandidateBranch(db, options.candidateGeneration, options.candidateRunId)
    : undefined;
  let provenance = readProvenance(db, options.branch ?? candidateBranch);
  const branch = options.branch
    ?? candidateBranch
    ?? provenance.latestRun?.branch
    ?? readOnlyBranch(db);
  if (options.branch === undefined && branch !== undefined) {
    provenance = readProvenance(db, branch);
  }
  applyCandidateProvenance(provenance, options);
  const rootDir = options.rootDir
    ? resolve(options.rootDir)
    : provenance.latestRun?.rootDir ?? provenance.latestBaselineRun?.rootDir ?? null;

  const rows = readFileCoverage(db, branch).map((row): InternalFileCoverageRow => ({
    ...row,
    extension: extname(row.path).toLowerCase() || '(none)',
    relativePath: relativeIndexPath(rootDir, row.path),
    unitKey: row.unit_key ?? null,
    unitRoot: row.unit_root ?? null,
    unitEcosystem: row.unit_ecosystem ?? null,
    unitTier: row.unit_tier === 'best-effort' ? 'best-effort' : 'required',
  }));
  const issues: IndexHealthIssue[] = [];
  const scipScope = validateScipScope({
    requested: options.scipScope,
    walkerConfig: options.walkerConfig,
    rootDir,
    migrationGrade: policy.profile === 'migration-grade',
    provenance,
    files: rows,
    issues,
  });
  provenance.scipScope = scipScope;
  const scopePaths = scipScope
    ? new Set(scipScope.effectiveFiles.map((file) => resolve(scipScope.rootDir, file.path)))
    : null;
  const selected = rows.filter((row) => (!scopePaths || scopePaths.has(row.path)) && pathSelected(row.relativePath, policy));
  const selectedIds = new Set(selected.map((row) => row.id));
  const selectedPaths = new Set(selected.map((row) => row.path));
  const byId = new Map(selected.map((row) => [row.id, row]));

  const overall = aggregateCoverage(selected);
  const byLanguage = aggregateCoverageBy(selected, (row) => row.language);
  const byExtension = aggregateCoverageBy(selected, (row) => row.extension);
  const byUnit = aggregateCoverageByUnit(selected);
  const symbolLessRows = selected.filter((row) => row.symbols === 0);
  const symbolLessSamples = symbolLessRows.slice(0, maxSamples).map(toFileSample);

  const allSpanRows = readSpanRows(db, branch)
    .filter((row) => selectedIds.has(row.file_id));
  const spanFileIds = new Set(allSpanRows.map((row) => row.file_id));
  const utf16LineLengths = readUtf16LineLengths(db, branch, spanFileIds);
  const invalidReasons = new Map<SpanRow, string | null>();
  for (const row of allSpanRows) {
    invalidReasons.set(row, invalidSpanReason(row, utf16LineLengths.get(row.file_id)));
  }
  const invalidSpanRows = allSpanRows.filter((row) => invalidReasons.get(row) !== null);
  const spanSamples = invalidSpanRows.slice(0, maxSamples).flatMap((span): SpanHealthSample[] => {
    const file = byId.get(span.file_id);
    const reason = invalidReasons.get(span);
    return file && reason ? [{ ...toFileSample(file), entity: span.entity, id: span.id, reason }] : [];
  });
  const spansByEntity = buildSpanEntityMetrics(allSpanRows, invalidSpanRows);

  const pathDuplicates = readDuplicatePaths(db, branch)
    .filter((duplicate) => selectedPaths.has(duplicate.path));
  const symbolDuplicates = readDuplicateSymbols(db, branch)
    .filter((duplicate) => selectedIds.has(duplicate.file_id));
  const duplicateSymbolSamples = symbolDuplicates.slice(0, maxSamples).flatMap((duplicate) => {
    const file = byId.get(duplicate.file_id);
    return file ? [{
      ...toFileSample(file),
      name: duplicate.name,
      kind: duplicate.kind,
      count: duplicate.count,
      startLine: storageLineToPresentation(duplicate.start_line),
      startCharacter: nullableStorageCharacterToPresentation(duplicate.start_character),
    }] : [];
  });

  const methodRows = readResolutionMethods(db, branch)
    .filter((row) => selectedIds.has(row.file_id));
  const resolutionMethods = aggregateResolutionMethods(methodRows);
  const relationshipCoverage = aggregateRelationshipCoverage(methodRows);

  const internalUnresolved = readInternalUnresolved(db, branch)
    .filter((row) => selectedIds.has(row.file_id));
  internalUnresolved.push(...classifyInternalImports(db, branch, selected, rows));
  const unresolvedSamples = internalUnresolved.slice(0, maxSamples).flatMap((item) => {
    const file = byId.get(item.file_id);
    return file ? [{
      ...toFileSample(file),
      entity: item.entity,
      id: item.id,
      target: item.target,
      reason: item.reason,
    }] : [];
  });
  const unresolvedByEntity = countBy(internalUnresolved, (row) => row.entity);

  const freshness = readFreshness(
    db,
    branch,
    options.candidateGeneration,
    options.candidateRunId,
  );
  if (options.candidateGeneration !== undefined
    && freshness.pendingGeneration === options.candidateGeneration) {
    freshness.pendingGeneration = null;
  }
  const invalidByLanguage = countRowsByFileLanguage(invalidSpanRows, byId);
  const duplicatesByLanguage = countRowsByFileLanguage(symbolDuplicates, byId, 'count');
  const unresolvedByLanguage = countRowsByFileLanguage(internalUnresolved, byId);

  evaluateGeneralHealth({
    policy,
    rows,
    selected,
    symbolLessRows,
    invalidSpanRows,
    pathDuplicates,
    symbolDuplicates,
    internalUnresolved,
    provenance,
    freshness,
    rootDir,
    branch,
    issues,
  });
  evaluateRequiredGlobs(policy, selected, issues);
  try {
    const recordedPolicy = detailObject(provenance.latestBaselineRun?.config, 'validation') ?? {};
    evaluateRequiredFacts(db, selected, resolveIndexValidationPolicy(recordedPolicy, policy), issues);
  } catch (error) {
    issues.push({
      severity: 'error', code: 'REQUIRED_FACTS_INVALID',
      message: `Cannot validate recorded semantic requirements: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  const requiredSelected = selected.filter((row) => row.unitTier !== 'best-effort');
  const thresholdOverall = requiredSelected.length > 0
    ? aggregateCoverage(requiredSelected)
    : overall;
  const thresholdIds = requiredSelected.length > 0
    ? new Set(requiredSelected.map((row) => row.id))
    : selectedIds;
  const thresholdInvalidSpans = requiredSelected.length > 0
    ? invalidSpanRows.filter((row) => thresholdIds.has(row.file_id)).length
    : invalidSpanRows.length;
  const thresholdDuplicateSymbols = requiredSelected.length > 0
    ? excessCount(symbolDuplicates.filter((row) => thresholdIds.has(row.file_id)))
    : excessCount(symbolDuplicates);
  const thresholdUnresolvedInternal = requiredSelected.length > 0
    ? internalUnresolved.filter((row) => thresholdIds.has(row.file_id)).length
    : internalUnresolved.length;
  evaluateThresholds('overall', thresholdOverall, policy.thresholds, {
    invalidSpans: thresholdInvalidSpans,
    duplicateSymbols: thresholdDuplicateSymbols,
    unresolvedInternal: thresholdUnresolvedInternal,
  }, issues);
  for (const [language, thresholds] of Object.entries(policy.languages)) {
    evaluateThresholds(`language:${language}`, byLanguage[language] ?? emptyCoverage(), thresholds, {
      invalidSpans: invalidByLanguage[language] ?? 0,
      duplicateSymbols: duplicatesByLanguage[language] ?? 0,
      unresolvedInternal: unresolvedByLanguage[language] ?? 0,
    }, issues);
  }

  if (options.expectedHeadSha !== undefined
    && freshness.baselineHeadSha !== options.expectedHeadSha) {
    issues.push({
      severity: 'error',
      code: 'SOURCE_REVISION_MISMATCH',
      message: `Lore baseline revision ${freshness.baselineHeadSha ?? 'unknown'} does not match expected source HEAD ${options.expectedHeadSha}.`,
    });
  }

  if (policy.failOnWarnings && issues.some((issue) => issue.severity === 'warning')) {
    issues.push({
      severity: 'error',
      code: 'WARNINGS_DISALLOWED',
      message: 'Validation policy rejects warnings.',
    });
  }
  const warnings = issues.filter((issue) => issue.severity === 'warning');
  const errors = issues.filter((issue) => issue.severity === 'error');
  const ok = errors.length === 0;

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ok,
    status: ok ? (warnings.length > 0 ? 'degraded' : 'healthy') : 'invalid',
    profile: policy.profile,
    databaseSchema,
    rootDir,
    branch: branch ?? null,
    selection: {
      includeGlobs: policy.includeGlobs,
      excludeGlobs: policy.excludeGlobs,
      requiredGlobs: policy.requiredGlobs,
      indexedFiles: rows.length,
      selectedFiles: selected.length,
    },
    coverage: { overall, byLanguage, byExtension, byUnit },
    symbolLessFiles: {
      total: symbolLessRows.length,
      files: symbolLessSamples,
      truncated: symbolLessRows.length > symbolLessSamples.length,
    },
    spans: {
      total: allSpanRows.length,
      invalid: invalidSpanRows.length,
      validRate: ratio(allSpanRows.length - invalidSpanRows.length, allSpanRows.length),
      byEntity: spansByEntity,
      samples: spanSamples,
      truncated: invalidSpanRows.length > spanSamples.length,
    },
    duplicates: {
      paths: {
        groups: pathDuplicates.length,
        excessRows: excessCount(pathDuplicates),
        samples: pathDuplicates.slice(0, maxSamples).map((row) => ({
          path: row.path,
          relativePath: relativeIndexPath(rootDir, row.path),
          branch: row.branch,
          count: row.count,
        })),
      },
      symbols: {
        groups: symbolDuplicates.length,
        excessRows: excessCount(symbolDuplicates),
        samples: duplicateSymbolSamples,
      },
    },
    resolution: {
      methods: resolutionMethods,
      calls: overall.calls,
      types: overall.types,
      relationships: relationshipCoverage,
    },
    unresolvedInternal: {
      total: internalUnresolved.length,
      byEntity: unresolvedByEntity,
      samples: unresolvedSamples,
      truncated: internalUnresolved.length > unresolvedSamples.length,
    },
    provenance,
    freshness,
    warnings,
    errors,
  };
}

function toFileSample(row: InternalFileCoverageRow): FileHealthSample {
  return {
    path: row.path,
    relativePath: row.relativePath,
    language: row.language,
    extension: row.extension,
    layer: row.layer,
  };
}

function normalizeSampleLimit(value: number | undefined): number {
  return clampInt(value, 50, 0, 1000);
}

function incompatibleSchemaReport(
  options: ValidateIndexOptions,
  databaseSchema: LoreSchemaInspection,
): IndexHealthReport {
  const policy = resolveIndexValidationPolicy({}, {
    ...policyFieldsFromOptions(options),
    ...(options.policy ?? {}),
    ...(options.profile && { profile: options.profile }),
  });
  const outdated = databaseSchema.status === 'outdated';
  const newer = databaseSchema.status === 'newer';
  const guidance = newer
    ? `Use Lore version ${databaseSchema.version} or newer; this build supports schema ${databaseSchema.requiredVersion} and will not downgrade the database.`
    : outdated
    ? 'Rebuild the index into a new database with `lore index --root <dir> --db <path>`.'
    : 'Create a Lore index with `lore index --root <dir> --db <path>` before running validation.';
  const error: IndexHealthIssue = {
    severity: 'error',
    code: newer ? 'SCHEMA_NEWER' : outdated ? 'SCHEMA_OUTDATED' : 'SCHEMA_MISSING',
    message: newer
      ? `The Lore database schema version ${databaseSchema.version} is newer than this validator supports (${databaseSchema.requiredVersion}).`
      : outdated
      ? `The Lore database schema is not compatible with this validator (${databaseSchema.missing.length} required table/column capability entries are missing).`
      : 'The database does not contain a Lore schema.',
    scope: databaseSchema.missing.slice(0, 20).join(','),
    guidance,
  };
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ok: false,
    status: 'invalid',
    profile: policy.profile,
    databaseSchema,
    rootDir: options.rootDir ?? null,
    branch: options.branch ?? null,
    selection: {
      includeGlobs: policy.includeGlobs,
      excludeGlobs: policy.excludeGlobs,
      requiredGlobs: policy.requiredGlobs,
      indexedFiles: 0,
      selectedFiles: 0,
    },
    coverage: { overall: emptyCoverage(), byLanguage: {}, byExtension: {}, byUnit: {} },
    symbolLessFiles: { total: 0, files: [], truncated: false },
    spans: { total: 0, invalid: 0, validRate: null, byEntity: {}, samples: [], truncated: false },
    duplicates: {
      paths: { groups: 0, excessRows: 0, samples: [] },
      symbols: { groups: 0, excessRows: 0, samples: [] },
    },
    resolution: {
      methods: [], calls: referenceCoverage(0, 0, 0), types: referenceCoverage(0, 0, 0),
      relationships: referenceCoverage(0, 0, 0),
    },
    unresolvedInternal: { total: 0, byEntity: {}, samples: [], truncated: false },
    provenance: {
      latestRun: null, latestBaselineRun: null, indexers: [], compilationDatabases: [],
      promotedGeneration: null,
      diagnostics: { compiler: [], positionConversions: [], supplementation: [] },
    },
    freshness: {
      source: 'empty', baselineAgeSeconds: null, latestIndexedAt: null, dirtyFiles: 0,
      overlayFiles: 0, overlaySymbols: 0, overlaySymbolLessFiles: 0, overlaySymbolLessPaths: [],
      oldestDirtyAt: null, pendingGeneration: null,
      baselineHeadSha: null, overlayHeadSha: null,
    },
    warnings: [],
    errors: [error],
  };
}

const POLICY_OPTION_KEYS: ReadonlyArray<keyof IndexValidationPolicy> = [
  'profile', 'includeGlobs', 'excludeGlobs', 'requiredGlobs', 'requiredSymbols',
  'requiredCalls', 'thresholds', 'languages', 'requireStructuralIndex',
  'requireValidSpans', 'requireIndexerSuccess', 'requireProvenance',
  'requireExecutedCompilerDiagnostics', 'failOnWarnings', 'maxBaselineAgeSeconds',
  'maxDirtyFiles',
];

function policyFieldsFromOptions(options: ValidateIndexOptions): IndexValidationPolicy {
  const result: Record<string, unknown> = {};
  for (const key of POLICY_OPTION_KEYS) {
    if (options[key] !== undefined) result[key] = options[key];
  }
  return result as IndexValidationPolicy;
}

/** Render a compact terminal-oriented summary; JSON consumers should use the report directly. */
export function formatIndexHealthReport(report: IndexHealthReport): string {
  const metric = report.coverage.overall;
  const status = report.ok
    ? report.status === 'healthy' ? 'HEALTHY' : 'DEGRADED'
    : 'INVALID';
  const lines = [
    `Lore index: ${status} (${report.profile})`,
    `Files ${metric.files} | symbols ${metric.symbols} | symbol coverage ${formatPercent(metric.symbolCoverage)}`,
    `Calls ${metric.calls.total} (${formatPercent(metric.calls.resolutionRate)} resolved) | types ${metric.types.total} (${formatPercent(metric.types.resolutionRate)}) | imports ${metric.imports.total} (${formatPercent(metric.imports.resolutionRate)})`,
    `Import provenance internal ${metric.imports.internalResolved} | external ${metric.imports.externalResolved} | heuristic ${metric.imports.heuristic} | unresolved ${metric.imports.unresolved}`,
    `Spans ${report.spans.invalid}/${report.spans.total} invalid | symbol-less ${report.symbolLessFiles.total} | internal unresolved ${report.unresolvedInternal.total}`,
    `Freshness ${report.freshness.source} | dirty ${report.freshness.dirtyFiles} | baseline age ${report.freshness.baselineAgeSeconds === null ? 'n/a' : `${report.freshness.baselineAgeSeconds}s`}`,
  ];
  if (report.freshness.overlaySymbolLessFiles > 0) {
    lines.push(`Overlay snapshots without symbols ${report.freshness.overlaySymbolLessFiles}: ${report.freshness.overlaySymbolLessPaths.join(', ')}`);
  }
  for (const [language, coverage] of Object.entries(report.coverage.byLanguage)) {
    lines.push(
      `  ${language}: ${coverage.files} files, ${coverage.symbols} symbols, ${formatPercent(coverage.symbolCoverage)} symbol coverage`,
    );
  }
  const unitEntries = Object.entries(report.coverage.byUnit);
  if (unitEntries.length > 0) {
    lines.push('Units:');
    for (const [unitKey, unit] of unitEntries) {
      lines.push(
        `  ${unitKey} [${unit.tier}] (${unit.languages.join(', ')}): ${unit.files} files, ${unit.symbols} symbols, ${formatPercent(unit.symbolCoverage)} symbol coverage`,
      );
    }
  }
  for (const diagnostic of report.provenance.diagnostics.positionConversions) {
    const details = detailObject(diagnostic.details, 'positionConversion');
    lines.push(
      `  position conversion (${diagnostic.indexer}): ${String(details?.converted ?? 0)}/${String(details?.conversionRequired ?? 0)} converted, ${String(details?.skippedMissingSource ?? 0)} skipped`,
    );
  }
  for (const diagnostic of report.provenance.diagnostics.supplementation) {
    const details = detailObject(diagnostic.details, 'supplementation');
    lines.push(
      `  supplementation (${diagnostic.indexer}): ${diagnostic.status}, ${String(details?.skippedByCap ?? 0)} capped, ${String(details?.sourceMissing ?? 0)} source-missing`,
    );
  }
  for (const issue of [...report.errors, ...report.warnings].slice(0, 20)) {
    lines.push(`${issue.severity === 'error' ? 'ERROR' : 'WARN'} ${issue.code}: ${issue.message}`);
    if (issue.guidance) lines.push(`  ${issue.guidance}`);
  }
  const issueCount = report.errors.length + report.warnings.length;
  if (issueCount > 20) lines.push(`... ${issueCount - 20} more issue(s)`);
  return lines.join('\n');
}

function formatPercent(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}
