/** Transport-independent inputs for Lore's public query operations. */
import type { GraphEdgeKind } from '../db/queries/graph.js';

export interface ArchitectureArgs {
  mode?: 'overview' | 'clusters' | 'cycles' | 'components';
  edge_kinds?: 'both' | 'call' | 'type';
  scope?: 'symbol' | 'file';
  max_lines_per_module?: number;
  branch?: string;
  language?: string;
  unit?: string;
  limit?: number;
}

export interface BlameArgs {
  path?: string;
  line?: number;
  start_line?: number;
  end_line?: number;
  ref?: string;
  branch?: string;
  mode?: 'blame' | 'history' | 'ownership';
  symbol?: string;
  scope?: 'file' | 'directory';
}

export interface CohesionArgs {
  depth?: number;
  limit?: number;
  branch?: string;
  path_prefix?: string;
  language?: string;
  unit?: string;
}

export interface DependentsArgs {
  query: string;
  kind: 'symbol' | 'file';
  symbol_id?: number;
  path?: string;
  depth?: number;
  branch?: string;
  language?: string;
  unit?: string;
  compact?: boolean;
}

export interface DiffArgs {
  old_branch: string;
  new_branch?: string;
  path_prefix?: string;
  kind?: string;
  language?: string;
  unit?: string;
  exported_only?: boolean;
  limit?: number;
}

export interface GraphArgs {
  kind: GraphEdgeKind;
  source_id?: number;
  source_name?: string;
  source_path?: string;
  target_id?: number;
  target_name?: string;
  target_path?: string;
  depth?: number;
  compact?: boolean;
  branch?: string;
  language?: string;
  unit?: string;
  mode?: 'structural' | 'semantic';
  query?: string;
  query_vector?: number[];
  semantic_limit?: number;
  semantic_max_distance?: number;
}

export interface HistoryArgs {
  mode: 'file' | 'commit' | 'author' | 'ref' | 'semantic' | 'recent';
  query?: string;
  limit?: number;
}

export interface LookupArgs {
  kind: 'symbol' | 'file';
  query: string;
  mode?: 'exact' | 'semantic' | 'fused';
  branch?: string;
  match_mode?: 'exact' | 'prefix' | 'contains';
  symbol_kind?: string;
  path_prefix?: string;
  language?: string;
  unit?: string;
  limit?: number;
  offset?: number;
}

export interface MetricsArgs {
  limit?: number;
  min_cyclomatic?: number;
  sort_by?: 'cyclomatic' | 'line_count' | 'max_nesting' | 'param_count';
  branch?: string;
  path_prefix?: string;
  language?: string;
  unit?: string;
}

export interface SearchArgs {
  query: string;
  mode?: 'structural' | 'semantic' | 'fused';
  limit?: number;
  path_prefix?: string;
  language?: string;
  unit?: string;
  kind?: string;
  branch?: string;
}

export interface SnippetArgs {
  path?: string;
  symbol_id?: number;
  start_line?: number;
  end_line?: number;
  symbol?: string;
  branch?: string;
}

export interface StructureArgs {
  analysis?: 'cycles' | 'layers' | 'outliers' | 'all';
  depth?: number;
  branch?: string;
  language?: string;
  unit?: string;
  limit?: number;
}

export interface TraceArgs {
  from?: number;
  from_name?: string;
  from_path?: string;
  from_unit?: string;
  to?: number;
  to_name?: string;
  to_path?: string;
  to_unit?: string;
  depth?: number;
  max_nodes?: number;
  max_source_lines?: number;
  branch?: string;
  language?: string;
}
