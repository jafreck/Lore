export type SymbolKind =
  | 'function'
  | 'method'
  | 'constructor'
  | 'class'
  | 'interface'
  | 'struct'
  | 'enum'
  | 'enum_member'
  | 'type_alias'
  | 'constant'
  | 'property'
  | 'variable'
  | 'macro';

export type EdgeKind =
  | 'call'
  | 'reference'
  | 'type_ref'
  | 'implements'
  | 'extends'
  | 'overrides'
  | 'import';

export type UnitStatus = 'indexed' | 'skipped' | 'failed' | 'unindexed';

export interface UnitRecord {
  id: string;
  rootPath: string;
  ecosystem: string;
  manifestPath: string | null;
  manifestHash: string | null;
  indexer: string | null;
  status: UnitStatus;
  error: string | null;
}

export interface FileRecord {
  path: string;
  language: string;
  unitId: string | null;
  hash: string;
  sizeBytes: number;
  lineCount: number;
  scipIndexed: boolean;
}

export interface SymbolRecord {
  id: string;
  scipId: string;
  filePath: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  parentId: string | null;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  selectionLine: number;
  selectionCol: number;
  signature: string | null;
  documentation: string | null;
  isExported: boolean;
}

export interface EdgeRecord {
  kind: EdgeKind;
  sourceId: string | null;
  sourceName: string | null;
  sourceFile: string;
  targetId: string;
  targetName: string;
  targetFile: string | null;
  targetScipId: string | null;
  targetIsExternal: boolean;
  line: number | null;
  col: number | null;
  roles: number;
  hop?: number;
}

export interface FileImportRecord {
  sourceFile: string;
  targetFile: string | null;
  rawSpecifier: string;
  externalPackage: string | null;
  line: number | null;
}

/** Strings select by name; wrap deterministic IDs in `{ id }`. */
export type SymbolRef =
  | string
  | { id: string; name?: never }
  | { name: string; path?: string; kind?: SymbolKind; id?: never };

export interface SymbolCandidate {
  id: string;
  name: string;
  qualifiedName: string;
  kind: SymbolKind;
  filePath: string;
  line: number;
}

export interface ScipIndexerSpec {
  readonly id: string;
  readonly languages: readonly string[];
  readonly command: string;
  readonly args: readonly string[];
  readonly requiresCompdb?: boolean;
  /** If true, append `--infer-tsconfig` when neither `tsconfig.json` nor `jsconfig.json` exists in the unit root. */
  readonly inferTsconfig?: boolean;
  /** Optional environment variables merged over `process.env` for this indexer. */
  readonly env?: Readonly<Record<string, string>>;
  /** Optional working directory (absolute or relative to `rootDir`) overriding `unit.absRootPath`. */
  readonly cwd?: string;
}

export interface IndexOptions {
  /** Root directory of the codebase to index. */
  rootDir: string;
  /** Output SQLite database path. Defaults to `<rootDir>/.lore/lore.db`. */
  dbPath?: string;
  /** Precomputed `.scip` file paths to ingest. */
  scipFiles?: readonly string[];
  /** Whether to invoke installed SCIP indexers per discovered unit. Default: `true`. */
  runIndexers?: boolean;
  /** Custom or overridden SCIP indexer specs. */
  indexers?: readonly ScipIndexerSpec[];
  /** Optional glob patterns restricting which files are walked and indexed. */
  include?: readonly string[];
  /** Glob patterns to exclude from file discovery. */
  exclude?: readonly string[];
  /** Optional canonical language IDs restricting file discovery and SCIP unit execution. */
  languages?: readonly string[];
  /** Whether to respect `.gitignore` files during file discovery. Default: `true`. */
  respectGitignore?: boolean;
  /** Maximum file size in bytes to snapshot. Default: 2 MiB. */
  maxFileBytes?: number;
  /** Max concurrent SCIP indexer subprocesses. Default: 4. */
  concurrency?: number;
  /** Per-indexer execution timeout in milliseconds. Default: 120_000. */
  timeoutMs?: number;
  /** If true, throw `LoreIndexingError` instead of succeeding when any discovered unit fails, is skipped, or remains unindexed. Default: `false`. */
  strict?: boolean;
  /** Optional abort signal for cancelling batch indexing. */
  signal?: AbortSignal;
  /** Called in order and awaited before indexing settles. Throwing or rejecting requests cancellation. */
  onProgress?: ((message: string) => void) | ((message: string) => Promise<void>);
}

