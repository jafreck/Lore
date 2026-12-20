/**
 * @module validation/types
 *
 * Public and internal types for SQL-backed index health validation.
 */

import type Database from 'better-sqlite3';
import type { WalkerConfig } from '../discovery/walker.js';
import type { LoreSchemaInspection } from '../db/schema-info.js';
import type { ResolvedScipScope, ScipScope } from '../scip/scope.js';
import type { IndexValidationPolicy, ValidationProfile } from './config.js';

export interface ReferenceCoverage {
  total: number;
  resolved: number;
  external: number;
  unresolved: number;
  resolutionRate: number | null;
}

export interface ImportCoverage {
  total: number;
  /** Exact/authoritative resolutions to files in this index. */
  internalResolved: number;
  /** Resolutions to a third-party, standard-library, or system dependency. */
  externalResolved: number;
  /** Internal file resolutions produced by a documented fallback heuristic. */
  heuristic: number;
  /** All successful classifications, retained for API compatibility. */
  resolved: number;
  unresolved: number;
  resolutionRate: number | null;
}

export interface CoverageMetrics {
  files: number;
  filesWithSymbols: number;
  symbolLessFiles: number;
  symbols: number;
  symbolCoverage: number | null;
  filesWithCallRefs: number;
  callFileCoverage: number | null;
  calls: ReferenceCoverage;
  filesWithTypeRefs: number;
  typeFileCoverage: number | null;
  types: ReferenceCoverage;
  filesWithImports: number;
  importFileCoverage: number | null;
  imports: ImportCoverage;
}

export interface UnitCoverageMetrics extends CoverageMetrics {
  unitKey: string;
  rootPath: string;
  ecosystem: string;
  tier: 'required' | 'best-effort';
  languages: string[];
}

export interface FileHealthSample {
  path: string;
  relativePath: string;
  language: string;
  extension: string;
  layer: string;
}

export interface SpanHealthSample extends FileHealthSample {
  entity: 'symbol' | 'call' | 'type' | 'relationship';
  id: number;
  reason: string;
}

export interface DuplicatePathSample {
  path: string;
  relativePath: string;
  branch: string;
  count: number;
}

export interface DuplicateSymbolSample extends FileHealthSample {
  name: string;
  kind: string;
  count: number;
  startLine: number;
  startCharacter: number | null;
}

export interface ResolutionMethodMetric {
  entity: 'call' | 'type' | 'relationship' | 'import';
  method: string;
  count: number;
  rate: number;
}

export interface UnresolvedInternalSample extends FileHealthSample {
  entity: 'call' | 'type' | 'relationship' | 'import';
  id: number;
  target: string;
  reason: 'indexed-definition-path' | 'indexed-symbol-name' | 'internal-import-path';
}

export interface IndexRunInfo {
  id: string;
  mode: string;
  rootDir: string;
  branch: string;
  layer: string;
  generation: number;
  /** Observed checkout HEAD for the attempt; null when Git is unavailable. */
  headSha: string | null;
  startedAt: number;
  completedAt: number | null;
  status: string;
  fallbackDegraded: boolean;
  error: string | null;
  config: unknown;
}

export interface IndexerRunInfo {
  provider: string;
  indexer: string;
  languages: string[];
  status: string;
  attempted: boolean;
  fallback: boolean;
  files: number | null;
  symbols: number | null;
  callRefs: number | null;
  typeRefs: number | null;
  imports: number | null;
  message: string | null;
  details: unknown;
  runId: string;
  unitKey: string | null;
  unitRoot: string | null;
}

export interface IndexerDiagnosticInfo {
  runId: string;
  indexer: string;
  languages: string[];
  status: string;
  details: unknown;
}

export interface IndexHealthIssue {
  severity: 'warning' | 'error';
  code: string;
  message: string;
  scope?: string;
  actual?: number | null;
  expected?: number;
  paths?: string[];
  guidance?: string;
}

