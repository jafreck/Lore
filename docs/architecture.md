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
