# Lore architecture

This document describes the implementation represented by the current source
tree. The public front door is the repository README; this file defines storage,
indexing, and serving internals.

## System boundaries

- `src/cli.ts` parses one of eight commands and dispatches to command handlers.
- `@jafreck/lore` is the MCP-free library entry point; `@jafreck/lore/queries`
    exposes transport-independent query operations and `@jafreck/lore/mcp`
    exports MCP serving, HTTP hosting, and registration. The 13 `src/server/tools`
    modules are adapters containing Zod schemas and forwarding to `src/queries`.
    The CLI owns process signals and auto-indexing; `LoreRuntime` owns only
    resources it starts and exposes `start()`/`shutdown()`.
- `openReadIndex()` composes caller-owned read-only `catalog`, `graph`,
    `search`, `architecture`, `health`, and `git` services without starting
    indexing or MCP. The legacy `adaptReadIndex()` adapter borrows an existing
    connection. Search caches belong to their handle; free query functions use
    the shared legacy cache. Injected embedders and loggers are borrowed.
- `IndexBuilder` owns configuration resolution, writer serialization, database
    lifetime, pipeline construction, validation, and baseline promotion.
- `IndexPipeline` executes ordered `PipelineStage` entries. An array entry runs
    concurrently with `Promise.allSettled`; every stage is disposed after success
    or failure.
- `IndexRun` separates baseline/overlay state, selected files and project units
    (`IndexScope`), and SCIP/LSP coverage (`ProviderCoverage`). `OverlayDelta`
    owns changed snapshots, affected paths (including deletions), and stale
    symbol IDs; discovery writes it and derived stages consume it. It is the
    sole stage state contract: `PipelineContext.run` is required, and legacy
    branch/layer/generation/file/coverage mirrors are removed.
- `IndexWriter` is the prepared, provider-independent fact writer. SCIP and
    LSP share file replacement and symbol/call persistence; SCIP type,
    relationship, import, and bulk virtual-dispatch writes also use it.
    Provider interpretation and transaction boundaries remain with their stages.
- `GraphStore` (`src/db/queries/graph.ts`) owns effective edge adjacency and
    typed callers, importers, subclasses, type references, and file symbol
    lookup; dependents supplies presentation only. `src/queries/graph-store.ts`
    remains a compatibility forwarder. `graph-traversal.ts` supplies frontier, DFS, and shortest-path
    strategies. Shared file scope and bounded ID batching live in
    `src/db/queries/helpers.ts`; symbol and file anchors live in `src/paths.ts`.
- `LoreRuntime` owns long-lived embedding and watch/poll resources. Index-time
    LSP coordinators remain stage-owned.
- `createLoreMcpServer()` opens no writers. It requires a schema-compatible
    `ReadIndex` or a legacy read-only database, reports `LORE_VERSION` and agent
    usage `instructions`, and registers a fixed list of 13 tool modules.
- `src/paths.ts` bridges canonical absolute `files.path`
    entries, repo-relative `commit_files.file_path` entries, and caller-supplied
    repo-relative paths using recorded `index_runs.root_dir`.
    `src/server/path-resolution.ts` forwards to it for compatibility.
- `LoreHttpServer` hosts `createLoreMcpServer()` over multi-session Streamable
    HTTP (`127.0.0.1`) backed by a single shared read-only SQLite connection and
    optional embedder, enforcing `Host` validation, payload limits, session caps,
    idle eviction, and bounded shutdown. `lore mcp --http` exposes this mode on
    the CLI.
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
issue rather than changing it; incompatible databases must be rebuilt with
`lore index`. The MCP server also uses the read-only compatibility gate.

### Table groups

| Group | Tables | Role |
|---|---|---|
| Source | `project_units`, `files`, `symbols` | Manifest-anchored indexing units, absolute source paths, branches, snapshots, hashes, spans, signatures, and enrichment metadata |
| Edges | `symbol_refs`, `type_refs`, `symbol_relationships` | Calls, type use, inheritance/implementation, target IDs, coordinates, and resolution provenance |
| Imports | `file_imports`, `external_deps` | Raw imports/includes, internal file targets, and external package classification |
| Visibility | `baseline_generations`, `branch_revisions`, `dirty_files` | Branch promotion pointers, branch revision/pending state, and path-level overlay selectors |
| Derived | `symbols_fts`, `reverse_deps`, `symbol_metrics` | FTS5 symbol retrieval (with doc comments and split identifier tokens), file-level reverse dependencies, and per-symbol complexity metrics |
| Provenance | `index_runs`, `indexer_runs`, `lore_meta` | Run status and observed HEAD, provider attempts, configuration, generation, model, and compdb details |
| Git | `commits`, `commit_files`, `commit_refs` | Commit metadata, touched-file statistics, and branch/tag refs |
| Optional vectors | `symbol_embeddings`, `commit_embeddings` | `sqlite-vec` tables created after an embedding provider reports dimensions |

