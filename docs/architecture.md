# Lore architecture

This document describes the implementation represented by the current source
tree. The public front door is the repository README; this file defines storage,
indexing, and serving internals.

## System boundaries

- `src/cli.ts` parses one of eight commands and dispatches to command handlers.
    The CLI is unchanged and alone owns process signals and auto-indexing.
- `@jafreck/lore` is the MCP-free library entry point. `createLore()` is the
    lazy writable composition root; `openReadIndex()` is a synchronous,
    schema-checked read-only root. `@jafreck/lore/queries` exports the same
    read root and read-service types plus transport-independent free adapters;
    it imports no writers, indexers, LSP, or MCP. `@jafreck/lore/indexing`
    exports advanced typed ports; `@jafreck/lore/mcp` exports MCP serving,
    HTTP hosting, and registration. The 13 `src/server/tools` modules are
    Zod adapters that forward to `ReadIndex`, not to writers or index-time
    providers. MCP tool names, inputs, result field names, and coordinate
    conventions are unchanged. `@jafreck/lore/db/read-only` remains the
    low-level handle API.
- `Lore` exposes `index`, `workspace`, `git` (ingestion), `runtime`, and
    `openRead()`. `ReadIndex` exposes `catalog`, `graph`, `search`,
    `architecture`, `health`, and `git` (history/live blame); it exposes no
    raw SQLite handle, writer, indexer, or LSP. Returned read handles are
    caller-owned; `Lore.close()` closes only resources it created. Borrowed
    embedders, loggers, and observers are never disposed by these handles.
- `IndexService` owns public operations and configuration; `RunCoordinator`
    owns one logical writer lease, fencing, transactions, staging views,
    provenance, validation, publication, rollback, and cleanup. `IndexBuilder`
    delegates to the same implementation while retaining `void`/`string[]`
    returns. `IndexPipeline` adapts legacy stages; `IndexWriter` adapts numeric
    fact operations. `IndexPlan` is the advanced composition seam, not a second
    pipeline engine.
- The active pipeline executes ordered `PipelineStage` entries. An array entry
    runs concurrently with `Promise.allSettled`; every stage is disposed after
    success or failure. The `IndexStage`/`StageContext` ports carry typed
    `RunControl`, `StageScope`, `CoverageRead`, `OverlayDeltaRead`,
    `WorkspaceService`, `SourceReader`, `FactStore`, and `RunProvenance`,
    not a raw database, mutable signal, or global staged metadata. Custom plans
    preserve core dependencies and declare disjoint parallel writes.
- `IndexRun` separates baseline/overlay state, selected files and project units
    (`IndexScope`), and SCIP/LSP coverage (`ProviderCoverage`). `OverlayDelta`
    owns changed snapshots, affected paths (including deletions), and stale
    symbol IDs; discovery writes it and derived stages consume it. It is the
    sole stage state contract: `PipelineContext.run` is required for legacy
    stages, and branch/layer/generation/file/coverage mirrors are removed.
- `WorkspaceService` owns physical discovery, canonical paths, project units,
    and compilation-database discovery; `FactStore` owns persisted snapshots,
    fact writes, replacement/deletion, stale IDs, and target repair. `FileKey`
    is branch plus canonical `RepoPath`; `SymbolKey` is a provider/local
    reconciliation key, not a permanent SQLite identity. Providers interpret
    protocols and own process lifecycles; they return facts/diagnostics and
    never take raw SQLite handles or IDs. `IndexWriter` is their numeric
    compatibility adapter. The file deleter belongs to storage, not stages.
- `DerivedIndexService` composes FTS, vectors, metrics, and reverse
    dependencies over a single overlay invalidation input; it does not decide
    publication. SQL transactions stay in `RunCoordinator`.
- `CatalogService` owns anchors, roots, and paths; `GraphService` composes
    traversal and `GraphStore` SQL in `src/db/queries` for effective adjacency,
    callers, importers, subclasses, type references, and file-symbol lookup.
    `src/queries/graph-traversal.ts` supplies pure frontier, DFS, and
    shortest-path strategies; `src/queries` retains free-function adapters.
    `ArchitectureService` composes graph reads and analysis. `SearchService`
    owns FTS/vector fusion and its query cache. `HealthService` owns schema,
    freshness, validation, and run reports. `GitService` owns persisted history
    and live blame; `GitIngestionService` separately owns writes and hooks.
    Shared file scope and bounded ID batching live in
    `src/db/queries/helpers.ts`; symbol and file anchors live in `src/paths.ts`.
- `GraphStore` (`src/db/queries/graph.ts`) owns effective edge adjacency and
    typed callers, importers, subclasses, type references, and file symbol
    lookup; `src/queries/graph-store.ts` remains a compatibility forwarder.
    `openReadIndex()` composes caller-owned services and `adaptReadIndex()`
    borrows an existing connection. Search caches belong to their handle;
    free query functions use the shared legacy cache.
