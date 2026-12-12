/**
 * @module index
 *
 * Public API surface for the Lore knowledge-base toolkit.
 *
 * Exports are intentional and small. Internal helpers like
 * `normalizeTypeName`, etc., are not exposed. `buildCallGraph` has been
 * removed — use `resolveSymbolEdges` instead.
 *
 * Layering: runtime → domain services → storage → shared types
 */

// ── Indexing API ──────────────────────────────────────────────────────────────
export { IndexBuilder } from './indexer/index.js';
export type {
  IndexBuilderOptions,
  IndexBuilderRunOptions,
  ResolvedIndexBuilderConfiguration,
} from './indexer/index.js';
export {
  resolveIndexExecutionPolicy,
  resolveApprovedCommandCwd,
} from './execution-policy.js';
export type {
  IndexExecutionOptions,
  ResolvedIndexExecutionPolicy,
} from './execution-policy.js';
export {
  openDb,
  LORE_SCHEMA_MIGRATION_VERSIONS,
} from './db/schema.js';
export type { Database } from './db/schema.js';
export { setLoreMeta, getLoreMeta } from './db/meta.js';
export { createVec0Tables } from './db/vec.js';
export {
  inspectLoreSchema,
  assertLoreSchemaCompatible,
  LoreSchemaCompatibilityError,
  CURRENT_LORE_SCHEMA_VERSION,
} from './db/schema-info.js';
export type {
  LoreSchemaInspection,
  LoreSchemaStatus,
  LoreSchemaVersionMarkers,
} from './db/schema-info.js';
export { resolveSymbolEdges } from './resolution/call-graph.js';
export {
  computeNonOverlappingLines,
  findStronglyConnectedComponents,
  findUndirectedConnectedComponents,
  detectSymbolCycles,
  findConnectedComponents,
  clusterSymbols,
  buildCodebaseSummary,
} from './resolution/graph-analysis.js';
export type {
  EdgeKind,
  LineSpan,
  GraphAnalysisOptions,
  ConnectedComponentsOptions,
  ClusterOptions,
  SymbolCluster,
  CodebaseSummaryOptions,
  CodebaseSummary,
  ModuleSummary,
  FileMetrics,
} from './resolution/graph-analysis.js';
export { walkFiles, detectLanguageForPath } from './discovery/walker.js';
export type { WalkerConfig, FileEntry } from './discovery/walker.js';
export {
  discoverProjectUnits,
  persistProjectUnits,
} from './discovery/units.js';
export type {
  ProjectUnit,
  ProjectUnitTier,
  ProjectUnitSource,
  UnitDiscoveryOptions,
  ResolvedProjectUnits,
} from './discovery/units.js';
export { loadUnitsSettingsFromLoreConfig } from './config/units-config.js';
export type {
  UnitConfigEntry,
  UnitsSettingsOverrides,
} from './config/units-config.js';
export { ImportResolver } from './resolution/resolver.js';

export { installGitHooks } from './git/hooks.js';
export type { InstallGitHooksOptions } from './git/hooks.js';
export {
  loadLspSettingsFromLoreConfig,
  resolveEffectiveLspSettings,
} from './lsp/config.js';
export type {
  EffectiveLspSettings,
  LspSettingsOverrides,
  LspSupplementationSettings,
} from './lsp/config.js';
export {
  loadScipSettingsFromLoreConfig,
  resolveEffectiveScipSettings,
} from './scip/config.js';
export type { EffectiveScipSettings, ScipSettingsOverrides } from './scip/config.js';
export {
  collectHoistedBinDirs,
  resolveScipExecutablePath,
} from './scip/registry.js';
export type { CollectHoistedBinDirsOptions } from './scip/registry.js';
export type {
  ScipScope,
  ResolvedScipScope,
  FilteredCompilationDatabaseIdentity,
} from './scip/scope.js';
export type {
  CompilerDiagnostic,
  CompilerDiagnosticSummary,
  CompilerDiagnosticEvidence,
} from './scip/diagnostics.js';
export {
  loadCompilationDatabase,
  discoverCompilationDatabase,
  isCompilationDatabaseUsableForScip,
  DEFAULT_RESPONSE_FILE_LIMITS,
} from './scip/compdb.js';
export type {
  CompdbPathPolicy,
  CompdbValidation,
  CompilationCommandEntry,
  LoadedCompilationDatabase,
  ResponseFileExpansion,
  ResponseFileLimits,
} from './scip/compdb.js';
export { installAllMissing as installScipIndexers, SCIP_INSTALL_SPECS } from './scip/installer.js';
export type { ScipInstallResult, ScipInstallSpec } from './scip/installer.js';
export { TransformersJsProvider, LazyEmbeddingProvider, DEFAULT_EMBEDDING_MODEL, tokenAwareBatch, hashEmbeddingText, buildStructuralEmbeddingText } from './embeddings/embedder.js';
export type { EmbeddingProvider, OnnxDtype } from './embeddings/embedder.js';

// ── Resolution method taxonomy (shared constant) ─────────────────────────────
export { RESOLUTION_METHODS, RESOLVED_METHODS, UNRESOLVED_METHODS } from './resolution/resolution-method.js';
export type { ResolutionMethod } from './resolution/resolution-method.js';

