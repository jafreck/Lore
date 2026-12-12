/**
 * @module indexer/stages
 *
 * Concrete pipeline stages with real implementations.
 */

export { ScipIndexerStage } from './scip-indexer.js';
export { FileDiscoveryStage } from './source-index.js';
export { LspExtractionStage } from './lsp-extraction.js';
export { ImportResolutionStage } from './import-resolution.js';
export { LspEnrichmentStage } from './lsp-enrichment.js';
export { EmbeddingStage } from './embedding.js';
export { FtsRefreshStage } from './fts-refresh.js';
export { ReverseDepsStage } from './reverse-deps.js';
export {
  CrossLanguageBridgeStage,
  extractIdlSymbols,
  extractFfiDeclarations,
} from './cross-language-bridges.js';
export type {
  ExtractedIdlSymbol,
  ExtractedFfiDecl,
  FfiMechanism,
} from './cross-language-bridges.js';
export { MetricsStage, computeSymbolMetrics, countParameters, maskCommentsAndStrings } from './metrics.js';
export type { ComputedSymbolMetrics } from './metrics.js';
export { collectFileExplicitExports, inferIsExported } from './export-detection.js';
export type { ExportInferenceInput } from './export-detection.js';