export interface IndexHealthReport {
  schemaVersion: 1;
  generatedAt: string;
  ok: boolean;
  status: 'healthy' | 'degraded' | 'invalid';
  profile: ValidationProfile;
  databaseSchema: LoreSchemaInspection;
  rootDir: string | null;
  branch: string | null;
  selection: {
    includeGlobs: string[];
    excludeGlobs: string[];
    requiredGlobs: string[];
    indexedFiles: number;
    selectedFiles: number;
  };
  coverage: {
    overall: CoverageMetrics;
    byLanguage: Record<string, CoverageMetrics>;
    byExtension: Record<string, CoverageMetrics>;
    byUnit: Record<string, UnitCoverageMetrics>;
  };
  symbolLessFiles: {
    total: number;
    files: FileHealthSample[];
    truncated: boolean;
  };
  spans: {
    total: number;
    invalid: number;
    validRate: number | null;
    byEntity: Record<string, { total: number; invalid: number }>;
    samples: SpanHealthSample[];
    truncated: boolean;
  };
  duplicates: {
    paths: { groups: number; excessRows: number; samples: DuplicatePathSample[] };
    symbols: { groups: number; excessRows: number; samples: DuplicateSymbolSample[] };
  };
  resolution: {
    methods: ResolutionMethodMetric[];
    calls: ReferenceCoverage;
    types: ReferenceCoverage;
    relationships: ReferenceCoverage;
  };
  unresolvedInternal: {
    total: number;
    byEntity: Record<string, number>;
    samples: UnresolvedInternalSample[];
    truncated: boolean;
  };
  provenance: {
    latestRun: IndexRunInfo | null;
    latestBaselineRun: IndexRunInfo | null;
    indexers: IndexerRunInfo[];
    compilationDatabases: IndexerRunInfo[];
    promotedGeneration: number | null;
    scipScope?: ResolvedScipScope | null;
    diagnostics: {
      compiler: IndexerDiagnosticInfo[];
      positionConversions: IndexerDiagnosticInfo[];
      supplementation: IndexerDiagnosticInfo[];
    };
  };
  freshness: {
    source: 'baseline' | 'mixed' | 'empty';
    baselineAgeSeconds: number | null;
    latestIndexedAt: number | null;
    dirtyFiles: number;
    overlayFiles: number;
    overlaySymbols: number;
    overlaySymbolLessFiles: number;
    overlaySymbolLessPaths: string[];
    oldestDirtyAt: number | null;
    pendingGeneration: number | null;
    baselineHeadSha: string | null;
    overlayHeadSha: string | null;
  };
  warnings: IndexHealthIssue[];
  errors: IndexHealthIssue[];
}

export interface ValidateIndexOptions extends IndexValidationPolicy {
  rootDir?: string;
  scipScope?: ScipScope;
  walkerConfig?: WalkerConfig;
  branch?: string;
  /** Expected baseline HEAD (candidate HEAD before publication); mismatch emits SOURCE_REVISION_MISMATCH. */
  expectedHeadSha?: string;
  profile?: ValidationProfile;
  policy?: IndexValidationPolicy;
  /** Maximum samples retained in each potentially large report section. */
  maxSamples?: number;
  /** Internal pre-promotion generation exposed by connection-local views. */
  candidateGeneration?: number;
  /** Internal run whose prospective final state should be validated. */
  candidateRunId?: string;
  candidateRunStatus?: 'succeeded' | 'degraded';
  candidateRunCompletedAt?: number;
  candidateFallbackDegraded?: boolean;
}

export type IndexValidationTarget = string | Database.Database;

export class IndexValidationError extends Error {
  readonly report: IndexHealthReport;

  constructor(report: IndexHealthReport) {
    const first = report.errors[0]?.message ?? 'index validation failed';
    super(`Index validation failed: ${first}`);
    this.name = 'IndexValidationError';
    this.report = report;
  }
}

// ─── Internal row shapes shared between queries, rules, and orchestrator ──────

export interface FileCoverageRow {
  id: number;
  path: string;
  branch: string;
  language: string;
  indexed_at: number;
  layer: string;
  generation: number;
  symbols: number;
  calls: number;
  calls_resolved: number;
  calls_external: number;
  types: number;
  types_resolved: number;
  types_external: number;
  imports: number;
  imports_internal_resolved: number;
  imports_external_resolved: number;
  imports_heuristic: number;
  unit_key: string | null;
  unit_root: string | null;
  unit_ecosystem: string | null;
  unit_tier: string | null;
}

export interface InternalFileCoverageRow extends FileCoverageRow {
  extension: string;
  relativePath: string;
  unitKey: string | null;
  unitRoot: string | null;
  unitEcosystem: string | null;
  unitTier: 'required' | 'best-effort';
}

export interface SpanRow {
  entity: SpanHealthSample['entity'];
  id: number;
  file_id: number;
  start_line: number | null;
  start_character: number | null;
  end_line: number | null;
  end_character: number | null;
  selection_line: number | null;
  selection_character: number | null;
}

export interface DuplicateSymbolRow {
  file_id: number;
  name: string;
  kind: string;
  start_line: number;
  start_character: number | null;
  count: number;
}

export interface ResolutionMethodRow {
  entity: ResolutionMethodMetric['entity'];
  file_id: number;
  method: string;
  count: number;
  resolved: number;
  external: number;
}

export interface InternalUnresolvedRow {
  entity: UnresolvedInternalSample['entity'];
  id: number;
  file_id: number;
  target: string;
  reason: UnresolvedInternalSample['reason'];
}