export interface IndexResult {
  dbPath: string;
  rootDir: string;
  durationMs: number;
  files: number;
  scipIndexedFiles: number;
  symbols: number;
  edges: number;
  imports: number;
  communities: number;
  units: UnitRecord[];
}

export interface OverviewOptions {
  language?: string;
  unit?: string;
  maxHubs?: number | null;
  maxDirectories?: number | null;
  directoryDepth?: number;
}

export interface OverviewResult {
  rootDir: string;
  indexedAt: string;
  files: number;
  scipIndexedFiles: number;
  coveragePercent: number;
  symbols: number;
  edges: number;
  languages: Array<{ language: string; files: number; scipIndexedFiles: number; symbols: number }>;
  units: UnitRecord[];
  directories: Array<{ directory: string; files: number; symbols: number }>;
  hubs: Array<{
    id: string;
    name: string;
    qualifiedName: string;
    kind: SymbolKind;
    filePath: string;
    line: number;
    incomingCount: number;
  }>;
}

export interface ListFilesOptions {
  language?: string;
  unit?: string;
  pathPrefix?: string;
}

export interface ListFileImportsOptions {
  /** Filter by importing (`sourceFile`) language. */
  language?: string;
  /** Filter by importing (`sourceFile`) project unit ID. */
  unit?: string;
  /** Restrict to imports originating from files under this repo-relative or absolute path prefix. */
  pathPrefix?: string;
  /** Include external package/unresolved imports (`targetFile === null`). Default: `true`. */
  includeExternal?: boolean;
}

export type FileGraphScope = 'outgoing' | 'internal' | 'touching';

export interface FileGraphOptions {
  /** Filter by file language (applied according to `scope`). */
  language?: string;
  /** Filter by project unit ID (applied according to `scope`). */
  unit?: string;
  /** Restrict to files under this repo-relative or absolute path prefix (applied according to `scope`). */
  pathPrefix?: string;
  /**
   * How `language`, `unit`, and `pathPrefix` filters apply to edges:
   * - `'outgoing'` (default): `sourceFile` matches the filter (targets may be outside the filter).
   * - `'internal'`: both `sourceFile` and `targetFile` match the filter (induced subgraph).
   * - `'touching'`: either `sourceFile` or `targetFile` matches the filter (internal + boundary edges).
   */
  scope?: FileGraphScope;
  /** Restrict to specific edge kinds (defaults to all kinds in `edges`). */
  kinds?: readonly EdgeKind[];
  /** Include self-edges where `sourceFile === targetFile`. Default: `false`. */
  includeSameFile?: boolean;
}

export interface FileGraphEdge {
  sourceFile: string;
  targetFile: string;
  weight: number;
  kinds: Partial<Record<EdgeKind, number>>;
}

export interface FileGraphResult {
  edges: FileGraphEdge[];
  /** Count of excluded edges whose target is external (`targetIsExternal`), scoped to matching source files and `kinds`. */
  externalEdgeCount: number;
}

export interface SearchOptions {
  query: string;
  target?: 'symbols' | 'files' | 'both';
  kind?: SymbolKind;
  language?: string;
  unit?: string;
  pathPrefix?: string;
  exportedOnly?: boolean;
  /** Maximum results per category (default 20; pass `null` for unbounded). */
  limit?: number | null;
}

export interface SearchResult {
  symbols: Array<SymbolRecord & { score: number }>;
  files: FileRecord[];
}

export interface InspectSymbolOptions {
  includeSource?: boolean;
  maxPreview?: number | null;
}

export interface SymbolInspection {
  symbol: SymbolRecord;
  parent: SymbolCandidate | null;
  children: SymbolCandidate[];
  counts: {
    callers: number;
    callees: number;
    references: number;
    implementations: number;
    supertypes: number;
    typeUsers: number;
    typeDeps: number;
  };
  preview: {
    callers: EdgeRecord[];
    callees: EdgeRecord[];
    implementations: EdgeRecord[];
    supertypes: EdgeRecord[];
  };
  source?: SourceResult;
}