- `RuntimeService` and `LoreRuntime` own only long-lived embedding and
    watch/poll resources they start; injected providers and change sources are
    borrowed. `LiveRefresher` receives `IndexService` and resource factories
    instead of creating a builder per event. Index-time LSP process pools are
    provider-owned, not started by MCP.
- `createLoreMcpServer()` opens no writers. It requires a schema-compatible
    `ReadIndex` or a legacy read-only database, reports `LORE_VERSION` and agent
    usage `instructions`, and registers a fixed list of 13 tool modules. The
    legacy database overload delegates through the same implementation.
- `src/paths.ts` bridges canonical absolute `files.path`
    entries, repo-relative `commit_files.file_path` entries, and caller-supplied
    repo-relative paths using recorded `index_runs.root_dir`.
    `src/server/path-resolution.ts` forwards to it for compatibility.
- `LoreHttpServer` hosts `createLoreMcpServer()` over multi-session Streamable
    HTTP (`127.0.0.1`) backed by a single shared read-only `ReadIndex` and
    optional borrowed embedder, enforcing `Host` validation, payload limits,
    session caps, idle eviction, and bounded shutdown. The object constructor
    accepts `dbPath` and `readOptions`; the legacy positional constructor
    delegates to it. `lore mcp --http` exposes this mode on the CLI.
- `src/validation/fingerprint.ts` computes deterministic input fingerprints
    (`computeIndexFingerprints`) and checks persisted embeddings
    (`hasPersistedEmbeddings`).
- `src/scip/registry.ts` resolves SCIP indexers across `PATH`, `~/.lore/bin`,
    and hoisted ancestor `node_modules/.bin` directories
    (`collectHoistedBinDirs` / `resolveScipExecutablePath`).
- `IndexBuilder.build()`, `update()`, `baselineRebuild()`, and `refresh()`
    accept per-call `{ signal?: AbortSignal }` combined with constructor
    `signal` and `pipelineTimeoutMs`. `validateIndex()` supports
    `expectedHeadSha` (`SOURCE_REVISION_MISMATCH`) and
    `requireExecutedCompilerDiagnostics` for strict C/C++ certification.

The source index stores recognized file snapshots alongside SCIP- and
LSP-derived structural facts.

## Service lifecycle and read behavior

`createLore(options)` performs no I/O; `IndexService.resolveConfiguration()`
resolves and caches repository requests and host grants lazily for that
composition. `Lore.index` owns build, update, rebuild and refresh; `refresh()`
hashes the configured scope, builds when no baseline exists, otherwise applies
only changes/deletions, and returns `publication: null` when nothing ran.
`IndexService.update()` accepts repo-relative or absolute paths and rejects
escapes; the legacy builder continues to document absolute paths and normalizes
legacy inputs before delegating. `WorkspaceService.repoPath()` brands canonical
repository-relative POSIX paths and rejects symlink escapes. `FileKey` pairs
that path with a branch; `SymbolKey` uses provider IDs or local
path/selection/kind/parent evidence, not a permanent database primary key.

`openReadIndex(dbPath, options?)` opens a read-only SQLite connection, asserts
schema compatibility synchronously, and never creates a database or starts
indexing. `Lore.openRead(options?)` opens a caller-owned handle separately from
the composition. `ReadIndex.close()` closes only its handle; embedders,
loggers, and search observers are borrowed. `SearchService.clearCache()` clears
that handle's cache; explicitly injected caches can be shared, while the
legacy global helper clears the shared default cache used by free adapters.

Read selectors consistently apply branch, language, unit and path-prefix scope.
Numeric symbol IDs are global, but an explicitly supplied scope must match:
catalog resolution reports absence or ambiguity, while graph behavior
preserves empty edges for an out-of-scope explicit ID. Query result shapes and
snake_case fields remain stable; new catalog selector fields use camelCase.
`GitService.history()` reads persisted data; `GitService.blame()` can read the
live checkout when explicitly configured via `checkoutRoot`. That root is
containment-checked and never relocates persisted paths or history to `cwd`.
`GitIngestionService.installHooks()` fills root and database from the
composition; hook execution grants must be explicit in hook options and are
not copied from `LoreOptions`.

## SQLite schema v1

The on-disk version is `1` (single alpha schema, no legacy migrations). It is
recorded independently in `lore_meta.schema_version` and SQLite `user_version`;
both markers must be present and agree. Any non-empty database with missing or
disagreeing markers, non-Lore tables, incomplete tables/columns, or a different
schema version is rejected before WAL mode or another mutating pragma is
applied.

Scoped file manifests, filtered-compdb identities, compiler diagnostics, and
required semantic facts are stored in run-provenance JSON columns. Schema
compatibility does not certify those facts: strict and migration-grade
validation independently require complete persisted diagnostic evidence for
executed native C/C++ baselines.

