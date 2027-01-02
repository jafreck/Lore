"""Typed Lore values. Stored paths are POSIX strings; positions are 1-based."""

from collections.abc import Mapping
from dataclasses import KW_ONLY, dataclass, field
from os import PathLike
from typing import Literal, TypedDict

Path = str | PathLike[str]
SymbolKind = Literal[
    "function",
    "method",
    "constructor",
    "class",
    "interface",
    "struct",
    "enum",
    "enum_member",
    "type_alias",
    "constant",
    "property",
    "variable",
    "macro",
]
EdgeKind = Literal["call", "reference", "type_ref", "implements", "extends", "overrides", "import"]
Direction = Literal["incoming", "outgoing", "both"]


@dataclass(frozen=True, slots=True)
class ScipIndexerSpec:
    id: str
    languages: list[str]
    command: str
    args: list[str]
    requires_compdb: bool = False
    infer_tsconfig: bool = False
    env: dict[str, str] = field(default_factory=dict)
    cwd: Path | None = None


@dataclass(frozen=True, slots=True)
class Progress:
    stage: Literal["discovered", "loading", "running", "ingesting", "finalizing", "indexed"]
    files: int | None = None
    units: int | None = None
    indexes: int | None = None
    symbols: int | None = None
    edges: int | None = None
    scip_indexed_files: int | None = None
    duration_ms: int | None = None


@dataclass(frozen=True, slots=True)
class UnitRecord:
    id: str
    root_path: str
    ecosystem: str
    manifest_path: str | None
    manifest_hash: str | None
    indexer: str | None
    status: Literal["indexed", "skipped", "failed", "unindexed"]
    error: str | None


@dataclass(frozen=True, slots=True)
class IndexResult:
    db_path: str
    root_dir: str
    duration_ms: int
    files: int
    scip_indexed_files: int
    symbols: int
    edges: int
    imports: int
    communities: int
    units: list[UnitRecord]


@dataclass(frozen=True, slots=True)
class StatusResult:
    schema_version: int
    lore_version: str
    root_dir: str
    indexed_at: str
    git_head: str | None
    files: int
    scip_indexed_files: int
    coverage_percent: float
    symbols: int
    edges: int
    imports: int
    communities: int
    units: list[UnitRecord]


@dataclass(frozen=True, slots=True)
class FileRecord:
    path: str
    language: str
    unit_id: str | None
    hash: str
    size_bytes: int
    line_count: int
    scip_indexed: bool


@dataclass(frozen=True, slots=True)
class FileImportRecord:
    source_file: str
    target_file: str | None
    raw_specifier: str
    external_package: str | None
    line: int | None


@dataclass(frozen=True, slots=True)
class SymbolRecord:
    id: str
    scip_id: str
    file_path: str
    name: str
    qualified_name: str
    kind: SymbolKind
    parent_id: str | None
    start_line: int
    start_col: int
    end_line: int
    end_col: int
    selection_line: int
    selection_col: int
    signature: str | None
    documentation: str | None
    is_exported: bool


@dataclass(frozen=True, slots=True)
class SymbolCandidate:
    id: str
    name: str
    qualified_name: str
    kind: SymbolKind
    file_path: str
    line: int


class _ById(TypedDict):
    id: str


class _Qualifiers(TypedDict, total=False):
    path: Path
    kind: SymbolKind


class _ByName(_Qualifiers):
    name: str


SymbolRef = str | _ById | _ByName | SymbolRecord | SymbolCandidate


@dataclass(frozen=True, slots=True)
class EdgeRecord:
    kind: EdgeKind
    source_id: str | None
    source_name: str | None
    source_file: str
    target_id: str
    target_name: str
    target_file: str | None
    target_scip_id: str | None
    target_is_external: bool
    line: int | None
    col: int | None
    roles: int
    hop: int | None = None


@dataclass(frozen=True, slots=True)
class LanguageSummary:
    language: str
    files: int
    scip_indexed_files: int
    symbols: int


@dataclass(frozen=True, slots=True)
class DirectorySummary:
    directory: str
    files: int
    symbols: int


@dataclass(frozen=True, slots=True)
class Hub(SymbolCandidate):
    incoming_count: int


@dataclass(frozen=True, slots=True)
class OverviewResult:
    root_dir: str
    indexed_at: str
    files: int
    scip_indexed_files: int
    coverage_percent: float
    symbols: int
    edges: int
    languages: list[LanguageSummary]
    units: list[UnitRecord]
    directories: list[DirectorySummary]
    hubs: list[Hub]


