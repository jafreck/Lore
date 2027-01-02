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

/** Inclusive, one-based lines of a repository-relative file. */
export interface SourceRange {
  readonly path: string;
  readonly start: number;
  readonly end: number;
}

/** Union of selections. Use `{ all: true }` to select the full snapshot. */
export interface Scope {
  readonly all?: boolean;
  readonly files?: readonly string[];
  readonly directories?: readonly string[];
  readonly ranges?: readonly SourceRange[];
  readonly symbols?: readonly string[];
  readonly communities?: readonly string[];
}

export type Partition = readonly { readonly id: string; readonly scope: Scope }[];

export interface Declaration {
  readonly id: string;
  readonly parentId: string | null;
  readonly topLevelId: string;
  readonly name: string;
  readonly kind: SymbolKind;
  readonly path: string;
  readonly startLine: number;
  readonly startCol: number;
  readonly endLine: number;
  readonly endCol: number;
}

export interface PartitionDiagnostic {
  readonly code: string;
  readonly groups: readonly string[];
  readonly selector: string;
  readonly symbolId: string | null;
  readonly actual: SourceRange | null;
  readonly expected: SourceRange | null;
}

export interface Membership {
  readonly files: readonly string[];
  readonly ranges: readonly SourceRange[];
  readonly symbols: readonly string[];
  readonly recognizedFiles: number;
  readonly scipIndexedFiles: number;
  readonly sourceLines: number;
}

export interface Coverage {
  readonly unassignedFiles: readonly string[];
  readonly unassignedSymbols: readonly string[];
  readonly uncovered: readonly SourceRange[];
  readonly unindexedFiles: readonly string[];
}

export interface PartitionReport {
  /** Preserves native group order even for integer-like names. */
  readonly groups: ReadonlyMap<string, Membership>;
  readonly coverage: Coverage;
}

export type Projection =
  | { readonly type: 'partition'; readonly groups: Partition }
  | { readonly type: 'symbol' | 'topLevel' | 'file' | 'unit' }
  | { readonly type: 'directory'; readonly depth: number }
  | { readonly type: 'community'; readonly parentId?: string };

export interface VertexId {
  readonly type: 'group' | 'symbol' | 'topLevel' | 'file' | 'unit' | 'directory' | 'community';
  readonly id: string;
}
export type Boundary = { readonly type: 'unassigned' | 'outsideScope' | 'external' };
export type Endpoint = VertexId | Boundary;

/** Strings are shorthand for group vertices only. */
export interface DependencyPair {
  readonly from: Endpoint | string;
  readonly to: Endpoint | string;
}

export interface DependencyRequest {
  readonly projection: Projection;
  /** Omitted or empty selects every stored edge kind. */
  readonly kinds?: readonly EdgeKind[];
  /** Select occurrences touching this scope, not just outgoing edges. */
  readonly scope?: Scope;
  /** Request transitive dependents of this vertex. Strings select groups. */
  readonly impact?: VertexId | string;
  /** Request transitive dependencies of this vertex. Strings select groups. */
  readonly dependenciesOf?: VertexId | string;
}

export interface CountsByKind {
  readonly weight: number;
  readonly byKind: Readonly<Partial<Record<EdgeKind, number>>>;
}

export interface DependencyNode {
  readonly id: VertexId;
  readonly internal: CountsByKind;
  readonly incomingBoundary: CountsByKind;
  readonly outgoingBoundary: CountsByKind;
  readonly external: CountsByKind;
  readonly dependencies: readonly VertexId[];
  readonly dependents: readonly VertexId[];
}

export interface DependencyEdge extends CountsByKind {
  readonly from: VertexId;
  readonly to: VertexId;
}

export interface BoundaryEdge extends CountsByKind {
  readonly from: Endpoint;
  readonly to: Endpoint;
}

/** Edges and dependency-first order use zero-based indices into components. */
export interface Condensation {
  readonly components: readonly (readonly VertexId[])[];
  readonly edges: readonly (readonly [number, number])[];
  readonly dependencyOrder: readonly number[];
}

/** Owned report; counts outside the safe integer range reject rather than round. */
export interface DependencyGraph {
  readonly nodes: readonly DependencyNode[];
  readonly edges: readonly DependencyEdge[];
  readonly boundaries: readonly BoundaryEdge[];
  readonly total: CountsByKind;
  readonly external: CountsByKind;
  readonly coverage: Coverage;
  readonly analysisFingerprint: string;
  readonly condensation: Condensation;
  readonly cycles: readonly (readonly VertexId[])[];
  readonly impact: readonly VertexId[] | null;
  readonly dependencies: readonly VertexId[] | null;
}

export interface DependencyEvidence {
  readonly from: Endpoint;
  readonly to: Endpoint;
  readonly sourceId: string | null;
  readonly sourceFile: string;
  readonly line: number | null;
  readonly col: number | null;
  readonly kind: EdgeKind;
  readonly roles: number;
  readonly targetId: string;
  readonly targetName: string;
  readonly targetScipId: string | null;
  readonly target: Declaration | null;
}

export interface EvidenceResult {
  readonly items: readonly DependencyEvidence[];
  readonly truncated: boolean;
}

export interface ReadOptions { signal?: AbortSignal }
export interface DeclarationOptions extends ReadOptions { topLevel?: boolean }
export interface EvidenceOptions extends ReadOptions {
  /** Maximum occurrences to return (default 256). For all occurrences use scanDependencyEvidence. */
  limit?: number;
}
export interface ScanOptions extends ReadOptions {
  /** Maximum records per callback (default 256). */
  batchSize?: number;
}
export interface SymbolFilter extends ListFilesOptions {
  kinds?: readonly SymbolKind[];
  exportedOnly?: boolean;
}
/** File filters apply to the source; external targets are included by default. */
export interface EdgeFilter extends ListFilesOptions {
  kinds?: readonly EdgeKind[];
  source?: string;
  target?: string;
  includeExternal?: boolean;
}

/** Return false to stop. Async readers await each visitor before requesting another batch. */
export type BatchVisitor<T, Async extends boolean = true> =
  (batch: T[]) => boolean | void | (Async extends true ? Promise<boolean | void> : never);