Writable `openDb()` calls initialize empty databases directly at schema v1 in
one transaction—creating relational tables (including `project_units`),
indexes, triggers, and `effective_*` views—and then run capability inspection.

`lore doctor` and its `lore validate` alias open the database read-only. They
return a structured `SCHEMA_MISSING`, `SCHEMA_OUTDATED`, or `SCHEMA_NEWER`
issue rather than changing it; incompatible non-empty databases must be moved
aside (including SQLite sidecars) or replaced with a fresh path and rebuilt
with `lore index --root <dir> --db <fresh-path>`. There are no in-place
migrations, even if both version markers are `1` but revision capabilities
are missing. The MCP server also uses the read-only compatibility gate.

### Table groups

| Group | Tables | Role |
|---|---|---|
| Source | `project_units`, `files`, `symbols` | Manifest-anchored indexing units, absolute source paths, branches, snapshots, hashes, spans, signatures, and enrichment metadata |
| Edges | `symbol_refs`, `type_refs`, `symbol_relationships` | Calls, type use, inheritance/implementation, target IDs, coordinates, and resolution provenance |
| Imports | `file_imports`, `external_deps` | Raw imports/includes, internal file targets, and external package classification |
| Visibility | `baseline_generations`, `branch_revisions`, `dirty_files` | Branch promotion pointers, branch revision/pending state, and path-level overlay selectors |
| Derived | `symbols_fts`, `reverse_deps`, `symbol_metrics` | FTS5 symbol retrieval (with doc comments and split identifier tokens), file-level reverse dependencies, and per-symbol complexity metrics |
| Provenance | `index_runs`, `indexer_runs`, `lore_meta` | Run status and observed HEAD (including failed attempts), provider attempts, configuration, generation, model, and compdb details |
| Git | `commits`, `commit_files`, `commit_refs` | Commit metadata, touched-file statistics, and branch/tag refs |
| Optional vectors | `symbol_embeddings`, `commit_embeddings` | `sqlite-vec` tables created after an embedding provider reports dimensions |

`annotations` remains a schema/query surface, but the active pipeline does not
populate it. `MetricsStage` populates `symbol_metrics` from persisted source
snapshots, spans, and signatures.

### Branch revisions and rebuilds

`branch_revisions` has `branch` as its primary key and owns
`baseline_head_sha`, `overlay_head_sha`, and `pending_generation`.
`baseline_generations` remains the sole owner of the branch's promoted
generation. `index_runs.head_sha` is nullable and records the checkout HEAD
observed by each attempted run, including failed candidates and non-Git/null
cases. The generation sequence stays database-global. Embedding model and
dimensions remain database-global; switching models still requires a fresh
database.

Reservation and clearing record the branch pending generation in the same
transaction. Promotion updates baseline HEAD and the promotion generation
pointer in the same transaction. A successful overlay commit writes overlay
HEAD only for its branch; failed overlays leave the prior overlay HEAD intact.
`last_known_head_sha` is not an authority for either branch field. Validation
before publication reads candidate HEAD from the candidate run; otherwise
`HealthService` reads the branch's promoted revision. `expectedHeadSha` never
reads another branch's global metadata and reports `SOURCE_REVISION_MISMATCH`
for a mismatch. HEAD is an observed checkout revision, not proof that
working-tree snapshots match a clean Git commit.

`HealthService.freshness({ branch })` and MCP tool freshness use that branch's
selectors and revision state; a dirty selector for another branch cannot leak
into the result. `getFreshness(db)` remains a database-global compatibility
adapter; an optional branch argument narrows it explicitly. For `lore_diff`,
the legacy MCP `freshness` describes `new_branch`. The service can report
`source: 'empty'`; MCP preserves `baseline` for that state and the existing
snake_case fields without service-only additions.

## Effective and staging views

Source rows carry `layer` (`baseline` or `overlay`) and `generation`. New
baseline reservations are positive and overlays use generation `0`. A branch
row in `baseline_generations` identifies the visible baseline. `dirty_files` is
keyed by `(path, branch)`.

Persistent views provide current state:

- `effective_project_units`
- `effective_files`
- `effective_symbols`
- `effective_symbol_refs`
- `effective_type_refs`
- `effective_symbol_relationships`
- `effective_annotations`
- `effective_file_imports`
- `effective_symbol_metrics`

For a dirty path, `effective_files` selects its overlay row; a dirty deletion
sentinel can intentionally select no row. For every other path it selects only
the branch's promoted baseline generation. Child views join through that file
set. Public file, symbol, edge, semantic, graph-analysis, cohesion, and structure
queries use effective state.

A baseline writer installs TEMP views with the same names on its connection.
SQLite resolves TEMP objects first, so pipeline stages see only their hidden
candidate generation while all other connections continue to use the persistent
views and the promoted generation.

