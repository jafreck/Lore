"""Native SCIP indexing and read-only queries over Lore databases."""

from __future__ import annotations

import json
import sys
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING, Generic, Literal, TypeVar

from . import _native, models
from ._convert import (
    AmbiguousSymbolError,
    CancelledError,
    IndexingError,
    LoreError,
    SchemaError,
    call,
    decoder,
    encode,
)
from ._native import CancellationToken
from .models import (
    CommunityGraphResult,
    CommunityResolution,
    Direction,
    EdgeKind,
    EdgeRecord,
    FileGraphResult,
    FileImportRecord,
    FileInspection,
    FileRecord,
    IndexResult,
    OverviewResult,
    Path,
    Progress,
    RelationsResult,
    ScipIndexerSpec,
    SearchResult,
    SourceResult,
    StatusResult,
    SymbolCandidate,
    SymbolInspection,
    SymbolKind,
    SymbolRecord,
    SymbolRef,
    TraceResult,
)

if sys.version_info >= (3, 11):
    from typing import Self
elif TYPE_CHECKING:
    from typing_extensions import Self
else:
    # Keep get_type_hints working on 3.10 without a runtime backport.
    Self = TypeVar("Self", bound="_Reader")

__all__ = [
    "AmbiguousSymbolError",
    "CancellationToken",
    "CancelledError",
    "CommunityGraphResult",
    "CommunityResolution",
    "Direction",
    "EdgeKind",
    "EdgeRecord",
    "FileGraphResult",
    "FileImportRecord",
    "FileInspection",
    "FileRecord",
    "Index",
    "IndexResult",
    "IndexingError",
    "LoreError",
    "OverviewResult",
    "Progress",
    "RelationsResult",
    "SchemaError",
    "ScipIndexerSpec",
    "SearchResult",
    "Snapshot",
    "SourceResult",
    "StatusResult",
    "SymbolCandidate",
    "SymbolInspection",
    "SymbolKind",
    "SymbolRecord",
    "SymbolRef",
    "TraceResult",
    "index_codebase",
    "models",
]


def _selector(ref: SymbolRef) -> object:
    if isinstance(ref, str):
        return {"name": ref}
    if isinstance(ref, (SymbolRecord, SymbolCandidate)):
        return {"id": ref.id}
    if isinstance(ref, dict) and (
        set(ref) == {"id"} or "name" in ref and set(ref) <= {"name", "path", "kind"}
    ):
        return ref
    raise LoreError("Specify a symbol name, qualified selector or ID")


def _target(symbol: SymbolRef | None, path: Path | None, symbol_id: str | None) -> object:
    if sum(x is not None for x in (symbol, path, symbol_id)) != 1:
        raise LoreError("Specify exactly one symbol, symbol ID or file")
    if path is not None:
        return {"file": path}
    return {"symbol": _selector(symbol) if symbol is not None else {"id": symbol_id}}


_Handle = TypeVar("_Handle", _native.Index, _native.Snapshot)
_Result = TypeVar("_Result")
_Row = TypeVar("_Row")


