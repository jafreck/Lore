/** Compatibility forwarding; GraphStore SQL belongs to the database query layer. */
export {
  GraphStore,
  type CallEdge, type CallerRow, type GraphEdgeKind,
  type GraphScope, type GraphStoreArgs, type ImporterRow, type SubclassRow, type TypeRefRow,
} from '../db/queries/graph.js';
export type { GraphEdge, CompactGraphEdge } from './graph.js';