## Writer coordination and run atomicity

Every `IndexService` writer operation enters `RunCoordinator`/`withDbWriter()`:

1. a process-wide queue serializes operations by canonical database path;
2. a filesystem lease directory records a random owner token and PID, receives
     heartbeats, and supports stale-owner recovery; and
3. the owner atomically claims a monotonic `writer_generation` in SQLite.

Long-running stages periodically assert the database fence. Promotion and
cleanup assert it again, so a process whose filesystem lease was recovered
cannot publish stale work. SQLite runs in WAL mode with foreign keys enabled.

Overlay updates run the complete stage pipeline inside one `BEGIN IMMEDIATE`
transaction. Failure rolls back stage writes and dirty selectors; the retained
run record is then finalized as failed.

Baseline builds and reconciliations cannot hold a writer transaction across
SCIP processes, LSP requests, and model calls. They therefore use a fenced
generation lifecycle:

1. reserve a globally increasing generation, record branch pending state, and
     begin an `index_runs` row with its observed HEAD;
2. write bounded batches into the hidden generation through staging views;
3. compute provider degradation and validate the candidate when a policy is
     configured, using the candidate run's HEAD for revision checks;
4. drop the TEMP views and, in one short immediate transaction, assert the
     writer fence, advance the branch promotion pointer, clear branch dirty
     selectors and pending reservation, publish staged metadata and baseline
     HEAD for that branch, and finalize the run;
5. reclaim inactive baseline and overlay file rows in batches of 200.

If pipeline or validation fails, candidate source rows and their derived symbol
rows are removed while the prior promoted baseline remains visible. Provider
provenance and the failed run remain available for diagnosis. Cleanup after a
successful visibility switch is retryable and cannot turn the published run
into a failure.

Successful `IndexService` runs return `IndexPublication` (`baseline` or
`overlay`, `runId`, branch, generation, `succeeded`/`degraded` status,
`fallbackDegraded`, and optional validation). Failed runs throw. A refresh with
no changes returns `publication: null` instead of inventing a publication.

The atomic visibility claim applies to generation-scoped source state. Git
history tables and provider-run rows are global rather than generation-scoped;
their writes may be observable before a baseline candidate is promoted.

## Active pipeline

Every build, baseline reconciliation, and overlay update uses this exact stage
order:

```
ScipIndexerStage
    → FileDiscoveryStage
    → LspExtractionStage
    → ImportResolutionStage
    → [LspEnrichmentStage + git-history]
    → symbol-resolution
    → ReverseDepsStage
    → MetricsStage
    → EmbeddingStage
    → FtsRefreshStage
    → optional validation
    → baseline promotion (baseline runs only)
```

Promotion and post-promotion garbage collection are managed by `RunCoordinator`
after the pipeline via `src/indexer/baseline-promotion.ts` and are not entries
in the active builder pipeline. Promotion is not an active pipeline stage.
Baseline validation is also outside the list.

| Stage | Current responsibility |
|---|---|
| `ScipIndexerStage` | Baseline only. Discover/persist `project_units`, read per-unit or repo precomputed indexes or run authorized indexers per unit with bounded concurrency (`scip.concurrency`); normalize coordinates; infer `symbols.is_exported` via `export-detection.ts`; write files (with `unit_id`), symbols, imports, calls, type refs, relationships, enrichment metadata, and virtual-dispatch calls through the SCIP provider/fact ports. |
| `FileDiscoveryStage` | Canonicalize symlinked roots, walk the configured source scope through `WorkspaceService`, ensure/persist `project_units`, store snapshots and SHA-256 hashes (with `unit_id`) for files not already inserted by SCIP through `FactStore`, populate the byte-budget source cache, handle overlay replacements/deletions, and reconcile hidden targets. |
| `LspExtractionStage` | For baseline supplementation (tier-ordered round-robin across `(unit, language)` buckets) or changed overlay files, run unit-rooted language servers through the LSP provider in a bounded pool (`lsp.maxConcurrentServers`) using `documentSymbol`, outgoing call hierarchy, hover, and definition requests to write symbols (with `is_exported` inference), call refs, and metadata. It does not create general type refs, imports, or annotations. |
| `ImportResolutionStage` | Extract literal C/C++ includes missing from SCIP, resolve effective imports relative to each file's owning `project_unit` against the indexed file set, and use per-unit validated compdb include paths before bounded path heuristics. |
| `LspEnrichmentStage` | Enrich remaining eligible non-SCIP symbols and edges with hover/definition metadata using pooled unit-rooted language servers. Overlay extraction already enriches ordinary changed files. |
| Git history | When requested, upsert commits, per-file change statistics, refs, and the ingestion watermark concurrently with LSP enrichment. |
| Symbol resolution | Reconcile effective targets, then resolve still-unresolved call, type, and relationship edges. |
| `ReverseDepsStage` | Build candidate reverse dependencies for baselines or refresh outgoing and inbound rows for affected overlay paths through `DerivedIndexService`. |
| `MetricsStage` | Compute deterministic `line_count`, `param_count`, `cyclomatic`, and `max_nesting` for callable symbols from persisted source snapshots, spans, and signatures through `DerivedIndexService`. |
| `EmbeddingStage` | When a provider exists, embed eligible effective symbols (kind, name, signature, type, and doc comment) and optional commit messages; overlay work deletes hidden IDs and hashes inputs to skip unchanged text through `DerivedIndexService`. |
| `FtsRefreshStage` | Insert candidate FTS rows (including `doc_comment` and camelCase/snake_case split identifier tokens) for a baseline or replace only stale/changed overlay symbol rows through `DerivedIndexService`. |