class _Reader(Generic[_Handle]):
    def __init__(self, handle: _Handle) -> None:
        self._handle: _Handle | None = handle

    def _get(self) -> _Handle:
        handle = self._handle
        if handle is None:
            raise LoreError("Closed Lore reader")
        return handle

    def __enter__(self) -> Self:
        self._get()
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def close(self) -> None:
        """Release the handle. In-flight reads keep their own references."""
        self._handle = None

    dispose = close

    def _view(self) -> _native.Snapshot:
        handle = self._get()
        return call(handle.snapshot) if isinstance(handle, _native.Index) else handle

    def _query_json(self, operation: str, args: object) -> object:
        raw = call(self._view().query, operation, encode(args))
        return json.loads(raw)

    def _query(self, operation: str, model: type[_Result], args: object = None) -> _Result:
        return decoder(model)(self._query_json(operation, args))

    def _query_optional(self, operation: str, model: type[_Result], args: object) -> _Result | None:
        value = self._query_json(operation, args)
        return None if value is None else decoder(model)(value)

    def status(self) -> StatusResult:
        return self._query("status", StatusResult)

    def overview(
        self,
        *,
        language: str | None = None,
        unit: str | None = None,
        max_hubs: int | None = 15,
        max_directories: int | None = 20,
        directory_depth: int | None = None,
    ) -> OverviewResult:
        return self._query(
            "overview",
            OverviewResult,
            {
                "language": language,
                "unit": unit,
                "maxHubs": max_hubs,
                "maxDirectories": max_directories,
                "directoryDepth": directory_depth,
            },
        )

    def list_files(
        self,
        *,
        language: str | None = None,
        unit: str | None = None,
        path_prefix: Path | None = None,
    ) -> list[FileRecord]:
        return self._query(
            "listFiles",
            list[FileRecord],
            {
                "language": language,
                "unit": unit,
                "pathPrefix": path_prefix,
            },
        )

    def list_file_imports(
        self,
        *,
        language: str | None = None,
        unit: str | None = None,
        path_prefix: Path | None = None,
        include_external: bool = True,
    ) -> list[FileImportRecord]:
        return self._query(
            "listFileImports",
            list[FileImportRecord],
            {
                "language": language,
                "unit": unit,
                "pathPrefix": path_prefix,
                "includeExternal": include_external,
            },
        )

    def file_graph(
        self,
        *,
        language: str | None = None,
        unit: str | None = None,
        path_prefix: Path | None = None,
        scope: Literal["outgoing", "internal", "touching"] = "outgoing",
        kinds: Sequence[EdgeKind] = (),
        include_same_file: bool = False,
    ) -> FileGraphResult:
        return self._query(
            "fileGraph",
            FileGraphResult,
            {
                "language": language,
                "unit": unit,
                "pathPrefix": path_prefix,
                "scope": scope,
                "kinds": kinds,
                "includeSameFile": include_same_file,
            },
        )

    def search(
        self,
        query: str,
        *,
        target: Literal["symbols", "files", "both"] = "symbols",
        kind: SymbolKind | None = None,
        language: str | None = None,
        unit: str | None = None,
        path_prefix: Path | None = None,
        exported_only: bool = False,
        limit: int | None = 20,
    ) -> SearchResult:
        """Search by symbol or file. Pass limit=None for all matches per category."""
        return self._query(
            "search",
            SearchResult,
            {
                "query": query,
                "target": target,
                "kind": kind,
                "language": language,
                "unit": unit,
                "pathPrefix": path_prefix,
                "exportedOnly": exported_only,
                "limit": limit,
            },
        )

    def inspect_symbol(
        self,
        ref: SymbolRef,
        *,
        include_source: bool = False,
        max_preview: int | None = 10,
    ) -> SymbolInspection:
        return self._query(
            "inspectSymbol",
            SymbolInspection,
            [
                _selector(ref),
                {"includeSource": include_source, "maxPreview": max_preview},
            ],
        )

    def inspect_file(self, path: Path) -> FileInspection:
        return self._query("inspectFile", FileInspection, path)

    def relations(
        self,
        symbol: SymbolRef | None = None,
        *,
        file: Path | None = None,
        symbol_id: str | None = None,
        direction: Direction = "incoming",
        kinds: Sequence[EdgeKind] = (),
        depth: int | None = 1,
        include_external: bool = False,
        limit: int | None = 200,
    ) -> RelationsResult:
        return self._query(
            "relations",
            RelationsResult,
            {
                "target": _target(symbol, file, symbol_id),
                "direction": direction,
                "kinds": kinds,
                "depth": depth,
                "includeExternal": include_external,
                "limit": limit,
            },
        )

    def trace(
        self,
        from_: SymbolRef,
        to: SymbolRef | None = None,
        *,
        max_depth: int | None = 5,
        max_nodes: int | None = 50,
        include_source: bool = False,
        max_source_lines: int | None = 40,
    ) -> TraceResult:
        return self._query(
            "trace",
            TraceResult,
            {
                "from": _selector(from_),
                "to": _selector(to) if to is not None else None,
                "maxDepth": max_depth,
                "maxNodes": max_nodes,
                "includeSource": include_source,
                "maxSourceLines": max_source_lines,
            },
        )

    def source(
        self,
        symbol: SymbolRef | None = None,
        *,
        path: Path | None = None,
        symbol_id: str | None = None,
        start_line: int | None = None,
        end_line: int | None = None,
        context_lines: int = 0,
    ) -> SourceResult:
        return self._query(
            "source",
            SourceResult,
            {
                "target": _target(symbol, path, symbol_id),
                "startLine": start_line,
                "endLine": end_line,
                "contextLines": context_lines,
            },
        )

    def community_graph(
        self,
        *,
        parent_id: str | None = None,
        max_nodes: int | None = 50,
        max_edges: int | None = 200,
    ) -> CommunityGraphResult:
        return self._query(
            "communityGraph",
            CommunityGraphResult,
            {
                "parentId": parent_id,
                "maxNodes": max_nodes,
                "maxEdges": max_edges,
            },
        )

    def resolve_community(
        self,
        id: str,
        *,
        include_symbols: bool = True,
        max_symbols: int | None = 200,
    ) -> CommunityResolution:
        return self._query(
            "resolveCommunity",
            CommunityResolution,
            [
                id,
                {"includeSymbols": include_symbols, "maxSymbols": max_symbols},
            ],
        )

    def file(self, path: Path) -> FileRecord | None:
        return self._query_optional("file", FileRecord, path)

    def symbol(self, id: str) -> SymbolRecord | None:
        return self._query_optional("symbol", SymbolRecord, id)

    def symbols_by_id(self, ids: Sequence[str]) -> list[SymbolRecord | None]:
        """Preserve order, duplicates and a None slot for each missing ID."""
        return self._query("symbolsById", list[SymbolRecord | None], ids)

    def resolve_symbol(self, ref: SymbolRef) -> SymbolRecord:
        return self._query("resolveSymbol", SymbolRecord, _selector(ref))

    def callers(self, ref: SymbolRef) -> RelationsResult:
        return self._query("callers", RelationsResult, _selector(ref))

    def callees(self, ref: SymbolRef) -> RelationsResult:
        return self._query("callees", RelationsResult, _selector(ref))

    def shortest_path(self, from_: SymbolRef, to: SymbolRef) -> TraceResult:
        return self._query("shortestPath", TraceResult, [_selector(from_), _selector(to)])

    def call_tree(self, from_: SymbolRef) -> TraceResult:
        return self._query("callTree", TraceResult, _selector(from_))

    def _scan(
        self,
        operation: str,
        row: type[_Row],
        visit: Callable[[list[_Row]], bool | None],
        batch_size: int,
        options: dict[str, object],
    ) -> None:
        if not callable(visit):
            raise LoreError("visit must be callable")
        read = decoder(row)

        def deliver(batch: str) -> bool:
            return visit([read(item) for item in json.loads(batch)]) is not False

        call(self._view().scan, operation, encode([options, batch_size]), deliver)

    def scan_symbols(
        self,
        visit: Callable[[list[SymbolRecord]], bool | None],
        *,
        batch_size: int = 1024,
        language: str | None = None,
        unit: str | None = None,
        path_prefix: Path | None = None,
        kinds: Sequence[SymbolKind] = (),
        exported_only: bool = False,
    ) -> None:
        """Visit batches in definition order. Return False to stop early."""
        self._scan(
            "symbols",
            SymbolRecord,
            visit,
            batch_size,
            {
                "language": language,
                "unit": unit,
                "pathPrefix": path_prefix,
                "kinds": kinds,
                "exportedOnly": exported_only,
            },
        )

    def scan_edges(
        self,
        visit: Callable[[list[EdgeRecord]], bool | None],
        *,
        batch_size: int = 1024,
        language: str | None = None,
        unit: str | None = None,
        path_prefix: Path | None = None,
        kinds: Sequence[EdgeKind] = (),
        source: str | None = None,
        target: str | None = None,
        include_external: bool = True,
    ) -> None:
        """Visit stored edges in source order. Return False to stop early."""
        self._scan(
            "edges",
            EdgeRecord,
            visit,
            batch_size,
            {
                "language": language,
                "unit": unit,
                "pathPrefix": path_prefix,
                "kinds": kinds,
                "source": source,
                "target": target,
                "includeExternal": include_external,
            },
        )


