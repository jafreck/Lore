# Lore architecture

`lore` is synchronous by default. `lore-cli` owns argument parsing, terminal
output, signal handling and optional first-run bootstrap. `lore-mcp` accepts an
already-open `Index` and exposes read-only tools over caller-provided streams,
stdio or loopback Streamable HTTP. `bindings/node` and `bindings/python`
expose the library through Node-API and PyO3. Neither binding needs the CLI or
MCP server. `bindings/adapter.rs` privately shares their Serde conversions,
indexing options and dispatch to `Snapshot` methods. No adapter has a
separate indexing or graph implementation.
The core does not depend on the adapters. Only the
optional `tokio` feature adds a runtime dependency to `lore`.

## Writing one generation

`Indexer::run` delegates to `index_codebase(IndexOptions)` in
`crates/lore/src/pipeline.rs`. `Indexer::precomputed(root)` disables all
subprocesses; `Indexer::new(root)` permits live tools on trusted code.
`Progress` callbacks run on the indexing thread. A cloneable `CancellationToken`
signals cooperative cancellation; the writer checks it during work and before
publication. `Progress::Indexed` is emitted only after a successful swap.
No migration or background writer runs on the query path.

1. **Discover.** Walk the canonical root, apply nested `.gitignore` rules,
   includes, exclusions, language filters and the size limit (2 MiB by default).
   Canonical files are visited at their real paths, not again through symlinks.
   Ownership is `ecosystem:relative/root` (`.` for the repository). Cargo
   workspaces, Gradle settings, Maven modules, .NET solutions and CMake/Meson
   roots take precedence over nested project files. Prefer a closer existing
   compilation database inside a C-family workspace. Never generate one.
2. **Collect.** Load precomputed indexes in argument order. For trusted live
   builds, bounded worker threads run registered indexers at unit roots.
   Each unit has a result slot, so completion order cannot change the merged
   input. Commands use argument vectors, optional environment/cwd overrides,
   and `{output}`, `{projectName}` and `{compdb}` substitutions. Fixed-output
   tools serialize access to their working directory and preserve the original
   `index.scip` by rename. A timeout or cancellation terminates the process
   group on POSIX or the job on Windows. `run_indexers = false` skips all
   process launches. Optional Git metadata is read from files.
3. **Ingest.** Insert units and snapshot source one file at a time. Skip binary
   or oversized files. Resolve relocated SCIP project roots, merge documents,
   prefer typed ranges to legacy integer ranges and convert UTF-8/16/32 offsets
   to **1-based lines and UTF-16 columns**. Embedded document text is subject
   to the same filters. Choose canonical definitions before resolving references.
   Recover enclosing spans when tools only give selection ranges. A symbol's ID
   is the first 20 lowercase hex digits of SHA-256 over its exact non-local
   SCIP string. File paths are repo-relative POSIX paths.
4. **Publish.** Reconcile precomputed coverage. In strict mode any non-indexed
   unit aborts the build with structured diagnostics. Otherwise partial coverage
   is reported per unit. Bulk rebuild FTS5 before enabling sync triggers, derive
   the hierarchical communities, write metadata and run `ANALYZE`. The writer
   uses a transaction on a unique sibling temporary file with DELETE journaling.
   Commit, close and check cancellation before atomically persisting the file.
   On failure, dropping the staging guard removes the temporary database and
   leaves the published generation intact.

## Portable storage

The schema remains `lore-scip-v2`, SQLite `user_version = 2`. See
[`schema.sql`](../crates/lore/src/schema.sql) and [`fts.sql`](../crates/lore/src/fts.sql).

| Table | Purpose |
|---|---|
| `meta` | Version, format, canonical root, timestamp and optional Git HEAD |
| `units` | Manifest, hash, chosen indexer, status and diagnostics |
| `files` | Source, language, ownership, hash, size, line count and SCIP coverage |
| `symbols` | Stable identity, selection and enclosing ranges, parent, docs, signature, visibility |
| `symbols_fts` | External-content FTS5 over names, identifier tokens, signatures and docs |
| `edges` | Call sites, references, type references, implementations, inheritance, overrides and imports |
| `file_imports` | Importing file, raw specifier, resolved file or external package |
| `communities` | Hierarchy, labels, counts, hubs, samples and drill-down state |
| `community_members` | Leaf ownership of top-level symbols or files without symbols |
| `community_edges` | Directed weights between siblings, scoped by parent |