`DerivedIndexService` (`src/indexer/derived-indexes.ts`) composes reverse
dependencies, metrics, embeddings, and FTS behind the same branch/generation
and overlay invalidation inputs. Stages are thin adapters to that service.
Candidate writes use distinct baseline IDs without clearing active rows; cleanup
is explicit and retryable. On overlays without an embedding provider, old
vectors remain inert and effective-symbol joins hide them. `WriteResolutionService`
(`src/resolution/call-graph.ts`) owns write-side symbol and import resolution;
read-side graph traversal and queries remain separate.
Promotion and failed-generation cleanup delegate derived row deletion to the
service inside their fenced, 200-file transactions.

The LSP extraction and enrichment stages use `lsp.supplementation.enabled`
(default `true`) for baseline fallback/repair only. Disabling it leaves live
overlay extraction active; `lsp: false` disables both. The baseline-only
switch is exposed as `--no-lsp-supplementation` on `index`, `refresh`,
`hooks`, and `mcp` with `--root`.

## Data-source roles

### File discovery

`fast-glob` enumerates configured include patterns, merges built-in and caller
exclusions, maps extensions to languages, follows symlinks, canonicalizes every
path, rejects links that leave the indexed root, and de-duplicates physical
files. Discovery guarantees a snapshot for recognized in-scope files; it does
not guarantee structural symbols.

The walker and default LSP registry share 24 language names (driven from
`src/languages/registry.ts`): Bash, C, C++, C#, Dart, Elixir, Elm, Go, Haskell,
Java, JavaScript, Julia, Kotlin, Lua, Objective-C, OCaml, PHP, Python, Ruby,
Rust, Scala, Swift, TypeScript, and Zig. `src/discovery/units.ts` groups walked
files into manifest-anchored `project_units` per language ecosystem (with
workspace consolidation for Cargo/Gradle/Maven workspaces, nearest-enclosing
ownership, root fallbacks, and optional `.lore.config` `units` tier/exclude
settings). Validation reports per-unit coverage (`byUnit`) and treats
`best-effort` units as warning-only when structural symbols are absent.

### SCIP baseline

The default SCIP registry has entries for TypeScript, JavaScript, Python, Java,
Scala, Kotlin, Rust, C, C++, C#, Ruby, PHP, Go, and Dart.

SCIP is baseline-only and compiler/indexer output is authoritative when
present. Lore converts each document's SCIP position encoding to zero-based
UTF-16 storage coordinates, constructs parent relationships, classifies refs,
maps definitions to concrete IDs, preserves unresolved/external refs, and
materializes implementation dispatch edges. Indexer languages come from the
walker-selected file set, not repository-wide indicator-file detection. A
language with no selected files launches no indexer. Multiple available
indexers may contribute to one baseline.

When `scip-clang` emits C header function declarations as references without
header-local symbol information in an explicit scope, Lore recovers those
declarations only when a known SCIP function identity and metadata match a
bounded, source-verified prototype outside a function body. Recovered entries
are marked as forward declarations pointing to the canonical implementation,
and per-indexer `details_json.declarationRecovery` records recovered
declaration/file counts; this never invents symbols for files absent from SCIP.

Precomputed `.scip` files under `scip.indexDir` and executed indexers follow
the containment, grant, and private temporary output rules defined in
[execution-trust.md](execution-trust.md).

### Compilation databases and C/C++

Lore checks, in order, `compile_commands.json`, `build/compile_commands.json`,
`builddir/compile_commands.json`, and `.lore-compdb/compile_commands.json`.
Reading an existing candidate requires no build grant. Parsing is bounded,
never invokes a shell, expands response files under per-entry budgets, and
validates every translation unit and working directory against the project root
plus host-approved external roots.

With an explicit build grant, Lore can run CMake, Meson, or Bear/Make (and
`configure` when needed) to create `.lore-compdb/compile_commands.json`.
`scip-clang` receives only a usable database with at least one live source/cwd
pair. Compdb hashes, validation counts, indexer identity, and degradation detail
are persisted in run provenance and C/C++ reproducibility metadata.

