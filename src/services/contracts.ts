import type { UnitsSettingsOverrides } from '../config/units-config.js';
import type { RecordIndexerRunOptions } from '../db/index-runs.js';
import type { FileRow } from '../db/queries/files.js';
import type { SymbolRow } from '../db/queries/symbols.js';
import type { LoreSchemaInspection } from '../db/schema-info.js';
import type { FileEntry, WalkerConfig } from '../discovery/walker.js';
import type { ResolvedProjectUnits } from '../discovery/units.js';
import type { EmbeddingProvider } from '../embeddings/embedder.js';
import type { QueryEmbeddingCache } from '../embeddings/query-cache.js';
import type { IndexExecutionOptions, ResolvedIndexExecutionPolicy } from '../execution-policy.js';
import type { GitHistoryOptions } from '../git/history.js';
import type { InstallGitHooksOptions } from '../git/hooks.js';
import type { IndexBuilderOptions, ResolvedIndexBuilderConfiguration } from '../indexer/configuration.js';
import type {
  CallFact, FileFact, ImportFact, RelationshipFact, SymbolFact, TypeFact, VirtualDispatchMapping,
} from '../indexer/fact-writer.js';
import type { LoreLogger } from '../logger.js';
import type { ArchitectureResult } from '../queries/architecture.js';
import type { BlameHistoryResult, BlameOwnershipResult, BlameResult } from '../queries/blame.js';
import type { CohesionResult } from '../queries/cohesion.js';
import type { DependentsResult } from '../queries/dependents.js';
import type { DiffResult } from '../queries/diff.js';
import type { GraphResult } from '../queries/graph.js';
import type { HistoryResult } from '../queries/history.js';
import type { LookupResult } from '../queries/lookup.js';
import type { MetricsResult } from '../queries/metrics.js';
import type { SearchObserver, SearchResult } from '../queries/search.js';
import type { SnippetResult } from '../queries/snippet.js';
import type { StructureResult } from '../queries/structure.js';
import type { TraceResult } from '../queries/trace.js';
import type {
  ArchitectureArgs, BlameArgs, CohesionArgs, DependentsArgs, DiffArgs, GraphArgs, HistoryArgs,
  LookupArgs, MetricsArgs, SearchArgs, SnippetArgs, StructureArgs, TraceArgs,
} from '../queries/types.js';
import type { CompdbDiscoveryResult } from '../scip/compdb.js';
import type { ResolvedScipScope, ScipScope } from '../scip/scope.js';
import type { StoragePosition } from '../source-coordinates.js';
import type { IndexHealthReport, IndexRunInfo, IndexerRunInfo, ValidateIndexOptions } from '../validation/types.js';
import type { FileKey, RepoPath } from './path-types.js';
export type { FileKey, RepoPath } from './path-types.js';

export interface WorkspaceOptions extends WalkerConfig {
  /** Host scope used by indexing unless explicitly overridden in indexing options. */
  scipScope?: ScipScope;
  /** Host unit policy used by indexing unless explicitly overridden in indexing options. */
  units?: UnitsSettingsOverrides;
}

export type IndexServiceOptions = Omit<IndexBuilderOptions, 'execution'> & {
  plan?: IndexPlan;
};

export interface ProviderOverrides {
  scip?: ScipProvider;
  lsp?: LspProvider;
  embedding?: EmbeddingProvider;
}

export interface RuntimeOptions {
  refreshMode?: 'none' | 'watch' | 'poll';
  debounceMs?: number;
  intervalMs?: number;
  retryDelayMs?: number;
  scipQuietPeriodMs?: number;
  changeSource?: {
    start(): void | Promise<void>;
    stop(): void | Promise<void>;
    onChanges?: (paths: string[]) => void | Promise<void>;
    subscribe?(onChanges: (paths: string[]) => void | Promise<void>): void | (() => void);
  };
}

export interface LoreOptions {
  dbPath: string;
  workspace: WorkspaceOptions;
  indexing?: IndexServiceOptions;
  execution?: IndexExecutionOptions;
  providers?: ProviderOverrides;
  runtime?: RuntimeOptions;
  logger?: LoreLogger;
}