class Snapshot(_Reader[_native.Snapshot]):
    """One pinned generation. A scan needs exclusive use until its visitor returns."""


class Index(_Reader[_native.Index]):
    """A shareable read-only handle. Each operation opens the latest generation."""

    @classmethod
    def open(cls, db_path: Path) -> Index:
        return cls(call(_native.Index, db_path))

    def snapshot(self) -> Snapshot:
        """Pin one generation, independently of the lifetime of this Index."""
        return Snapshot(self._view())


def index_codebase(
    root_dir: Path,
    *,
    db_path: Path | None = None,
    scip_files: Sequence[Path] = (),
    run_indexers: bool = True,
    indexers: Sequence[ScipIndexerSpec] = (),
    include: Sequence[str] = (),
    exclude: Sequence[str] = (),
    languages: Sequence[str] = (),
    respect_gitignore: bool = True,
    max_file_bytes: int = 2 * 1024 * 1024,
    concurrency: int = 4,
    timeout_ms: int = 120_000,
    strict: bool = False,
    cancel: CancellationToken | None = None,
    on_progress: Callable[[Progress], None] | None = None,
) -> IndexResult:
    """Build and atomically publish an index. Only run live indexers on trusted code."""
    if not root_dir:
        raise LoreError("root_dir must be a nonempty path")
    if on_progress is not None and not callable(on_progress):
        raise LoreError("on_progress must be callable")
    options = {
        "rootDir": root_dir,
        "scipFiles": scip_files,
        "runIndexers": run_indexers,
        "include": include,
        "exclude": exclude,
        "languages": languages,
        "respectGitignore": respect_gitignore,
        "maxFileBytes": max_file_bytes,
        "concurrency": concurrency,
        "timeoutMs": timeout_ms,
        "strict": strict,
        "indexers": [
            {
                "id": spec.id,
                "command": spec.command,
                "args": spec.args,
                "languages": spec.languages,
                "requiresCompdb": spec.requires_compdb,
                "inferTsconfig": spec.infer_tsconfig,
                "env": spec.env,
                "cwd": spec.cwd,
            }
            for spec in indexers
        ],
    }
    if db_path is not None:
        options["dbPath"] = db_path

    def progress(raw: str) -> None:
        if on_progress is not None:
            on_progress(decoder(Progress)(json.loads(raw)))

    token = CancellationToken() if cancel is None else cancel
    raw = call(
        _native.build_index, encode(options), token, progress if on_progress is not None else None
    )
    return decoder(IndexResult)(json.loads(raw))