With a host `scipScope`, Lore intersects its canonical file/language selection
with the walker before launching SCIP. Source discovery, refresh hashing, and
imported SCIP documents share this selection. Scoped C/C++ invocations require `{compdb}`;
Lore sorts and deduplicates selected compilation commands, writes them to a
mode-`0600` file inside the private SCIP output directory, and removes that
directory after execution. The source compdb is not modified. The host-selected
file set filters raw entries before parsing commands or response files and
validating their roots. Out-of-scope malformed, stale, or relocated entries do
not degrade scoped execution; the original source bytes are still hashed in
full. Malformed selected entries and selected entries with degraded response
files or other partial-validation diagnostics are rejected rather than repaired
by dropping flags. Without explicit scope, all compdb entries are validated as
before. The typed compdb load/ensure options expose this selection as
`selectedFiles`; repository configuration never supplies it.

The compilation database also supplies include paths for import resolution and
C/C++ header-language evidence. Literal includes then fall back to suffix or
basename matching only when the result is uniquely determined by indexed path
and nearest-directory evidence.

### Scope provenance

Scope records live in schema v1 run-provenance JSON columns.
`index_runs.config_json.scipScope` contains schema version 1,
the canonical root, normalized requested languages/include/exclude globs,
normalized walker selection, sorted canonical root-relative `effectiveFiles`
with language, `languageCounts` (including requested zero-count languages), and
`scopeHash`. The hash is SHA-256 of the canonical JSON manifest without its hash
field; it binds the root and file selection, not source content. Source snapshots
retain their existing per-file content hashes. Scope ordering and duplicate
requests do not affect its identity.

Each SCIP `indexer_runs.details_json.coveredFiles` records canonical imported
document paths. Compdb `details_json.filtered` records `sourcePath`,
`sourceSha256`, `scopeHash`, filtered `sha256`, entry count, and sorted
`translationUnits`. The filtered hash covers the exact serialized compdb bytes;
source identity separately covers the original input bytes. Temporary output
paths and timestamps are not part of these identities. Filtered identity is
also included in the staged C/C++ reproducibility metadata. Precomputed SCIP
inputs have document coverage but no executed/filtered-compdb identity.

`validateIndex(dbPath, { scipScope, walkerConfig })` recomputes the selection, compares
the complete manifest, verifies source and filtered compdb identities for
executed C/C++ providers, and requires successful SCIP document coverage for
every effective file in the relevant baseline generation. A file missing from
SQLite still fails through the manifest. Scope checks cannot be bypassed by
validation include/exclude globs or relaxed thresholds. Migration-grade checks
still enforce provider success, spans, symbols, root/branch, and promotion.
Repository `validation` settings are ignored at an explicitly scoped boundary.
An explicit expected scope is required to certify a scoped migration-grade
baseline; without `walkerConfig`, validation reuses the recorded host walker.
Scoped checks require filesystem access; unscoped health aggregation remains
database-only. Failed candidate manifests remain with their failed runs and
never replace promoted generation metadata.

### Compiler diagnostics and required facts

Executed C/C++ SCIP providers retain a bounded summary of stdout and stderr in
`indexer_runs.details_json.compilerDiagnostics`: `requested`, `complete`, and a
schema-version-1 `summary` containing error/fatal/warning/note counts,
failed/skipped translation-unit counts, diagnostic samples, and each stream's
byte count and SHA-256. Samples use 1-based compiler coordinates and retain at
most 20 entries with 2,000 message characters each. Truncated samples do not
truncate the counts. Capture has an 8 MiB limit per stream; exceeding it fails
the provider instead of certifying a partial capture. The report exposes these
records in `provenance.diagnostics.compiler`.

Native scip-clang invocations force `--show-compiler-diagnostics`. Error and
fatal diagnostics, generated error summaries, failed TU summaries, and skipped
compilation entries reject the generated index before import, including when
scip-clang exits zero. Errors in a selected TU's dependencies also invalidate
that compilation even when the dependency is outside the imported file scope.
Warnings are persisted and reported; `failOnWarnings` determines whether they
are fatal. `SCIP_COMPILER_ERRORS` reports the failures, and
`SCIP_COMPILER_DIAGNOSTICS_UNVERIFIED` rejects missing/incomplete evidence for
executed native providers in strict/migration-grade validation. Precomputed
indexes have no process output and receive an unverified-compilation warning,
not a claim that their compiler execution succeeded. Custom command hosts must
enable their compiler's diagnostic output themselves; captured Clang-style
errors still reject the result.