export interface ReadIndexOptions {
  embedder?: EmbeddingProvider;
  searchObserver?: SearchObserver;
  logger?: LoreLogger;
  /** Explicit live Git checkout; persisted paths and history remain database-owned. */
  checkoutRoot?: string;
  /** Optional explicitly shared query cache; each handle otherwise owns its cache. */
  searchCache?: QueryEmbeddingCache;
}

export interface Lore {
  readonly index: IndexService;
  readonly workspace: WorkspaceService;
  readonly git: GitIngestionService;
  readonly runtime: RuntimeService;
  openRead(options?: ReadIndexOptions): ReadIndex;
  close(): Promise<void>;
}

export interface ReadIndex {
  readonly catalog: CatalogService;
  readonly graph: GraphService;
  readonly search: SearchService;
  readonly architecture: ArchitectureService;
  readonly health: HealthService;
  readonly git: GitService;
  close(): void;
}

export interface ReadScope {
  branch?: string;
  language?: string;
  unit?: string;
  pathPrefix?: string;
}

export interface IndexRunOptions { signal?: AbortSignal }

export interface IndexPublicationBase {
  runId: string;
  branch: string;
  status: 'succeeded' | 'degraded';
  fallbackDegraded: boolean;
  validation?: IndexHealthReport;
}

export type IndexPublication =
  | (IndexPublicationBase & { kind: 'baseline'; generation: number })
  | (IndexPublicationBase & { kind: 'overlay'; generation: 0 });

export interface RefreshResult {
  changedPaths: readonly string[];
  publication: IndexPublication | null;
}

export type ResolvedIndexConfiguration = ResolvedIndexBuilderConfiguration;

export interface IndexService {
  resolveConfiguration(): Promise<ResolvedIndexBuilderConfiguration>;
  build(options?: IndexRunOptions): Promise<IndexPublication>;
  update(paths: readonly string[], options?: IndexRunOptions): Promise<IndexPublication>;
  rebuild(options?: IndexRunOptions): Promise<IndexPublication>;
  refresh(options?: IndexRunOptions): Promise<RefreshResult>;
}

export interface WorkspaceService {
  readonly rootDir: string;
  snapshot(options?: IndexRunOptions): Promise<WorkspaceSnapshot>;
  repoPath(input: string): RepoPath;
  compilationDatabase(unit?: string, options?: { ensure?: boolean; signal?: AbortSignal }): Promise<CompdbDiscoveryResult>;
}

export interface WorkspaceSnapshot {
  rootDir: string;
  branch: string;
  files: readonly WorkspaceFile[];
  units: ResolvedProjectUnits;
  scipScope?: ResolvedScipScope;
}

export interface WorkspaceFile extends FileEntry {
  key: FileKey;
  absolutePath: string;
  unit?: string;
}

export type SymbolSelector =
  | { id: number; branch?: string; language?: string; unit?: string }
  | { name: string; path?: string; branch?: string; language?: string; unit?: string };

export interface CatalogService {
  file(path: string, scope?: ReadScope): FileRow | undefined;
  files(options?: ReadScope & { limit?: number; offset?: number }): FileRow[];
  symbol(selector: SymbolSelector): SymbolRow;
  symbols(options: ReadScope & {
    name?: string; kind?: string; matchMode?: 'exact' | 'prefix' | 'contains'; limit?: number; offset?: number;
  }): SymbolRow[];
  snippet(args: SnippetArgs): SnippetResult;
  diff(args: DiffArgs): DiffResult;
}

export interface GraphService {
  edges(args: GraphArgs): Promise<GraphResult>;
  trace(args: TraceArgs): TraceResult;
  dependents(args: DependentsArgs): DependentsResult;
}

export interface SearchService {
  symbols(args: SearchArgs, observer?: SearchObserver): Promise<SearchResult>;
  lookup(args: LookupArgs): Promise<LookupResult>;
  clearCache(): void;
}

export interface ArchitectureService {
  analyze(args?: ArchitectureArgs): ArchitectureResult;
  cohesion(args?: CohesionArgs): CohesionResult;
  structure(args: StructureArgs): StructureResult;
  metrics(args?: MetricsArgs): MetricsResult;
}

export interface HealthService {
  schema(): LoreSchemaInspection;
  freshness(scope?: Pick<ReadScope, 'branch'>): Freshness;
  validate(options?: ValidateIndexOptions): IndexHealthReport;
  run(runId: string): RunReport | undefined;
}