`edges.target_id` deliberately has no foreign key. A `LEFT JOIN` at query
time determines whether a target is external. Unresolved symbols and calls
remain visible without synthetic definitions.

## Reading and serving

`Index::open` checks an existing file read-only, including required tables,
format and versions. A missing or incompatible database is never initialized
by a reader. Rebuild incompatible data explicitly with `lore index`. Only
`lore mcp --root` can bootstrap a **missing** database before opening it.

Each `Index` operation obtains an immutable `Snapshot` of the current generation.
`Index` is `Send + Sync`; `Snapshot` is `Send` and owns one read-only connection.
Use `index.snapshot()` to group multiple queries. The open file pins a generation
across a concurrent POSIX rename; the next request opens the replacement.
On Windows, close outstanding snapshots before replacing the file. Query
source comes from `files.source`, not the working tree.

`symbol` and `file` read definitions or metadata directly, returning `None`
on a miss. `symbols_by_id` left-joins chunks of input IDs against the symbol
index, keeping one slot per input position. `Snapshot::scan_symbols` and
`scan_edges` use a single statement each. Filters run in SQL: language,
unit and path prefix refer to the definition or source file. Symbols sort by
file, selection position and ID; edges by source file, position and edge ID.
The visitor receives owned batches of up to the requested positive size and
can stop with `ControlFlow::Break` or an error. No SQLite row or statement
borrows escape the snapshot.

`resolve_symbol` accepts an ID or a name with optional path and `SymbolKind`. Qualified
names accept `.` or `::`. Ambiguity carries ordered candidates; the CLI exits
1 and MCP returns candidates as a normal result. Search combines exact hits
with BM25-ranked prefix queries. Relations traverse unique edges by hop;
trace follows calls for shortest paths or bounded forward trees. The file
graph can select outgoing, internal or touching edges.

`RelationsOptions` and `SourceOptions` require exactly one `Target::Symbol`
or `Target::File`. For file relations with no kinds or only `import`, Lore
reads `file_imports` and exposes `EdgeEndpoint::File` or an unresolved
`EdgeEndpoint::Specifier`. Stored SCIP edges, including SCIP import uses,
have `EdgeEndpoint::Symbol` targets, even when unresolved. The adapters
retain the flat `sourceId` and `targetId` string representation. In Rust,
`None` removes a result or depth cap; constructors and omitted fields keep
bounded defaults. Search, relations and trace reject zero caps with
`Error::Invalid`, including hop, node and source snippet limits. CLI and MCP
retain their own defaults and validation. Their free-form `kind` filters
apply only to symbols selected by name or search: empty means no filter,
and unknown kinds match no symbols without excluding files.

Communities are computed at build time. Top-level entities absorb nested
references, and files without symbols retain membership. Deterministic
Louvain grouping uses undirected weights for clustering but keeps directed
weights for navigation. Reading a scope returns child nodes, breadcrumbs
and edges. Resolving a node aggregates descendant ownership, merging intervals
for files split across leaves rather than counting whole files twice.

MCP pins a snapshot per tool call. HTTP binds `127.0.0.1` only, validates
Host and Origin, and bounds request size and session count. Deletion, idle
eviction and shutdown close the corresponding event streams. Diagnostics
never share the stdio protocol output.

## Source ownership and dependencies

`analysis` is a synchronous read path over the same schema. `Scope` unions
repository-relative files, directory subtrees (component matches), inclusive
1-based line ranges, symbol IDs and community IDs. Use `Scope::all()` explicitly;
an empty selection does not widen a query. Absolute paths and escapes are invalid.
`Partition` retains the input sequence until names have been checked. IDs are
opaque, nonblank and case-sensitive. A `ResolvedPartition` borrows its snapshot;
the graph, evidence batches and reports own their data. Different partitions
can be compared on the same open generation. With Tokio return owned results
from `with_snapshot` or `with_snapshot_cancellable`.

The catalog reads file metadata and declaration spans and parent links in
two statements, without source or documentation blobs. Same-file ancestry
stops at missing parents, cycles and file boundaries. Community selection uses
one recursive bulk query for descendant leaf memberships, not a preview.
Selecting all of a file through a community includes its module sites and
zero-symbol files. Partial memberships follow the actual top-level symbols
and their descendants, not a bounding box. A symbol selector owns its same-file
subtree only. Two unrelated declarations on one line can have distinct owners;
line-only lookup reports `ambiguousSite` when it cannot choose.