Validation policies may declare `requiredSymbols` and `requiredCalls`. Every
symbol selector must match a selected effective symbol; every call requirement
must join live effective caller/target IDs with a successful resolution method.
An optional method constraint can require `scip_definition` or another specific
resolved method. Matching text in `callee_name` is insufficient. Requirements
are persisted in the run's validation policy, reused on later validation unless
explicitly replaced, and enforced before promotion. Malformed persisted
requirements produce `REQUIRED_FACTS_INVALID`. No exact symbol/reference count
equality is required across runs. These checks establish the declared facts and
coverage, not exhaustive absence-of-reference guarantees or a repair of upstream
reference loss.

### LSP extraction and enrichment

LSP is enabled as a request by default, but a server starts only with a host
grant and an available executable. One provider-owned coordinator multiplexes
servers by language and disposes them at the end of the stage.

For a baseline, `planBaselineLspSupplementation()` selects:

- every file not sourced by SCIP;
- a SCIP-sourced C/C++ file with zero symbols; and
- a SCIP-sourced C/C++ file containing a repairable symbol span.

The default limit is 500 files with four concurrent file requests. Reaching the
cap records degradation and omits remaining files from structural
supplementation; `strict: true` fails the build instead. Stable one-to-one
symbol reconciliation uses exact path, selection, kind, parent chain, range,
and signature evidence. For C/C++, unconditional raw `#define` declarations
may be added; conditional macros are added only when the language server
exposes the declaration.

For overlays, LSP processes changed files after discovery. It writes document
symbols and outgoing calls, then enriches those files in the same coordinator
pass. Unavailable or failed servers are recorded; affected snapshots can remain
symbol-less.

LSP is index-time only. MCP query handlers never start a language server.
An effective overlay snapshot without symbols is reported separately from
deletion selectors: `getFreshness()` returns `overlay_symbol_less_files` and
`overlay_symbol_less_paths`; doctor reports `overlaySymbolLessFiles` and
`overlaySymbolLessPaths`. Both use the shared effective-file query and cap
path samples at 10; gaps do not imply that a file necessarily should have
symbols, and no database schema change is required.

## Overlay replacement and target repair

Changing a path creates or replaces a generation-0 overlay row and inserts its
`dirty_files` selector. Deleting or excluding an indexed path leaves the dirty
selector without an overlay file row, hiding the baseline path.

Replacing a file changes both file and symbol row IDs. Current-state edges in
unchanged files may still point at the hidden IDs, so schema v1 repairs targets
at three points: the dirty-file insertion trigger, file discovery after all
changes, and symbol resolution before it counts unresolved work.

- Import targets are remapped by stable `(path, branch)` when a replacement
    file exists; otherwise they become stale and are reconsidered by import
    resolution.
- Call, type, and relationship target IDs are cleared when they no longer join
    to `effective_symbols`; their stored definition coordinates and names remain
    available for the resolver.
- A stale edge whose target path becomes effective again returns to unresolved
    work.

Resolution therefore scans branch-scoped effective state even during an
overlay-only run. Reverse dependencies and FTS rows are then refreshed for both
outbound and inbound effects of every affected path.

## Edge and import resolution

SCIP can write a resolved `scip_definition` directly. Remaining symbol edges
use these passes:

1. map an LSP definition path and UTF-16 position to an exact selection/start
     or the uniquely narrowest containing symbol (`lsp_definition`);
2. accept a unique same-file name (`name_same_file`);
3. within compatible language ecosystems, accept a unique name inside the
     caller's own project unit (`name_unit_unique`), or single-file overloads
     inside the caller's unit (`name_single_file`), excluding macro, constant,
     and enum-member kinds;
4. accept a unique compatible-ecosystem name (`name_unique`); and
5. when all eligible compatible-ecosystem overloads reside in one target file,
    select the first candidate (`name_single_file`).

`RESOLVED_METHODS` contains those six methods. Null-target states are
`external_definition`, `ambiguous_definition`, `overlay_stale`, and
`unresolved`. Every edge retains its method so consumers can distinguish
compiler/LSP evidence from name matching.

Imports have a separate taxonomy: `filesystem_exact`,
`compilation_database`, `include_basename_unique`,
`include_basename_nearest`, `include_suffix_unique`,
`include_suffix_nearest`, `external_dependency`, `overlay_stale`, and
`unresolved`. Validation reports exact internal, external, heuristic internal,
and unresolved coverage separately.

## Graph analysis and clustering

`src/resolution/graph-analysis.ts` operates over branch-scoped `effective_*`
views to expose both reusable graph primitives (`computeNonOverlappingLines`,
`findStronglyConnectedComponents`, `findUndirectedConnectedComponents`) and
SQLite-backed analysis (`detectSymbolCycles`, `findConnectedComponents`,
`clusterSymbols`, `buildCodebaseSummary`).

