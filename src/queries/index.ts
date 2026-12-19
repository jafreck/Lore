/** Transport-independent operations over a read-only Lore index. */
export { openReadIndex } from '../services/read-index.js';
export type {
  ArchitectureService, CatalogService, Freshness, GitService, GraphService, HealthService, ReadIndex,
  ReadIndexOptions, ReadScope, RunReport, SearchService, SymbolSelector,
} from '../services/contracts.js';
export type {
  IndexHealthReport, IndexRunInfo, IndexerRunInfo, ReadIndexRuntimeOptions, ValidateIndexOptions,
} from '../services/read-index.js';
export type { FileRow } from '../db/queries/files.js';
export type { SymbolRow } from '../db/queries/symbols.js';
export type { LoreSchemaInspection } from '../db/schema-info.js';
export { QueryEmbeddingCache } from '../embeddings/query-cache.js';
export { getArchitecture } from './architecture.js';
export type {
  ArchitectureMode, ArchitectureSymbolRef, ArchitectureHub, ArchitectureEntryPoint,
  ArchitectureDirectorySummary, ArchitectureUnitSummary, ArchitectureModule,
  ArchitectureOverviewResult, ArchitectureClusterEntry, ArchitectureClustersResult,
  ArchitectureCycleEntry, ArchitectureCyclesResult, ArchitectureComponentsResult, ArchitectureResult,
} from './architecture.js';
export { getBlame, buildCommitContextMap } from './blame.js';
export type {
  BlameMode, ResolvedBlameSymbol, BlameResult, BlameHistoryResult, OwnershipAuthor, BlameOwnershipResult,
} from './blame.js';
export { getCohesion } from './cohesion.js';
export type { DirectoryCohesion, CohesionResult } from './cohesion.js';
export { getDependents } from './dependents.js';
export type { DependentTarget, DependentsResult } from './dependents.js';
export { diffSymbols } from './diff.js';
export type { DiffEntry, ChangedEntry, DiffSummaryCategory, DiffResult } from './diff.js';
export { queryGraph } from './graph.js';
export type { GraphEdge, CompactGraphEdge, GraphResult, GraphSemanticNode } from './graph.js';
export { getHistory } from './history.js';
export type { HistoryResult } from './history.js';
export { lookup } from './lookup.js';
export type { LookupResult } from './lookup.js';
export { getMetrics } from './metrics.js';
export type { MetricsSortBy, ComplexitySymbolRow, MetricsResult } from './metrics.js';
export { searchSymbols } from './search.js';
export type { SearchObservation, SearchObserver, SearchResult, SearchSymbolResult, SearchResultItem } from './search.js';
export { getSnippet } from './snippet.js';
export type { SnippetContainingSymbol, SnippetResult } from './snippet.js';
export { getStructure } from './structure.js';
export type { StructureCycle, LayerViolation, OutlierEdge, StructureResult } from './structure.js';
export { traceCalls } from './trace.js';
export type { TraceStep, TraceResult } from './trace.js';
export type {
  ArchitectureArgs, BlameArgs, CohesionArgs, DependentsArgs, DiffArgs, GraphArgs, HistoryArgs,
  LookupArgs, MetricsArgs, SearchArgs, SnippetArgs, StructureArgs, TraceArgs,
} from './types.js';