Within each group whole files subsume slices, adjacent intervals merge, and
each touched top-level declaration must fit fully. Across groups, explicit
intervals are checked by a sorted sweep and declaration ownership by ID.
`INVALID_PARTITION` includes diagnostics with codes, selectors, affected
groups, symbols and bounds where applicable. Incomplete coverage is not an
error. Membership distinguishes whole files, partial ranges, declaration IDs,
recognized files, SCIP coverage and unique source lines. Coverage is for
the ownership map, independent of the edge filter: unassigned files and
declarations, uncovered lines and files without SCIP are separate lists.

Projection defines vertex identity, not selection. Built-ins are symbol,
file-local top-level declaration, file, directory (first `depth` directory
components, nearest existing directory for shallow paths, `.` at root),
unit (unknown is unassigned) and community (roots or the immediate children
of one parent, never a level number). A custom projection uses a partition.
Optional analysis scope selects **touching** occurrences, including incoming
uses. Endpoints outside that selection are `outsideScope`; a known definition
without an owner is `unassigned`; a missing target definition is `external`.
Only a source inside the selection can contribute an external occurrence.
Boundary evidence retains original endpoint identities.

Each stored `edges` row counts once, including same-line and same-file uses.
Omitted or empty kinds mean all; duplicates have no effect. SCIP `import`
counts do not include `file_imports`, clustering weights or synthetic links.
Explicit site ownership takes precedence over same-file source identity;
module-level uses may have no source symbol, and missing sites stay missing.
The target always follows the definition. `A -> B` means A uses B. Sum
inter-vertex weights, node internal counts and boundary pair weights to
recover `total`. Node incoming/outgoing boundary counts and external totals
are **subtotals**, not additional occurrences. Each weight is the sum of
checked per-kind counts. Node rejects analysis numbers outside the exact
JavaScript safe integer range.

IDs and paths use binary UTF-8 order, kind maps use `EdgeKind` declaration
order, and diagnostics sort by code, groups, selector, symbol and ranges.
Evidence sorts by source path, line, UTF-16 column, source ID, target ID,
kind text, roles, target name and SCIP ID (null first). Identical rows retain
multiplicity. A second pass filters a directed pair using the same classifier;
select the same vertex twice for internal evidence, or use an explicit
boundary selector. The graph retains the catalog only during construction,
not the raw edges. Memory scales with files, declarations, ownership intervals
and distinct projected pairs. Evidence uses bounded batches plus SQLite sort
space. There is no per-group or per-edge query. Repeated evidence requests
repeat the scan. No persistent cache or schema migration is required.

Reachability walks one direction without building transitive closure.
Iterative strongly connected components include isolated vertices. Only
multi-vertex components are cycles. Condensation edges and dependency-first
order refer to zero-based component indices; members, components and equally
ready ties use vertex order. Bindings request optional reverse impact and
forward dependencies alongside the native graph. Group strings are shorthand;
other vertices use tagged IDs. A scan reserves its snapshot until completion
and reentrant reads fail promptly. Native cancellation checks occur during
catalog construction, aggregation, batch delivery and condensation.

`snapshot_fingerprint()` streams SHA-256 over `snapshot-v1`, table and row
markers, and typed null, big-endian integer or length-prefixed UTF-8 fields
in canonical fact order. It includes units, file hashes and coverage,
definitions, parentage, coordinates, raw edge multiplicity, file imports,
community hierarchy, members and weights. It excludes absolute checkout
root, DB path, row IDs, timestamps and build duration. `analysis_fingerprint()`
hashes a separate `analysis-v1` ordered JSON tuple: projection (null for a
partition), normalized ownership, scope, kinds and aggregate graph with
the fingerprint field empty. A location-only change may affect just the
snapshot fingerprint. Compare both when tracking evidence. Neither digest
authenticates the data or checks the live filesystem.

## Optional Tokio adapter

`lore::tokio` uses the caller's Tokio runtime and `spawn_blocking`, not a new
runtime, a connection pool or a second query implementation. A missing runtime
or failed worker join returns `Error::Task`. Other errors retain their domain
types. `AsyncIndex::open` validates through `Index::open`. `with_snapshot`
opens one immutable generation on a worker, passes `&Snapshot` to the blocking
closure, and drops the connection there. The result must be `Send + 'static`.
`search` and `overview` are conveniences on top of that same path.

