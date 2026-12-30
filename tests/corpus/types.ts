import type { EdgeKind, SymbolKind, SymbolRef, UnitRecord } from '../../src/index.js';

export type CorpusTier = 'standard' | 'stress';

export interface CorpusPrepareStep {
  /** Executable command to run (e.g. `cmake`, `composer`, `go`, `dotnet`, `npm`, `dart`, `meson`). */
  readonly command: string;
  /** Arguments passed to `command`. */
  readonly args: readonly string[];
  /** Optional subdirectory relative to the repo root to execute the command in. */
  readonly cwd?: string;
  /** Optional path relative to the repo root; if it already exists, this prep step is skipped. */
  readonly checkFile?: string;
  /** Optional timeout in milliseconds for this preparation step (default 300_000). */
  readonly timeoutMs?: number;
}

export interface CorpusIndexOptions {
  readonly timeoutMs?: number;
  readonly languages?: readonly string[];
  readonly exclude?: readonly string[];
  readonly strict?: boolean;
}

export interface InspectSymbolProbe {
  readonly type: 'inspectSymbol';
  readonly selector: SymbolRef;
  readonly expectKind?: SymbolKind;
  readonly expectFileContains?: string;
  readonly expectExported?: boolean;
  readonly expectMultiline?: boolean;
}

export interface SearchProbe {
  readonly type: 'search';
  readonly query: string;
  readonly kind?: SymbolKind;
  readonly pathPrefix?: string;
  readonly expectName: string;
  readonly expectFileContains?: string;
}

export interface TraceProbe {
  readonly type: 'trace';
  readonly from: SymbolRef;
  readonly to: SymbolRef;
  readonly maxDepth?: number;
  readonly expectFound?: boolean;
  readonly expectMinSteps?: number;
}

export type CorpusProbe = InspectSymbolProbe | SearchProbe | TraceProbe;

export interface CorpusExpectations {
  readonly minFiles: number;
  readonly minCoveragePercent: number;
  readonly minSymbols: number;
  readonly minEdges: number;
  readonly minImports: number;
  readonly requiredEdgeKinds: readonly EdgeKind[];
  /** Ecosystems that must have at least one indexed unit (defaults to `[spec.ecosystem]`). */
  readonly requiredIndexedEcosystems?: readonly string[];
  /** Optional minimum fraction in `[0, 1]` of body-bearing symbols that must span multiple lines. */
  readonly minMultilineSpanRatio?: number;
  /** Optional hard upper bound on indexing duration in milliseconds. */
  readonly maxDurationMs?: number;
  /** Optional hard upper bound on SQLite database size in bytes. */
  readonly maxDbSizeBytes?: number;
  readonly probes: readonly CorpusProbe[];
}

export interface CorpusRepoSpec {
  readonly id: string;
  readonly tier: CorpusTier;
  readonly url: string;
  readonly rev: string;
  readonly languages: readonly string[];
  readonly ecosystem: string;
  readonly requiredIndexers: readonly string[];
  readonly prepare?: readonly CorpusPrepareStep[];
  readonly indexOptions?: CorpusIndexOptions;
  readonly expectations: CorpusExpectations;
}

export interface CorpusManifest {
  readonly schemaVersion: 1;
  readonly repos: readonly CorpusRepoSpec[];
}

export interface CorpusRepoTelemetry {
  readonly id: string;
  readonly tier: CorpusTier;
  readonly rev: string;
  readonly languages: readonly string[];
  readonly ecosystem: string;
  readonly durationMs: number;
  readonly peakRssMb: number;
  readonly dbSizeBytes: number;
  readonly files: number;
  readonly scipIndexedFiles: number;
  readonly coveragePercent: number;
  readonly symbols: number;
  readonly edges: number;
  readonly imports: number;
  readonly edgeKindCounts: Partial<Record<EdgeKind, number>>;
  readonly units: readonly UnitRecord[];
  readonly probesPassed: number;
  readonly passed: boolean;
  readonly error?: string;
}

export interface CorpusReport {
  readonly generatedAt: string;
  readonly nodeVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly results: readonly CorpusRepoTelemetry[];
}
