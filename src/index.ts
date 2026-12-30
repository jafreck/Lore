/**
 * @module @jafreck/lore
 *
 * Clean, deterministic SCIP-native code intelligence library API.
 * Imports no MCP server or CLI code.
 */

export { indexCodebase, LORE_VERSION } from './indexer/pipeline.js';
export { openLore, LoreIndex } from './query/lore-index.js';
export {
  DEFAULT_SCIP_INDEXERS,
  buildIndexerRegistry,
  resolveExecutable,
  getLoreBinDir,
  getLoreNpmDir,
} from './scip/registry.js';
export {
  SCIP_INSTALL_SPECS,
  installScipIndexers,
  listScipInstallStatus,
} from './scip/installer.js';
export type { ScipInstallSpec, ScipInstallResult } from './scip/installer.js';
export { LORE_SCHEMA_VERSION, LORE_SCHEMA_FORMAT } from './db/schema.js';
export {
  LoreError,
  SymbolNotFoundError,
  AmbiguousSymbolError,
  FileNotFoundError,
  CommunityNotFoundError,
  LoreSchemaError,
  LoreIndexingError,
} from './types.js';
export type {
  SymbolKind,
  EdgeKind,
  UnitStatus,
  UnitRecord,
  FileRecord,
  SymbolRecord,
  EdgeRecord,
  FileImportRecord,
  SymbolRef,
  SymbolCandidate,
  ScipIndexerSpec,
  IndexOptions,
  IndexResult,
  OverviewOptions,
  OverviewResult,
  ListFilesOptions,
  ListFileImportsOptions,
  FileGraphScope,
  FileGraphOptions,
  FileGraphEdge,
  FileGraphResult,
  SearchOptions,
  SearchResult,
  InspectSymbolOptions,
  SymbolInspection,
  FileInspection,
  RelationsOptions,
  RelationsResult,
  TraceOptions,
  TraceStep,
  TraceResult,
  SourceOptions,
  SourceResult,
  StatusResult,
  CommunityNodeKind,
  CommunityGraphOptions,
  CommunityGraphNode,
  CommunityGraphEdge,
  CommunityScopeCrumb,
  CommunityGraphResult,
  ResolveCommunityOptions,
  ResolvedCommunitySymbol,
  ResolvedCommunityFile,
  CommunityResolution,
} from './types.js';