Each open handle and all its clones share a semaphore (four reads by default,
configurable with `open_with_limit`). Independent opens have independent read
budgets. Opening and `lore::tokio::index_codebase` share a separate four-slot
process-wide semaphore. This is not a per-destination write lock; coordinate
builds targeting the same path. `Indexer::concurrency` still limits live tools
within one build. Acquire a slot asynchronously **before** spawning. The
worker owns it until it exits, even if the awaiting task is dropped.

`with_snapshot_cancellable` and indexing accept the existing cancellation
token. Cancellation wakes queued waiters. After admission each job checks both
the caller's token and a private signal set on future drop. A connection-local
SQLite progress handler checks cancellation roughly every 1,000 VM instructions
on reads and staging writes; interruptions map to `Error::Cancelled`. Builds
also retain the synchronous pipeline's checkpoints. Neither a running callback
nor arbitrary Rust work can be forcibly stopped. Check a captured token in
long loops. To wait for cleanup, cancel explicitly **and await** the future.

## Node-API adapter

`bindings/node` is a standalone Cargo workspace with its own lockfile and a
path dependency on `lore` without Tokio. The ESM entry point loads the host
`dist/lore.node` with `createRequire`. `npm pack` builds this artifact alongside
the compiled JS and declarations. It is a platform-specific package, not a
universal binary; the CI smoke test installs its tarball in a separate consumer.

napi-rs `AsyncTask` uses Node's shared libuv worker pool for opens, queries and
indexing. No CLI or MCP server is involved. A job owns either a cloned `Index`
or an `Arc<Mutex<Snapshot>>`; the latter serializes access to one connection.
`close()` releases the JS handle immediately. Already submitted jobs retain
their handles through completion, and a pinned snapshot outlives its index.
The explicit synchronous facade uses the same Rust dispatch on the JS thread.

Batch scans use a dedicated cursor thread with bounded request/response
channels. An async read of the next batch uses the worker pool; no pool
worker waits for a JS visitor. The cursor temporarily takes the pinned
connection out of its mutex and restores it before signaling completion.
Returning `false`, throwing, aborting or closing stops delivery. Group
memberships cross the shared bridge as sorted pairs so numeric-looking
IDs retain native order in a JS `Map` and a Python mapping.

TypeScript translates flat selectors and omits `undefined` fields. Rust
deserializes options and serializes results through the core's camelCase
Serde contracts. Rust encodes data and domain errors as JSON strings (on
the worker for async calls), avoiding napi-rs's one-million-value conversion
limit. The wrapper parses them on the JS thread; reader handles stay native.
Callers receive ordinary values, including `null` for a missing lookup, and
typed errors with codes and structured payloads.
Indexing maps `AbortSignal` to the core cancellation token, not to an early
promise rejection. A thread-safe queue delivers progress without blocking the
worker. TypeScript awaits each callback in order and drains the queue before
settling. A throw or rejection requests cancellation, skips later callbacks
and rejects indexing with the original cause after the worker finishes.
`runIndexers: false` bypasses all external tools.
Cancellation racing the final atomic rename cannot roll it back.

## Python adapter

`bindings/python` is a standalone, unpublished Cargo workspace with a locked
path dependency on `lore` and no Tokio feature. Maturin builds a mixed
`lore` package with an `abi3` extension (`lore._native`, CPython 3.10+) and
typed Python dataclasses. CI installs the built wheel in a clean environment
before running the golden tests. No Python dependency or Node runtime is
required to query a database or ingest precomputed SCIP.

`Index.open` validates once, then acquires a new native snapshot per read.
Explicit snapshots share a single connection protected by a mutex. PyO3
detaches from Python for opens, queries, serialization, scans and indexing.
`close()` drops the Python reference; in-flight operations retain their
own handles. Ordinary reads on a pinned snapshot serialize. Scans take the
connection out of the mutex for the duration of the scan, so a callback
never runs under the lock. Concurrent or reentrant reads on that snapshot
fail with `INVALID_ARGUMENT` rather than blocking. Batches are converted as
they arrive; a visitor returning `False` stops the native scan.

The Python layer maps camelCase fields to snake_case (`from` to `from_`).
It preserves optional values and ordered lists, including missing ID slots.
Native errors become `LoreError` subclasses with typed payloads. Progress
callbacks run inline on the indexing thread with Python reattached. A callback
exception stops delivery, cancels the token and is re-raised after cleanup.
The final `indexed` callback runs **after** publication. Use `asyncio.to_thread`
to move synchronous operations off an event loop; the extension starts no
async runtime. Request cancellation explicitly through `CancellationToken`.