export interface FileInspection {
  file: FileRecord;
  imports: FileImportRecord[];
  importers: FileImportRecord[];
  symbols: SymbolRecord[];
}

export type RelationsOptions = (
  | { symbol: SymbolRef; file?: never }
  | { file: string; symbol?: never }
) & {
  direction?: 'incoming' | 'outgoing' | 'both';
  kinds?: readonly EdgeKind[];
  depth?: number | null;
  includeExternal?: boolean;
  /** Maximum edges to return (default 200; pass `null` for unbounded). */
  limit?: number | null;
};

export interface RelationsResult {
  anchor:
    | { type: 'symbol'; symbol: SymbolCandidate }
    | { type: 'file'; path: string };
  direction: 'incoming' | 'outgoing' | 'both';
  depthUsed: number;
  edges: EdgeRecord[];
  truncated: boolean;
}

export interface TraceOptions {
  from: SymbolRef;
  to?: SymbolRef;
  maxDepth?: number | null;
  maxNodes?: number | null;
  includeSource?: boolean;
  maxSourceLines?: number | null;
}

export interface TraceStep {
  depth: number;
  symbol: SymbolCandidate;
  callLine: number | null;
  callFile: string | null;
  source?: string;
}

export interface TraceResult {
  mode: 'shortest_path' | 'call_tree';
  found: boolean;
  from: SymbolCandidate;
  to?: SymbolCandidate;
  steps: TraceStep[];
  truncated: boolean;
}

export type SourceOptions = (
  | { symbol: SymbolRef; symbolId?: never; path?: never }
  | { symbolId: string; symbol?: never; path?: never }
  | { path: string; symbol?: never; symbolId?: never }
) & {
  startLine?: number;
  endLine?: number;
  contextLines?: number;
};

export interface SourceResult {
  path: string;
  language: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  content: string;
  symbol?: SymbolCandidate;
}

export interface StatusResult {
  schemaVersion: number;
  loreVersion: string;
  rootDir: string;
  indexedAt: string;
  gitHead: string | null;
  files: number;
  scipIndexedFiles: number;
  coveragePercent: number;
  symbols: number;
  edges: number;
  imports: number;
  communities: number;
  units: UnitRecord[];
}

export type CommunityNodeKind = 'community' | 'file' | 'symbol_slice';

export interface CommunityGraphOptions {
  parentId?: string;
  maxNodes?: number | null;
  maxEdges?: number | null;
}

export interface CommunityGraphNode {
  id: string;
  parentId: string | null;
  label: string;
  kind: CommunityNodeKind;
  level: number;
  fileCount: number;
  symbolCount: number;
  totalLines: number;
  hubSymbols: string[];
  sampleFiles: string[];
  canDrillDown: boolean;
}

export interface CommunityGraphEdge {
  from: string;
  to: string;
  weight: number;
}

export interface CommunityScopeCrumb {
  id: string;
  label: string;
}

export interface CommunityGraphResult {
  parentId: string | null;
  level: number;
  scope: CommunityScopeCrumb[];
  nodes: CommunityGraphNode[];
  edges: CommunityGraphEdge[];
  totals: {
    nodes: number;
    edges: number;
    files: number;
    symbols: number;
    lines: number;
  };
  truncatedNodes: boolean;
  truncatedEdges: boolean;
}

export interface ResolvedCommunitySymbol {
  id: string;
  filePath: string;
  name: string;
  kind: SymbolKind;
  signature: string | null;
  startLine: number;
  endLine: number;
}

export interface ResolvedCommunityFile {
  filePath: string;
  totalLines: number;
  ownedLines: number;
  ranges: Array<{ start: number; end: number }>;
}

export interface ResolveCommunityOptions {
  /** Include constituent top-level symbols in the result (default true). */
  includeSymbols?: boolean;
  /** Maximum number of top-level symbols to return when `includeSymbols` is true (default 200). */
  maxSymbols?: number | null;
}

export interface CommunityResolution extends CommunityGraphNode {
  wholeFiles: string[];
  partialFiles: ResolvedCommunityFile[];
  symbols: ResolvedCommunitySymbol[];
  truncatedSymbols: boolean;
}