@dataclass(frozen=True, slots=True)
class FileGraphEdge:
    source_file: str
    target_file: str
    weight: int
    kinds: dict[EdgeKind, int]


@dataclass(frozen=True, slots=True)
class FileGraphResult:
    edges: list[FileGraphEdge]
    external_edge_count: int


@dataclass(frozen=True, slots=True)
class ScoredSymbol(SymbolRecord):
    score: float


@dataclass(frozen=True, slots=True)
class SearchResult:
    symbols: list[ScoredSymbol]
    files: list[FileRecord]


@dataclass(frozen=True, slots=True)
class FileInspection:
    file: FileRecord
    imports: list[FileImportRecord]
    importers: list[FileImportRecord]
    symbols: list[SymbolRecord]


@dataclass(frozen=True, slots=True)
class SourceResult:
    path: str
    language: str
    start_line: int
    end_line: int
    total_lines: int
    content: str
    symbol: SymbolCandidate | None = None


@dataclass(frozen=True, slots=True)
class SymbolCounts:
    callers: int
    callees: int
    references: int
    implementations: int
    supertypes: int
    type_users: int
    type_deps: int


@dataclass(frozen=True, slots=True)
class SymbolPreview:
    callers: list[EdgeRecord]
    callees: list[EdgeRecord]
    implementations: list[EdgeRecord]
    supertypes: list[EdgeRecord]


@dataclass(frozen=True, slots=True)
class SymbolInspection:
    symbol: SymbolRecord
    parent: SymbolCandidate | None
    children: list[SymbolCandidate]
    counts: SymbolCounts
    preview: SymbolPreview
    source: SourceResult | None = None


@dataclass(frozen=True, slots=True)
class RelationsAnchor:
    type: Literal["file", "symbol"]
    symbol: SymbolCandidate | None = None
    path: str | None = None


@dataclass(frozen=True, slots=True)
class RelationsResult:
    anchor: RelationsAnchor
    direction: Direction
    depth_used: int
    edges: list[EdgeRecord]
    truncated: bool


@dataclass(frozen=True, slots=True)
class TraceStep:
    depth: int
    symbol: SymbolCandidate
    call_line: int | None
    call_file: str | None
    source: str | None = None


@dataclass(frozen=True, slots=True)
class TraceResult:
    mode: Literal["shortest_path", "call_tree"]
    found: bool
    from_: SymbolCandidate
    steps: list[TraceStep]
    truncated: bool
    to: SymbolCandidate | None = None


@dataclass(frozen=True, slots=True)
class CommunityGraphNode:
    id: str
    parent_id: str | None
    label: str
    kind: Literal["community", "file", "symbol_slice"]
    level: int
    file_count: int
    symbol_count: int
    total_lines: int
    hub_symbols: list[str]
    sample_files: list[str]
    can_drill_down: bool


@dataclass(frozen=True, slots=True)
class CommunityGraphEdge:
    from_: str
    to: str
    weight: int


@dataclass(frozen=True, slots=True)
class CommunityScopeCrumb:
    id: str
    label: str


@dataclass(frozen=True, slots=True)
class CommunityGraphTotals:
    nodes: int
    edges: int
    files: int
    symbols: int
    lines: int


@dataclass(frozen=True, slots=True)
class CommunityGraphResult:
    parent_id: str | None
    level: int
    scope: list[CommunityScopeCrumb]
    nodes: list[CommunityGraphNode]
    edges: list[CommunityGraphEdge]
    totals: CommunityGraphTotals
    truncated_nodes: bool
    truncated_edges: bool


@dataclass(frozen=True, slots=True)
class CommunityLineRange:
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class ResolvedCommunityFile:
    file_path: str
    total_lines: int
    owned_lines: int
    ranges: list[CommunityLineRange]


@dataclass(frozen=True, slots=True)
class ResolvedCommunitySymbol:
    id: str
    file_path: str
    name: str
    kind: SymbolKind
    signature: str | None
    start_line: int
    end_line: int


@dataclass(frozen=True, slots=True)
class CommunityResolution(CommunityGraphNode):
    whole_files: list[str]
    partial_files: list[ResolvedCommunityFile]
    symbols: list[ResolvedCommunitySymbol]
    truncated_symbols: bool


@dataclass(frozen=True, slots=True)
class SourceRange:
    """Inclusive, one-based lines within one stored file."""

    path: str
    start: int
    end: int