`annotations` remains a schema/query surface, but the active pipeline does not
populate it. `MetricsStage` populates `symbol_metrics` from persisted source
snapshots, spans, and signatures.

`branch_revisions` owns the branch's `baseline_head_sha`, `overlay_head_sha`,
and `pending_generation`. `index_runs.head_sha` records the observed checkout
HEAD for each attempt, including failed candidates and non-Git runs (`null`).
Baseline promotion updates that branch's HEAD and generation pointer atomically;
successful overlays publish their own observed HEAD, and failed overlays retain
the prior value. The global `last_known_head_sha` is diagnostic only and never
supplies branch revision fields. HEAD does not certify that working-tree
snapshots are clean Git contents. Generation reservation remains globally
monotonic; embedding model and dimensions remain database-global.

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

Every `IndexBuilder` writer operation enters `withDbWriter()`:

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
     configured;
4. drop the TEMP views and, in one short immediate transaction, assert the
     writer fence, advance the branch promotion pointer, clear branch dirty
     selectors, publish staged metadata and branch HEAD, clear the branch
     reservation, and finalize the run;
5. reclaim inactive baseline and overlay file rows in batches of 200.

If pipeline or validation fails, candidate source rows and their derived symbol
rows are removed while the prior promoted baseline remains visible. Provider
provenance and the failed run remain available for diagnosis. Cleanup after a
successful visibility switch is retryable and cannot turn the published run
into a failure.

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

Promotion and post-promotion garbage collection are managed by `IndexBuilder`
after the pipeline via `src/indexer/baseline-promotion.ts` and are not entries
in the active builder pipeline.

| Stage | Current responsibility |
|---|---|
| `ScipIndexerStage` | Baseline only. Discover/persist `project_units`, read per-unit or repo precomputed indexes or run authorized indexers per unit with bounded concurrency (`scip.concurrency`); normalize coordinates; infer `symbols.is_exported` via `export-detection.ts`; write files (with `unit_id`), symbols, imports, calls, type refs, relationships, enrichment metadata, and virtual-dispatch calls. |
| `FileDiscoveryStage` | Canonicalize symlinked roots, walk the configured source scope, ensure/persist `project_units`, store snapshots and SHA-256 hashes (with `unit_id`) for files not already inserted by SCIP, populate the byte-budget source cache, handle overlay replacements/deletions, and reconcile hidden targets. |
| `LspExtractionStage` | For baseline supplementation (tier-ordered round-robin across `(unit, language)` buckets) or changed overlay files, run unit-rooted language servers in a bounded pool (`lsp.maxConcurrentServers`) using `documentSymbol`, outgoing call hierarchy, hover, and definition requests to write symbols (with `is_exported` inference), call refs, and metadata. It does not create general type refs, imports, or annotations. |
| `ImportResolutionStage` | Extract literal C/C++ includes missing from SCIP, resolve effective imports relative to each file's owning `project_unit` against the indexed file set, and use per-unit validated compdb include paths before bounded path heuristics. |
| `LspEnrichmentStage` | Enrich remaining eligible non-SCIP symbols and edges with hover/definition metadata using pooled unit-rooted language servers. Overlay extraction already enriches ordinary changed files. |
| Git history | When requested, upsert commits, per-file change statistics, refs, and the ingestion watermark concurrently with LSP enrichment. |
| Symbol resolution | Reconcile effective targets, then resolve still-unresolved call, type, and relationship edges. |
| `ReverseDepsStage` | Build candidate reverse dependencies for baselines or refresh outgoing and inbound rows for affected overlay paths. |
| `MetricsStage` | Compute deterministic `line_count`, `param_count`, `cyclomatic`, and `max_nesting` for callable symbols from persisted source snapshots, spans, and signatures. |
| `EmbeddingStage` | When a provider exists, embed eligible effective symbols (kind, name, signature, type, and doc comment) and optional commit messages; overlay work deletes hidden IDs and hashes inputs to skip unchanged text. |
| `FtsRefreshStage` | Insert candidate FTS rows (including `doc_comment` and camelCase/snake_case split identifier tokens) for a baseline or replace only stale/changed overlay symbol rows. |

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
grant and an available executable. One stage-owned coordinator multiplexes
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