// ── Source coordinate conventions ────────────────────────────────────────────
export {
  storageLineToPresentation,
  presentationLineToStorage,
  storageCharacterToPresentation,
  presentationCharacterToStorage,
  nullableStorageLineToPresentation,
  nullableStorageCharacterToPresentation,
  storagePositionToPresentation,
  presentationPositionToStorage,
  storageRangeToPresentation,
  presentationRangeToStorage,
} from './source-coordinates.js';
export type {
  StoragePosition,
  PresentationPosition,
  StorageRange,
  PresentationRange,
} from './source-coordinates.js';

// ── Index health / reproducibility validation ────────────────────────────────
export {
  validateIndex,
  formatIndexHealthReport,
  readRecordedIndexRoot,
  IndexValidationError,
} from './validation/index-health.js';
export type {
  ValidateIndexOptions,
  IndexValidationTarget,
  IndexHealthReport,
  IndexHealthIssue,
  CoverageMetrics,
  ReferenceCoverage,
  ImportCoverage,
  IndexRunInfo,
  IndexerRunInfo,
  IndexerDiagnosticInfo,
} from './validation/index-health.js';
export {
  VALIDATION_PROFILES,
  loadValidationPolicyFromLoreConfig,
  resolveIndexValidationPolicy,
  parseValidationProfile,
} from './validation/config.js';
export type {
  ValidationProfile,
  IndexValidationPolicy,
  ResolvedIndexValidationPolicy,
  IndexCoverageThresholds,
  RequiredIndexSymbol,
  RequiredIndexCall,
} from './validation/config.js';
export {
  LORE_VERSION,
  COMPILATION_DATABASE_PATHS,
  SCIP_CONFIGURATION_PATHS,
  resolveSourceRevision,
  executableCandidates,
  computeIndexFingerprints,
  computeIndexFingerprint,
  hasPersistedEmbeddings,
} from './validation/fingerprint.js';
export type {
  SourceRevision,
  IndexFingerprintOptions,
  IndexInputFingerprints,
} from './validation/fingerprint.js';

// ── Pipeline (composable indexing stages) ─────────────────────────────────────
export { IndexPipeline } from './indexer/pipeline.js';
export type { PipelineContext, PipelineStage } from './indexer/pipeline.js';
export {
  ScipIndexerStage,
  FileDiscoveryStage,
  ImportResolutionStage,
  LspEnrichmentStage,
  MetricsStage,
  EmbeddingStage,
} from './indexer/stages/index.js';


// ── Runtime ───────────────────────────────────────────────────────────────────
export { LoreRuntime } from './runtime.js';
export type { RuntimeConfig, Refresher } from './runtime.js';

// ── File watcher / poller / live refresher ────────────────────────────────────
export { FileWatcher } from './discovery/watcher.js';
export type { WatcherOptions } from './discovery/watcher.js';
export { FilePoller } from './discovery/poller.js';
export type { PollerOptions } from './discovery/poller.js';
export { LiveRefresher } from './discovery/live-refresher.js';
export type { LiveRefresherOptions, ChangeSource } from './discovery/live-refresher.js';

// ── MCP server ────────────────────────────────────────────────────────────────
export { createLoreMcpServer } from './server/server.js';
export type { LoreServerOptions } from './server/server.js';
export { LoreHttpServer } from './server/http-server.js';
export type { LoreHttpServerOptions, LoreHttpMcpConfig } from './server/http-server.js';
export type { SearchObservation, SearchObserver } from './server/tools/search.js';
export { registerTools } from './server/tool-registry.js';
export type { ToolModule, ToolDefinition } from './server/tool-registry.js';
export type { CohesionArgs, CohesionResult } from './server/tools/cohesion.js';
export type { ArchitectureArgs, ArchitectureResult } from './server/tools/architecture.js';
export type { MetricsArgs, MetricsResult, ComplexitySymbolRow } from './server/tools/metrics.js';
export { openReadOnly } from './db/read-only.js';
export type { OpenReadOnlyOptions } from './db/read-only.js';
export {
  getSymbolById,
  getSymbolsByName,
  listSymbols,
} from './db/queries/symbols.js';
export type { SymbolRow } from './db/queries/symbols.js';
export {
  getFileById,
  getFileByPath,
  listFiles,
} from './db/queries/files.js';
export type { FileRow } from './db/queries/files.js';
export {
  listResolvedEdges,
  listTypeRefs,
  listSymbolRelationships,
} from './db/queries/edges.js';
export type {
  ResolvedEdge,
  ListResolvedEdgesOptions,
  TypeRefEdge,
  ListTypeRefsOptions,
  SymbolRelationshipEdge,
  ListSymbolRelationshipsOptions,
} from './db/queries/edges.js';

// ── Logging ───────────────────────────────────────────────────────────────────
export { LoreLogger, LogLevel, LOG_LEVEL_NAMES, initLogger, getLogger, resetLogger } from './logger.js';
export type { LoreLoggerOptions, LogEntry, ToolCallFields, StartupFields } from './logger.js';

// ── Process lifecycle ─────────────────────────────────────────────────────────
export { trackProcess, untrackProcess, killAllTracked, trackedCount } from './process-tracker.js';
