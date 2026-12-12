/**
 * @module validation/rules
 *
 * Health policy rules, glob selection, and threshold evaluation for index
 * validation.
 */

import { realpathSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { hasCompilerErrors, isScipClangCommand, readCompilerDiagnosticEvidence } from '../scip/diagnostics.js';
import type {
  IndexCoverageThresholds,
  ResolvedIndexValidationPolicy,
} from './config.js';
import {
  excessCount,
  numericDetail,
} from './queries.js';
import type {
  CoverageMetrics,
  IndexHealthIssue,
  IndexHealthReport,
  InternalFileCoverageRow,
  SpanRow,
} from './types.js';

export interface GeneralHealthInput {
  policy: ResolvedIndexValidationPolicy;
  rows: InternalFileCoverageRow[];
  selected: InternalFileCoverageRow[];
  symbolLessRows: InternalFileCoverageRow[];
  invalidSpanRows: SpanRow[];
  pathDuplicates: Array<{ path: string; branch: string; count: number }>;
  symbolDuplicates: Array<{ file_id: number; count: number }>;
  internalUnresolved: Array<{ file_id: number }>;
  provenance: IndexHealthReport['provenance'];
  freshness: IndexHealthReport['freshness'];
  rootDir: string | null;
  branch: string | undefined;
  issues: IndexHealthIssue[];
}

const severity = (condition: boolean): 'warning' | 'error' => (condition ? 'error' : 'warning');

export function evaluateGeneralHealth(input: GeneralHealthInput): void {
  const { policy, selected, provenance, freshness, rootDir, branch, issues } = input;
  const strict = policy.profile !== 'standard';

  evaluateCoreIntegrityIssues(input, strict);

  const relevantLanguages = new Set(selected.map((row) => row.language));
  const requiredLanguages = new Set(
    selected.filter((row) => row.unitTier !== 'best-effort').map((row) => row.language),
  );
  const structuralRows = provenance.indexers.filter((row) =>
    row.provider === 'scip' || row.provider === 'lsp' || row.provider === 'compdb');

  evaluateNativeCompilerDiagnostics(policy, relevantLanguages, structuralRows, provenance, issues);
  evaluateProviderAndProvenanceIssues(
    policy, relevantLanguages, requiredLanguages, structuralRows, provenance, issues,
  );

  if (policy.profile === 'migration-grade') {
    evaluateMigrationGradeProvenance({ selected, provenance, rootDir, branch, issues });
  }

  evaluateFreshnessIssues(policy, freshness, strict, issues);
}

function evaluateCoreIntegrityIssues(input: GeneralHealthInput, strict: boolean): void {
  const {
    policy, rows, selected, symbolLessRows, invalidSpanRows,
    pathDuplicates, symbolDuplicates, internalUnresolved, issues,
  } = input;

  if (rows.length === 0) {
    issues.push({
      severity: policy.requireStructuralIndex ? 'error' : 'warning',
      code: 'INDEX_EMPTY',
      message: 'The index contains no effective source files.',
    });
  } else if (selected.length === 0) {
    issues.push({
      severity: 'error',
      code: 'SELECTION_EMPTY',
      message: 'Validation include/exclude globs selected no indexed files.',
    });
  }

  if (policy.requireStructuralIndex && selected.length > 0) {
    const byLanguage = new Map<string, InternalFileCoverageRow[]>();
    for (const row of selected) {
      const list = byLanguage.get(row.language) ?? [];
      list.push(row);
      byLanguage.set(row.language, list);
    }
    const missingRequired: string[] = [];
    const missingBestEffort: string[] = [];
    for (const [language, langRows] of [...byLanguage.entries()].sort(([left], [right]) => left.localeCompare(right))) {
      const totalSymbols = langRows.reduce((acc, row) => acc + row.symbols, 0);
      if (totalSymbols > 0) continue;
      if (langRows.some((row) => row.unitTier !== 'best-effort')) {
        missingRequired.push(language);
      } else {
        missingBestEffort.push(language);
      }
    }
    if (missingRequired.length > 0) {
      issues.push({
        severity: 'error',
        code: 'STRUCTURAL_INDEX_MISSING',
        scope: missingRequired.join(','),
        message: `No structural symbols were indexed for: ${missingRequired.join(', ')}.`,
      });
    }
    if (missingBestEffort.length > 0) {
      issues.push({
        severity: 'warning',
        code: 'BEST_EFFORT_STRUCTURAL_MISSING',
        scope: missingBestEffort.join(','),
        message: `No structural symbols were indexed for best-effort language(s): ${missingBestEffort.join(', ')}.`,
      });
    }
  }

  if (symbolLessRows.length > 0 && policy.thresholds.maxSymbolLessFiles === undefined) {
    const requiredSymbolLess = symbolLessRows.filter((row) => row.unitTier !== 'best-effort');
    if (requiredSymbolLess.length > 0) {
      issues.push({
        severity: severity(strict),
        code: 'SYMBOL_LESS_FILES',
        message: `${requiredSymbolLess.length} selected source file(s) contain no symbols.`,
        actual: requiredSymbolLess.length,
        paths: requiredSymbolLess.slice(0, 10).map((row) => row.relativePath),
      });
    } else {
      issues.push({
        severity: 'warning',
        code: 'SYMBOL_LESS_FILES',
        message: `${symbolLessRows.length} best-effort source file(s) contain no symbols.`,
        actual: symbolLessRows.length,
        paths: symbolLessRows.slice(0, 10).map((row) => row.relativePath),
      });
    }
  }
  if (invalidSpanRows.length > 0
    && (policy.requireValidSpans || policy.thresholds.maxInvalidSpans === undefined)) {
    issues.push({
      severity: severity(policy.requireValidSpans),
      code: 'INVALID_SPANS',
      message: `${invalidSpanRows.length} persisted source span(s) are invalid.`,
      actual: invalidSpanRows.length,
    });
  }
  if (pathDuplicates.length > 0) {
    issues.push({
      severity: 'error',
      code: 'DUPLICATE_PATHS',
      message: `${pathDuplicates.length} active path/branch duplicate group(s) were found.`,
      actual: excessCount(pathDuplicates),
    });
  }
  if (symbolDuplicates.length > 0 && policy.thresholds.maxDuplicateSymbols === undefined) {
    issues.push({
      severity: 'warning',
      code: 'DUPLICATE_SYMBOLS',
      message: `${symbolDuplicates.length} exact duplicate symbol group(s) were found.`,
      actual: excessCount(symbolDuplicates),
    });
  }
  if (internalUnresolved.length > 0 && policy.thresholds.maxUnresolvedInternalRefs === undefined) {
    issues.push({
      severity: 'warning',
      code: 'UNRESOLVED_INTERNAL_REFS',
      message: `${internalUnresolved.length} unresolved reference(s) appear to target indexed code.`,
      actual: internalUnresolved.length,
    });
  }
}

function evaluateNativeCompilerDiagnostics(
  policy: ResolvedIndexValidationPolicy,
  relevantLanguages: ReadonlySet<string>,
  structuralRows: IndexHealthReport['provenance']['indexers'],
  provenance: IndexHealthReport['provenance'],
  issues: IndexHealthIssue[],
): void {
  const nativeLanguages = new Set<string>();
  for (const lang of relevantLanguages) {
    if (lang === 'c' || lang === 'cpp') nativeLanguages.add(lang);
  }
  for (const [lang, count] of Object.entries(provenance.scipScope?.languageCounts ?? {})) {
    if ((lang === 'c' || lang === 'cpp') && count > 0) nativeLanguages.add(lang);
  }
  const nativeScipRows = structuralRows.filter(row => row.provider === 'scip'
    && row.languages.some(language => nativeLanguages.has(language)));
  const strictExecutedNative = policy.requireExecutedCompilerDiagnostics && nativeLanguages.size > 0;
  const required = policy.profile === 'migration-grade'
    || policy.requireIndexerSuccess
    || strictExecutedNative;

  for (const row of nativeScipRows) {
    const evidence = readCompilerDiagnosticEvidence(row.details);
    const details = row.details && typeof row.details === 'object'
      ? row.details as Record<string, unknown> : {};
    const command = typeof details.command === 'string' ? details.command : row.indexer;
    if (evidence && hasCompilerErrors(evidence.summary)) {
      issues.push({
        severity: severity(required),
        code: 'SCIP_COMPILER_ERRORS',
        message: `${row.indexer} reported ${evidence.summary.errors} compiler error(s), ${evidence.summary.failedTranslationUnits} failed and ${evidence.summary.skippedTranslationUnits} skipped translation unit(s).`,
        scope: row.runId,
        actual: evidence.summary.errors,
        paths: [...new Set(evidence.summary.samples.filter(sample => sample.severity === 'error' || sample.severity === 'fatal error')
          .flatMap(sample => sample.file ? [sample.file] : []))],
      });
    }
    if (row.attempted && (isScipClangCommand(command) || strictExecutedNative)
      && (!evidence || !evidence.requested || !evidence.complete)) {
      issues.push({
        severity: severity(required),
        code: 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED',
        message: `${row.indexer} has no complete compiler-diagnostic evidence. Rebuild with compiler diagnostics enabled before certification.`,
        scope: row.runId,
      });
    } else if (!row.attempted && details.source === 'precomputed') {
      issues.push({
        severity: strictExecutedNative ? 'error' : 'warning',
        code: 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED',
        message: strictExecutedNative
          ? 'Scoped C/C++ certification requires an executed SCIP provider with compiler diagnostics; precomputed indexes cannot prove clean compilation.'
          : 'Precomputed SCIP data has no verified compiler-output history; coverage checks do not certify a clean compilation.',
        scope: row.runId,
      });
    }
    if (evidence && evidence.summary.warnings > 0) {
      issues.push({
        severity: 'warning',
        code: 'SCIP_COMPILER_WARNINGS',
        message: `${row.indexer} reported ${evidence.summary.warnings} compiler warning(s).`,
        scope: row.runId,
        actual: evidence.summary.warnings,
      });
    }
  }

  if (!strictExecutedNative) return;
  const attemptedNative = nativeScipRows.filter(row => row.attempted);
  const hasUnverifiedError = () => issues.some(issue =>
    issue.severity === 'error' && issue.code === 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED');
  if (attemptedNative.length === 0 && !hasUnverifiedError()) {
    issues.push({
      severity: 'error',
      code: 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED',
      message: 'Scoped C/C++ certification requires an executed SCIP provider with compiler diagnostics; no attempted provider was recorded.',
    });
  }
  const relevantCompilerDiagnostics = provenance.diagnostics.compiler.filter(row =>
    row.languages.some(language => nativeLanguages.has(language)),
  );
  const hasCleanDiagnosticRow = (details: unknown): boolean => {
    const ev = readCompilerDiagnosticEvidence(details);
    return Boolean(ev?.requested && ev.complete && !hasCompilerErrors(ev.summary));
  };
  if ((relevantCompilerDiagnostics.length === 0
    || relevantCompilerDiagnostics.some(row => !hasCleanDiagnosticRow(row.details)))
    && !hasUnverifiedError()) {
    issues.push({
      severity: 'error',
      code: 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED',
      message: 'Scoped C/C++ certification requires complete clean compiler evidence in report.provenance.diagnostics.compiler.',
    });
  }
  const hasSuccessfulNative = attemptedNative.some(row =>
    row.status === 'succeeded' && hasCleanDiagnosticRow(row.details));
  if (!hasSuccessfulNative && !hasUnverifiedError()) {
    issues.push({
      severity: 'error',
      code: 'SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED',
      message: 'Scoped C/C++ certification has no successful SCIP provider with clean compiler evidence.',
    });
  }
}

function evaluateProviderAndProvenanceIssues(
  policy: ResolvedIndexValidationPolicy,
  relevantLanguages: ReadonlySet<string>,
  requiredLanguages: ReadonlySet<string>,
  structuralRows: IndexHealthReport['provenance']['indexers'],
  provenance: IndexHealthReport['provenance'],
  issues: IndexHealthIssue[],
): void {
  const failed = structuralRows.filter((row) =>
    ['failed', 'unavailable', 'degraded'].includes(row.status)
      && (row.languages.length === 0 || row.languages.some((language) => relevantLanguages.has(language))));
  if (failed.length > 0) {
    const failedRequired = failed.filter((row) =>
      row.languages.length === 0 || row.languages.some((language) => requiredLanguages.has(language)));
    if (failedRequired.length > 0) {
      issues.push({
        severity: severity(policy.requireIndexerSuccess),
        code: 'INDEXER_DEGRADED',
        message: `${failedRequired.length} relevant indexer/compilation-database attempt(s) failed or degraded.`,
        scope: failedRequired.map((row) => `${row.provider}:${row.indexer}`).join(','),
      });
    } else {
      issues.push({
        severity: 'warning',
        code: 'INDEXER_DEGRADED',
        message: `${failed.length} best-effort indexer/compilation-database attempt(s) failed or degraded.`,
        scope: failed.map((row) => `${row.provider}:${row.indexer}`).join(','),
      });
    }
  }

  const skippedPositionConversions = provenance.diagnostics.positionConversions.reduce(
    (total, row) => total + numericDetail(row.details, 'positionConversion', 'skippedMissingSource'),
    0,
  );
  if (skippedPositionConversions > 0) {
    issues.push({
      severity: severity(policy.requireIndexerSuccess),
      code: 'POSITION_CONVERSION_DEGRADED',
      message: `${skippedPositionConversions} required SCIP position conversion(s) were skipped because source text was unavailable.`,
      actual: skippedPositionConversions,
      expected: 0,
    });
  }
  const degradedSupplements = provenance.diagnostics.supplementation.filter((row) =>
    row.status === 'degraded'
      || numericDetail(row.details, 'supplementation', 'skippedByCap') > 0
      || numericDetail(row.details, 'supplementation', 'sourceMissing') > 0
      || numericDetail(row.details, 'supplementation', 'fileRowsMissing') > 0).length;
  if (degradedSupplements > 0) {
    issues.push({
      severity: severity(policy.requireIndexerSuccess),
      code: 'SUPPLEMENTATION_DEGRADED',
      message: `${degradedSupplements} structural supplementation result(s) were incomplete or degraded.`,
      actual: degradedSupplements,
      expected: 0,
    });
  }

  if (!provenance.latestBaselineRun) {
    issues.push({
      severity: severity(policy.requireProvenance),
      code: 'PROVENANCE_MISSING',
      message: 'No persisted baseline index-run provenance is available.',
    });
  } else if (policy.requireProvenance) {
    const successfulStructuralRows = structuralRows.filter((row) =>
      row.status === 'succeeded' && row.provider !== 'compdb');
    if (successfulStructuralRows.length === 0) {
      issues.push({
        severity: 'error',
        code: 'STRUCTURAL_PROVENANCE_MISSING',
        message: 'Migration-grade validation requires a successful persisted SCIP or LSP indexer run.',
      });
    }
  }
}

function evaluateFreshnessIssues(
  policy: ResolvedIndexValidationPolicy,
  freshness: IndexHealthReport['freshness'],
  strict: boolean,
  issues: IndexHealthIssue[],
): void {
  if (freshness.pendingGeneration !== null) {
    issues.push({
      severity: strict ? 'error' : 'warning',
      code: 'BASELINE_REBUILD_PENDING',
      message: `Baseline generation ${freshness.pendingGeneration} is still marked pending.`,
    });
  }
  if (policy.maxDirtyFiles !== undefined && freshness.dirtyFiles > policy.maxDirtyFiles) {
    issues.push({
      severity: 'error',
      code: 'DIRTY_FILE_LIMIT',
      message: `Dirty overlay file count ${freshness.dirtyFiles} exceeds ${policy.maxDirtyFiles}.`,
      actual: freshness.dirtyFiles,
      expected: policy.maxDirtyFiles,
    });
  }
  if (policy.maxBaselineAgeSeconds !== undefined
    && (freshness.baselineAgeSeconds === null
      || freshness.baselineAgeSeconds > policy.maxBaselineAgeSeconds)) {
    issues.push({
      severity: 'error',
      code: 'BASELINE_TOO_OLD',
      message: freshness.baselineAgeSeconds === null
        ? 'No baseline timestamp is available.'
        : `Baseline age ${freshness.baselineAgeSeconds}s exceeds ${policy.maxBaselineAgeSeconds}s.`,
      actual: freshness.baselineAgeSeconds,
      expected: policy.maxBaselineAgeSeconds,
    });
  }
}

function evaluateMigrationGradeProvenance(input: {
  selected: InternalFileCoverageRow[];
  provenance: IndexHealthReport['provenance'];
  rootDir: string | null;
  branch: string | undefined;
  issues: IndexHealthIssue[];
}): void {
  const { selected, provenance, rootDir, branch, issues } = input;
  const baseline = provenance.latestBaselineRun;
  if (!baseline) return;

  if (baseline.status !== 'succeeded') {
    issues.push({
      severity: 'error',
      code: 'BASELINE_RUN_NOT_SUCCESSFUL',
      message: `Latest relevant baseline run has status "${baseline.status}"; migration-grade validation requires "succeeded".`,
      scope: baseline.id,
    });
  }
  if (baseline.completedAt === null) {
    issues.push({
      severity: 'error',
      code: 'BASELINE_RUN_INCOMPLETE',
      message: 'Latest relevant baseline run has no completion timestamp.',
      scope: baseline.id,
    });
  }
  if (baseline.fallbackDegraded) {
    issues.push({
      severity: 'error',
      code: 'BASELINE_RUN_FALLBACK_DEGRADED',
      message: 'Latest relevant baseline run used a degraded structural fallback.',
      scope: baseline.id,
    });
  }
  if (provenance.promotedGeneration === null
    || baseline.generation !== provenance.promotedGeneration) {
    issues.push({
      severity: 'error',
      code: 'BASELINE_GENERATION_MISMATCH',
      message: provenance.promotedGeneration === null
        ? `Baseline run generation ${baseline.generation} is not backed by a promoted generation.`
        : `Latest baseline run generation ${baseline.generation} does not match promoted generation ${provenance.promotedGeneration}.`,
      actual: baseline.generation,
      ...(provenance.promotedGeneration !== null && { expected: provenance.promotedGeneration }),
    });
  }
  if (branch !== undefined && baseline.branch !== branch) {
    issues.push({
      severity: 'error',
      code: 'BASELINE_BRANCH_MISMATCH',
      message: `Latest baseline run branch "${baseline.branch}" does not match selected branch "${branch}".`,
      scope: baseline.branch,
    });
  }
  if (rootDir !== null && !sameRoot(rootDir, baseline.rootDir)) {
    issues.push({
      severity: 'error',
      code: 'BASELINE_ROOT_MISMATCH',
      message: `Latest baseline run root "${baseline.rootDir}" does not match validation root "${rootDir}".`,
      scope: baseline.rootDir,
      paths: [baseline.rootDir, rootDir],
    });
  }

  const baselineStructuralRows = provenance.indexers.filter((row) =>
    row.runId === baseline.id
    && (row.provider === 'scip' || row.provider === 'lsp')
    && row.status === 'succeeded');
  const requiredRows = selected.filter((row) => row.unitTier !== 'best-effort');
  const requiredLanguages = [...new Set(
    (requiredRows.length > 0 ? requiredRows : selected).map((row) => row.language),
  )].sort();
  const missingLanguages = requiredLanguages.filter((language) =>
    !baselineStructuralRows.some((row) => row.languages.includes(language)));
  if (missingLanguages.length > 0) {
    issues.push({
      severity: 'error',
      code: 'STRUCTURAL_PROVIDER_MISSING',
      scope: missingLanguages.join(','),
      message: `Latest baseline has no successful structural provider for: ${missingLanguages.join(', ')}.`,
    });
  }
}

export function evaluateRequiredGlobs(
  policy: ResolvedIndexValidationPolicy,
  files: InternalFileCoverageRow[],
  issues: IndexHealthIssue[],
): void {
  for (const pattern of policy.requiredGlobs) {
    const matches = files.filter((file) => matchesAnyGlob(file.relativePath, [pattern]));
    if (matches.length === 0) {
      issues.push({
        severity: 'error',
        code: 'REQUIRED_GLOB_UNMATCHED',
        scope: pattern,
        message: `Required glob "${pattern}" matched no selected indexed files.`,
      });
      continue;
    }
    const symbolLess = matches.filter((file) => file.symbols === 0);
    if (symbolLess.length > 0) {
      issues.push({
        severity: 'error',
        code: 'REQUIRED_FILE_SYMBOL_LESS',
        scope: pattern,
        message: `${symbolLess.length} file(s) required by "${pattern}" contain no symbols.`,
        actual: symbolLess.length,
        expected: 0,
        paths: symbolLess.slice(0, 10).map((file) => file.relativePath),
      });
    }
  }
}

export interface ThresholdExtras {
  invalidSpans: number;
  duplicateSymbols: number;
  unresolvedInternal: number;
}

export function evaluateThresholds(
  scope: string,
  metrics: CoverageMetrics,
  thresholds: IndexCoverageThresholds,
  extras: ThresholdExtras,
  issues: IndexHealthIssue[],
): void {
  const minima: Array<[keyof IndexCoverageThresholds, number | null, string]> = [
    ['minFiles', metrics.files, 'files'],
    ['minSymbols', metrics.symbols, 'symbols'],
    ['minCallRefs', metrics.calls.total, 'call references'],
    ['minTypeRefs', metrics.types.total, 'type references'],
    ['minImports', metrics.imports.total, 'imports'],
    ['minSymbolCoverage', metrics.symbolCoverage, 'symbol file coverage'],
    ['minCallResolutionRate', metrics.calls.resolutionRate, 'call resolution rate'],
    ['minTypeResolutionRate', metrics.types.resolutionRate, 'type resolution rate'],
    ['minImportResolutionRate', metrics.imports.resolutionRate, 'import resolution rate'],
  ];
  for (const [key, actual, label] of minima) {
    const expected = thresholds[key];
    if (expected === undefined || (actual !== null && actual >= expected)) continue;
    issues.push({
      severity: 'error',
      code: `THRESHOLD_${String(key).replace(/([A-Z])/g, '_$1').toUpperCase()}`,
      scope,
      message: `${scope} ${label} ${formatMetric(actual)} is below ${formatMetric(expected)}.`,
      actual,
      expected,
    });
  }

  const maxima: Array<[keyof IndexCoverageThresholds, number, string]> = [
    ['maxSymbolLessFiles', metrics.symbolLessFiles, 'symbol-less files'],
    ['maxInvalidSpans', extras.invalidSpans, 'invalid spans'],
    ['maxDuplicateSymbols', extras.duplicateSymbols, 'duplicate symbols'],
    ['maxUnresolvedInternalRefs', extras.unresolvedInternal, 'apparently-internal unresolved references'],
  ];
  for (const [key, actual, label] of maxima) {
    const expected = thresholds[key];
    if (expected === undefined || actual <= expected) continue;
    issues.push({
      severity: 'error',
      code: `THRESHOLD_${String(key).replace(/([A-Z])/g, '_$1').toUpperCase()}`,
      scope,
      message: `${scope} ${label} ${actual} exceeds ${expected}.`,
      actual,
      expected,
    });
  }
}

// ─── Path & glob selection ────────────────────────────────────────────────────

export function pathSelected(path: string, policy: ResolvedIndexValidationPolicy): boolean {
  return matchesAnyGlob(path, policy.includeGlobs)
    && !matchesAnyGlob(path, policy.excludeGlobs);
}

export function matchesAnyGlob(path: string, patterns: readonly string[]): boolean {
  const normalized = path.replace(/\\/gu, '/').replace(/^\.\//u, '');
  return patterns.some((pattern) => expandBraces(pattern).some((expanded) =>
    globToRegExp(expanded).test(normalized)));
}

function expandBraces(pattern: string): string[] {
  const match = /\{([^{}]+)\}/u.exec(pattern);
  if (!match || match.index === undefined) return [pattern];
  const prefix = pattern.slice(0, match.index);
  const suffix = pattern.slice(match.index + match[0].length);
  return match[1]!.split(',').flatMap((choice) => expandBraces(`${prefix}${choice}${suffix}`));
}

function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/gu, '/').replace(/^\.\//u, '').replace(/^\//u, '');
  let source = '^';
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i]!;
    const next = normalized[i + 1];
    if (char === '*' && next === '*') {
      const after = normalized[i + 2];
      if (after === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i++;
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[|\\{}()[\]^$+?.]/gu, '\\$&');
    }
  }
  return new RegExp(`${source}$`, 'u');
}

export function relativeIndexPath(rootDir: string | null, filePath: string): string {
  if (!rootDir) return filePath.replace(/\\/gu, '/');
  const candidate = relative(rootDir, filePath);
  if (candidate === '' || candidate === '..' || candidate.startsWith(`..${sep}`)) {
    return filePath.replace(/\\/gu, '/');
  }
  return candidate.split(sep).join('/');
}

function sameRoot(left: string, right: string): boolean {
  const canonical = (value: string): string => {
    try { return realpathSync(value); } catch { return resolve(value); }
  };
  return canonical(left) === canonical(right);
}

function formatMetric(value: number | null): string {
  if (value === null) return 'n/a';
  return Number.isInteger(value) ? String(value) : value.toFixed(3);
}
