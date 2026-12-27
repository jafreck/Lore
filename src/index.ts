/**
 * @module @jafreck/lore
 *
 * Clean, deterministic SCIP-native code intelligence library API.
 * Imports no MCP server or CLI code.
 */

export { LORE_SCHEMA_FORMAT, LORE_SCHEMA_VERSION } from './db/schema.js';
export { indexCodebase, LORE_VERSION } from './indexer/pipeline.js';
export { LoreIndex, openLore } from './query/lore-index.js';
export type { ScipInstallResult, ScipInstallSpec } from './scip/installer.js';
export {
  installScipIndexers,
  listScipInstallStatus,
  SCIP_INSTALL_SPECS,
} from './scip/installer.js';
export {
  buildIndexerRegistry,
  DEFAULT_SCIP_INDEXERS,
  getLoreBinDir,
  getLoreNpmDir,
  resolveExecutable,
} from './scip/registry.js';
export type {
  EdgeKind,
  EdgeRecord,
  FileImportRecord,
  FileInspection,
  FileRecord,
  IndexOptions,
  IndexResult,
  InspectSymbolOptions,
  OverviewOptions,
  OverviewResult,
  RelationsOptions,
  RelationsResult,
  ScipIndexerSpec,
  SearchOptions,
  SearchResult,
  SourceOptions,
  SourceResult,
  StatusResult,
  SymbolCandidate,
  SymbolInspection,
  SymbolKind,
  SymbolRecord,
  SymbolRef,
  TraceOptions,
  TraceResult,
  TraceStep,
  UnitRecord,
  UnitStatus,
} from './types.js';
export {
  AmbiguousSymbolError,
  FileNotFoundError,
  LoreError,
  LoreSchemaError,
  SymbolNotFoundError,
} from './types.js';