export interface Freshness {
  scope: { kind: 'database' } | { kind: 'branch'; branch: string };
  source: 'empty' | 'baseline' | 'mixed';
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
}

export interface RunReport { run: IndexRunInfo; providers: readonly IndexerRunInfo[] }

export interface GitService {
  history(args: HistoryArgs): Promise<HistoryResult>;
  blame(args: BlameArgs & { mode: 'history' }): Promise<BlameHistoryResult>;
  blame(args: BlameArgs & { mode: 'ownership' }): Promise<BlameOwnershipResult>;
  blame(args: BlameArgs & { mode?: 'blame' }): Promise<BlameResult>;
  blame(args: BlameArgs): Promise<BlameResult | BlameHistoryResult | BlameOwnershipResult>;
}

export interface GitIngestionService {
  ingest(options?: GitHistoryOptions): Promise<void>;
  installHooks(options?: Omit<InstallGitHooksOptions, 'repoRoot' | 'rootDir' | 'dbPath'> & { repoRoot?: string }): { installed: string[] };
}

export interface RuntimeService {
  readonly started: boolean;
  start(): Promise<void>;
  shutdown(): Promise<void>;
}

export type RunIdentity =
  | { id: string; mode: 'build' | 'rebuild'; layer: 'baseline'; branch: string; generation: number }
  | { id: string; mode: 'update'; layer: 'overlay'; branch: string; generation: 0 };

export interface RunControl {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
  checkpoint(): void;
}

export interface RunProvenance {
  record(diagnostic: ProviderDiagnostic): void;
  metadata(key: PublicationMetadataKey, value: string | null): void;
}

export type PublicationMetadataKey =
  | 'index_checkpoint'
  | 'scip_c_cpp_reproducibility'
  | 'embedding_model'
  | 'embedding_dims';

export interface StageScope {
  readonly files: readonly WorkspaceFile[];
  readonly selectedFiles?: readonly WorkspaceFile[];
  readonly units?: ResolvedProjectUnits;
}

export interface CoverageRead {
  readonly sourcedFiles: ReadonlySet<string>;
  readonly sourcedFilesKnown: boolean;
  readonly coveredLanguages: ReadonlySet<string>;
  readonly enrichedFiles: ReadonlySet<string>;
}

export interface OverlayDeltaRead {
  readonly requestedPaths: readonly string[];
  readonly changedPaths: ReadonlySet<string>;
  readonly affectedPaths: ReadonlySet<string>;
  readonly staleSymbols: readonly SymbolKey[];
}

export interface StageContext {
  readonly run: RunIdentity;
  readonly scope: StageScope;
  readonly coverage: CoverageRead;
  readonly delta?: OverlayDeltaRead;
  readonly control: RunControl;
  readonly workspace: WorkspaceService;
  readonly sources: SourceReader;
  readonly facts: FactStore;
  readonly provenance: RunProvenance;
  readonly log: LoreLogger;
}

export interface IndexStage {
  readonly name: string;
  readonly reads?: readonly string[];
  readonly writes?: readonly string[];
  execute(context: StageContext): Promise<void>;
  dispose?(): Promise<void>;
}

export interface IndexPlan {
  readonly entries: readonly (IndexStage | readonly IndexStage[])[];
}

export interface RunCoordinator {
  run(request: IndexRequest): Promise<IndexPublication>;
}

export type IndexRequest =
  | { mode: 'build' | 'rebuild' }
  | { mode: 'update'; paths: readonly string[] };

export interface SourceReader { get(file: FileKey): SourceSnapshot | undefined }

export interface SourceSnapshot {
  key: FileKey;
  source: string;
  hash: string;
  sizeBytes: number;
}

export type SymbolKey =
  | { kind: 'provider'; provider: string; id: string; file?: FileKey }
  | { kind: 'local'; file: FileKey; name: string; symbolKind: string; selection: StoragePosition; parent?: SymbolKey };

export type Target =
  | { kind: 'symbol'; key: SymbolKey }
  | { kind: 'file'; key: FileKey }
  | { kind: 'name'; name: string; definition?: { path: RepoPath; position?: StoragePosition; uri?: string } }
  | { kind: 'external'; name: string };

export interface FactBatch {
  files?: readonly SourceFact[];
  symbols?: readonly SymbolDeclaration[];
  edges?: readonly EdgeFact[];
  imports?: readonly ImportDeclaration[];
  enrichments?: readonly EnrichmentFact[];
}