`clusterSymbols()` contracts symbol SCCs, performs same-file and greedy
edge-weight merging, and folds undersized clusters (`minClusterLines`, default
`30`). Line budgets use merged non-overlapping per-file ranges rather than raw
symbol sums so nested symbols (such as methods inside classes) are not
double-counted. By default (`preserveAcyclicity: true`), merges that would
introduce a cycle in the condensed cluster graph are skipped. Resulting
`SymbolCluster` rows receive deterministic sequential IDs (`0..N-1`) and carry
their outbound `dependsOn` cluster IDs. `buildCodebaseSummary()` builds on
`clusterSymbols()` to report `totalLines`, per-file 1-based `fileMetrics`,
representative module `symbols`, connected components, and any remaining
cyclic module groups.

## FTS, vectors, and Git data

`symbols_fts` indexes `name`, `kind`, and a composite `signature` column built
from `resolved_type_signature`, `resolved_return_type`, `signature`,
`doc_comment`, `name`, and `splitIdentifierTokens(name)` (splitting camelCase,
PascalCase, snake_case, kebab-case, and qualified identifiers). Multi-term FTS5
queries attempt `AND` first and fall back to `OR`. A hidden baseline inserts
rows under globally unique candidate symbol IDs without deleting active rows.
Queries join FTS row IDs through `effective_symbols`; post-promotion cleanup
removes inactive IDs. Overlay refresh deletes stale IDs and rewrites only
changed-file symbols.

Embeddings are optional. The default provider is Transformers.js using
`onnx-community/Qwen3-Embedding-0.6B-ONNX`, CPU, and `q8`; dimensions are
detected at initialization and recorded with the model.
`buildStructuralEmbeddingText()` combines `kind + name`, `signature`,
`resolved_type_signature`, `resolved_return_type`, `doc_comment`, and `name`
(deduplicated). Batches are bounded by estimated tokens (32,768) and item count
(512), and overlay SHA-256 hashes skip unchanged input. Semantic and fused query
modes fall back to structural search when a compatible query provider or vector
table is unavailable. An explicit disabled policy prevents both provider use and
reuse of the model recorded in `lore_meta`.

Git ingestion is optional and traverses all refs unless configured otherwise.
It stores commit headers, parents, touched paths and line statistics, and refs.
When both history and embeddings are enabled, commit messages receive vectors;
semantic history falls back to recent commits without them.

## MCP registry and serving architecture

`buildToolModules()` registers a fixed list of 13 statically imported tool
modules with direct Zod input schemas; it does not scan a directory. Every
handler returns one MCP text item containing
JSON, wrapped with structured logging and legacy freshness injection on object
results. An explicit `branch` scopes freshness (the resolved `new_branch` for
`lore_diff`); without one it remains a database-global aggregate. The legacy
`baseline` source value also represents empty state. Built-in tool registration
receives `ReadIndex`; legacy custom tools can explicitly adapt a raw SQLite
dependency. See [README.md](../README.md#mcp-tools) for user-facing descriptions
and usage limits.

| Tool | Primary data sources and caps |
|---|---|
| `lore_architecture` | `graph-analysis.ts` over `effective_files`, `effective_symbols`, `effective_symbol_refs`, `effective_type_refs`, `effective_file_imports` |
| `lore_lookup` | `effective_files`, `effective_symbols`, optional `symbol_embeddings` |
| `lore_search` | `symbols_fts` joined through `effective_symbols`, optional `symbol_embeddings` (RRF `k=60`) |
| `lore_graph` | `effective_symbol_refs`, `effective_file_imports`, `effective_symbol_relationships`, `effective_type_refs`; 1–5 hops, 1,000-edge cap, optional semantic query |
| `lore_snippet` | `effective_files.source` and `effective_symbols` spans (1-based presentation coordinates) |
| `lore_blame` | Live `git` execution against checkout, optionally resolved via `effective_symbols` |
| `lore_history` | `commits`, `commit_files`, `commit_refs`, optional `commit_embeddings` (limit default 20, max 200) |
| `lore_trace` | Branch- and language-ecosystem-filtered `effective_symbol_refs` + `effective_files.source` (cross-unit traversal with optional `from_unit`/`to_unit` endpoint disambiguation); forward DFS capped by `max_nodes` (default 50, max 200) or shortest path |
| `lore_diff` | Branch-to-branch `effective_symbols` comparison (`is_exported = 1` by default, or all symbols when `exported_only: false`) |
| `lore_cohesion` | Repo-relative directory grouping via `path-resolution.ts` over up to 10,000 resolved `effective_symbol_refs` |
| `lore_structure` | Repo-relative directory grouping via `path-resolution.ts` over up to 10,000 `effective_file_imports` |
| `lore_dependents` | Transitive callers, importers, and subclasses (1–5 hops, 1,000-row cap per category) plus direct `effective_type_refs` |
| `lore_metrics` | `effective_symbol_metrics` joined to callable `effective_symbols` (`function`, `method`, `constructor`) |