@dataclass(frozen=True, slots=True, kw_only=True)
class Scope:
    """Union of selections. Use Scope(all=True) for the entire snapshot."""

    all: bool = False
    files: tuple[str, ...] = ()
    directories: tuple[str, ...] = ()
    ranges: tuple[SourceRange, ...] = ()
    symbols: tuple[str, ...] = ()
    communities: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class Group:
    id: str
    scope: Scope


@dataclass(frozen=True, slots=True)
class Projection:
    """Supply groups for partition, depth for directory, optional parent_id for community."""

    type: Literal["partition", "symbol", "topLevel", "file", "directory", "unit", "community"]
    _: KW_ONLY
    groups: tuple[Group, ...] | None = None
    depth: int | None = None
    parent_id: str | None = None


@dataclass(frozen=True, slots=True)
class VertexId:
    type: Literal["group", "symbol", "topLevel", "file", "directory", "unit", "community"]
    id: str


@dataclass(frozen=True, slots=True)
class Boundary:
    type: Literal["unassigned", "outsideScope", "external"]


Endpoint = VertexId | Boundary


@dataclass(frozen=True, slots=True)
class DependencyRequest:
    """Reuse for graph and evidence. String selectors denote group IDs."""

    projection: Projection
    _: KW_ONLY
    kinds: tuple[EdgeKind, ...] = ()
    scope: Scope | None = None
    impact: VertexId | str | None = None
    dependencies_of: VertexId | str | None = None


@dataclass(frozen=True, slots=True)
class Declaration:
    id: str
    parent_id: str | None
    top_level_id: str
    path: str
    name: str
    kind: SymbolKind
    start_line: int
    start_col: int
    end_line: int
    end_col: int


@dataclass(frozen=True, slots=True)
class PartitionDiagnostic:
    code: str
    groups: tuple[str, ...]
    selector: str
    symbol_id: str | None
    actual: SourceRange | None
    expected: SourceRange | None


@dataclass(frozen=True, slots=True)
class Membership:
    files: tuple[str, ...]
    ranges: tuple[SourceRange, ...]
    symbols: tuple[str, ...]
    recognized_files: int
    scip_indexed_files: int
    source_lines: int


@dataclass(frozen=True, slots=True)
class Coverage:
    unassigned_files: tuple[str, ...]
    unassigned_symbols: tuple[str, ...]
    uncovered: tuple[SourceRange, ...]
    unindexed_files: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class PartitionReport:
    groups: Mapping[str, Membership]
    coverage: Coverage


@dataclass(frozen=True, slots=True)
class CountsByKind:
    weight: int
    by_kind: Mapping[EdgeKind, int]


@dataclass(frozen=True, slots=True)
class DependencyNode:
    id: VertexId
    internal: CountsByKind
    incoming_boundary: CountsByKind
    outgoing_boundary: CountsByKind
    external: CountsByKind
    dependencies: tuple[VertexId, ...]
    dependents: tuple[VertexId, ...]


@dataclass(frozen=True, slots=True)
class DependencyEdge(CountsByKind):
    from_: VertexId
    to: VertexId


@dataclass(frozen=True, slots=True)
class BoundaryEdge(CountsByKind):
    from_: Endpoint
    to: Endpoint


@dataclass(frozen=True, slots=True)
class Condensation:
    """Edges and dependency-first order index the strongly connected components."""

    components: tuple[tuple[VertexId, ...], ...]
    edges: tuple[tuple[int, int], ...]
    dependency_order: tuple[int, ...]


@dataclass(frozen=True, slots=True)
class DependencyGraph:
    nodes: tuple[DependencyNode, ...]
    edges: tuple[DependencyEdge, ...]
    boundaries: tuple[BoundaryEdge, ...]
    total: CountsByKind
    external: CountsByKind
    coverage: Coverage
    analysis_fingerprint: str
    condensation: Condensation
    cycles: tuple[tuple[VertexId, ...], ...]
    impact: tuple[VertexId, ...] | None
    dependencies: tuple[VertexId, ...] | None


@dataclass(frozen=True, slots=True)
class DependencyEvidence:
    from_: Endpoint
    to: Endpoint
    source_id: str | None
    source_file: str
    line: int | None
    col: int | None
    kind: EdgeKind
    roles: int
    target_id: str
    target_name: str
    target_scip_id: str | None
    target: Declaration | None


@dataclass(frozen=True, slots=True)
class DependencyEvidenceResult:
    items: tuple[DependencyEvidence, ...]
    truncated: bool