export type SourceFact = Omit<FileFact, 'path' | 'branch' | 'unitId'> & { file: FileKey; unit?: string };
export type SymbolDeclaration = Omit<SymbolFact, 'parentSymbolId'> & { key: SymbolKey; parent?: SymbolKey };

export interface EdgeKey {
  file: FileKey;
  kind: 'call' | 'type' | 'relationship';
  position?: StoragePosition;
  occurrence: number;
  providerId?: string;
}

export type EdgeFact =
  | { kind: 'call'; file: FileKey; source: SymbolKey; target: Target; data: Omit<CallFact, 'callerId' | 'targetId'> }
  | { kind: 'type'; file: FileKey; source?: SymbolKey; target: Target; data: Omit<TypeFact, 'symbolId' | 'targetId'> }
  | { kind: 'relationship'; file: FileKey; source?: SymbolKey; target: Target; data: Omit<RelationshipFact, 'sourceId' | 'targetId'> }
  | { kind: 'dispatch'; interfaceMethod: SymbolKey; concreteMethod: SymbolKey; data: Omit<VirtualDispatchMapping, 'interfaceMethodId' | 'concreteMethodId'> };

export type ImportDeclaration = Omit<ImportFact, 'targetId'> & { file: FileKey; target?: Target };

export interface EnrichmentFact {
  key: SymbolKey | EdgeKey;
  data: {
    resolvedTypeSignature?: string | null;
    resolvedReturnType?: string | null;
    definition?: { uri?: string; path?: RepoPath; position?: StoragePosition };
  };
}

export interface EffectiveTargetReconciliation {
  symbolRefsRequeued: number;
  typeRefsRequeued: number;
  relationshipsRequeued: number;
  symbolRefsInvalidated: number;
  typeRefsInvalidated: number;
  relationshipsInvalidated: number;
  importsRemapped: number;
  importsInvalidated: number;
}

export interface FactStore {
  apply(batch: FactBatch): void;
  removeFile(file: FileKey): void;
  reconcileTargets(): EffectiveTargetReconciliation;
}

export type ProviderDiagnostic = Omit<RecordIndexerRunOptions, 'runId'>;

export interface ProviderBatch {
  facts: FactBatch;
  diagnostics: readonly ProviderDiagnostic[];
  sourcedFiles?: readonly FileKey[];
  coveredLanguages?: readonly string[];
  enrichedFiles?: readonly FileKey[];
}

export interface ProviderInput {
  run: RunIdentity;
  workspace: WorkspaceSnapshot;
  files: readonly WorkspaceFile[];
  sources: SourceReader;
  control: RunControl;
  execution: ResolvedIndexExecutionPolicy;
  repoPath(input: string): RepoPath;
}

export interface ScipProvider {
  readonly id: string;
  baseline(input: ProviderInput & { scope?: ResolvedScipScope }): Promise<ProviderBatch>;
}

export interface LspProvider {
  readonly id: string;
  extract(input: ProviderInput & { mode: 'baseline' | 'overlay' }): Promise<ProviderBatch>;
  enrich(input: ProviderInput): Promise<ProviderBatch>;
}

export interface StructuralProviders {
  readonly scip: ScipProvider | null;
  readonly lsp: LspProvider | null;
}

export interface BaselineDerivedInput {
  branch: string;
  generation: number;
  sources: SourceReader;
  control: RunControl;
}

export interface OverlayDerivedInput {
  branch: string;
  delta: OverlayDeltaRead;
  sources: SourceReader;
  control: RunControl;
}

export interface GenerationCleanup {
  branch: string;
  generation: number;
  staleSymbols: readonly SymbolKey[];
}

export interface DerivedIndex {
  readonly name: string;
  rebuild(input: BaselineDerivedInput): Promise<void>;
  applyOverlay(input: OverlayDerivedInput): Promise<void>;
  cleanup(input: GenerationCleanup): void;
}

export interface DerivedIndexService {
  readonly indexes: readonly DerivedIndex[];
  rebuild(input: BaselineDerivedInput): Promise<void>;
  applyOverlay(input: OverlayDerivedInput): Promise<void>;
  cleanup(input: GenerationCleanup): void;
}
