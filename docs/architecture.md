# Lore architecture

This document describes the implementation represented by the current source
tree. The public front door is the repository README; this file defines storage,
indexing, and serving internals.

## System boundaries

- `src/cli.ts` parses one of nine commands and dispatches to command handlers.
- `IndexBuilder` owns configuration resolution, writer serialization, database
    lifetime, pipeline construction, validation, and baseline promotion.
- `IndexPipeline` executes ordered `PipelineStage` entries. An array entry runs
    concurrently with `Promise.allSettled`; every stage is disposed after success
    or failure.
- `LoreRuntime` owns long-lived embedding and watch/poll resources. Index-time
    LSP coordinators remain stage-owned.
- `createLoreMcpServer()` opens no writers. It requires a schema-compatible
    read-only database, reports `LORE_VERSION` and agent usage `instructions`,
    and registers a fixed list of 13 tool modules.
- `src/server/path-resolution.ts` bridges canonical absolute `files.path`
    entries, repo-relative `commit_files.file_path` entries, and caller-supplied
    repo-relative paths using recorded `index_runs.root_dir`.
- `LoreHttpServer` hosts `createLoreMcpServer()` over multi-session Streamable
    HTTP (`127.0.0.1`) backed by a single shared read-only SQLite connection and
    optional embedder, enforcing `Host` validation, payload limits, session caps,
    idle eviction, and bounded shutdown. `lore mcp --http` exposes this mode on
    the CLI.
- `src/validation/fingerprint.ts` computes deterministic input fingerprints
    (`computeIndexFingerprints`), checks persisted embeddings
    (`hasPersistedEmbeddings`), and resolves hoisted ancestor `node_modules/.bin`
    SCIP executables (`collectHoistedBinDirs` / `resolveScipExecutablePath`).
- `IndexBuilder.build()`, `update()`, `baselineRebuild()`, and `refresh()`
    accept per-call `{ signal?: AbortSignal }` combined with constructor
    `signal` and `pipelineTimeoutMs`. `validateIndex()` supports
    `expectedHeadSha` (`SOURCE_REVISION_MISMATCH`) and
    `requireExecutedCompilerDiagnostics` for strict C/C++ certification.

The source index consists of persisted snapshots plus SCIP and LSP facts. There
is no tree-sitter source extractor, documentation index, or
dependency-declaration crawler.

## SQLite schema v3

The on-disk version is `3`. It is recorded independently in
`lore_meta.schema_version` and SQLite `user_version`; both markers must be
present and agree. A database claiming v3 with either marker missing or
disagreeing is incompatible rather than a repair candidate. A marker newer
than this build is rejected before WAL mode or another mutating pragma is
applied.

Scoped file manifests, filtered-compdb identities, compiler diagnostics, and
required semantic facts use existing run-provenance JSON columns without
requiring a schema version bump. Schema compatibility does not certify those
facts: native baselines written without diagnostic capture need rebuilding to
pass strict or migration-grade validation.

Writable `openDb()` calls apply the ordered migration sequence `[1, 2, 3]` and
then run capability inspection. The sequence is contiguous:

1. create or complete the relational schema;
2. add generation-aware incremental storage; and
3. install the current effective-view and target-reconciliation semantics
     without guessing that an unpromoted generation is valid.

`lore migrate` is the dedicated in-place migration command and runs under the
same writer lock as indexing. `lore doctor` and its `lore validate` alias open
the database read-only. They return a structured `SCHEMA_MISSING`,
`SCHEMA_OUTDATED`, or `SCHEMA_NEWER` issue rather than changing it. The MCP
server also uses the read-only compatibility gate and does not migrate at
startup.

### Table groups

| Group | Tables | Role |
|---|---|---|
| Source | `files`, `symbols` | Absolute source paths, branches, snapshots, hashes, spans, signatures, and enrichment metadata |
| Edges | `symbol_refs`, `type_refs`, `symbol_relationships` | Calls, type use, inheritance/implementation, target IDs, coordinates, and resolution provenance |
| Imports | `file_imports`, `external_deps` | Raw imports/includes, internal file targets, and external package classification |
| Visibility | `baseline_generations`, `dirty_files` | Branch promotion pointers and path-level overlay selectors |
| Derived | `symbols_fts`, `reverse_deps`, `symbol_metrics` | FTS5 symbol retrieval (with doc comments and split identifier tokens), file-level reverse dependencies, and per-symbol complexity metrics |
| Provenance | `index_runs`, `indexer_runs`, `lore_meta` | Run status, provider attempts, configuration, generation, model, and compdb details |
| Git | `commits`, `commit_files`, `commit_refs` | Commit metadata, touched-file statistics, and branch/tag refs |
| Optional vectors | `symbol_embeddings`, `symbol_semantic_embeddings`, `commit_embeddings` | `sqlite-vec` tables created after an embedding provider reports dimensions |
| Other public storage | `symbol_summaries`, `modules`, `file_modules` | Caller-ingested summaries and optional module mappings |

`annotations` and `external_symbols` remain schema/query surfaces, but the active
pipeline does not populate them. Exact symbol lookup can read existing
`external_symbols` rows. `MetricsStage` populates `symbol_metrics` from
persisted source snapshots, spans, and signatures. `IndexBuilder.ingestSummary()`
writes `symbol_summaries` and, when configured, `symbol_semantic_embeddings`.

## Effective and staging views

Source rows carry `layer` (`baseline` or `overlay`) and `generation`. New
baseline reservations are positive and overlays use generation `0`. A branch
row in `baseline_generations` identifies the visible baseline. `dirty_files` is
keyed by `(path, branch)`.

Persistent views provide current state:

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

1. reserve a globally increasing generation and record an `index_runs` row;
2. write bounded batches into the hidden generation through staging views;
3. compute provider degradation and validate the candidate when a policy is
     configured;
4. drop the TEMP views and, in one short immediate transaction, assert the
     writer fence, advance the branch promotion pointer, clear branch dirty
     selectors, publish staged metadata and HEAD state, and finalize the run;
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

Promotion is managed by `IndexBuilder` after the pipeline. The exported
`OverlayCleanupStage` wraps promotion helpers for direct composition but is not
an entry in the active builder pipeline.

| Stage | Current responsibility |
|---|---|
| `ScipIndexerStage` | Baseline only. Read precomputed indexes or run authorized available indexers; normalize coordinates; write files, symbols, imports, calls, type refs, relationships, enrichment metadata, and virtual-dispatch calls. |
| `FileDiscoveryStage` | Walk the configured source scope, store snapshots and SHA-256 hashes for files not already inserted by SCIP, populate the byte-budget source cache, handle overlay replacements/deletions, and reconcile hidden targets. It performs no AST extraction. |
| `LspExtractionStage` | For baseline supplementation or changed overlay files, use `documentSymbol`, outgoing call hierarchy, hover, and definition requests to write symbols, call refs, and metadata. It does not create general type refs, imports, or annotations. |
| `ImportResolutionStage` | Extract literal C/C++ includes missing from SCIP, resolve effective imports to effective files or external dependencies, and use validated compdb include paths before bounded path heuristics. |
| `LspEnrichmentStage` | Enrich remaining eligible symbols and edges with hover/definition metadata in three-file batches. Overlay extraction already enriches ordinary changed files. |
| Git history | When requested, upsert commits, per-file change statistics, refs, and the ingestion watermark concurrently with LSP enrichment. |
| Symbol resolution | Reconcile effective targets, then resolve still-unresolved call, type, and relationship edges. |
| `ReverseDepsStage` | Build candidate reverse dependencies for baselines or refresh outgoing and inbound rows for affected overlay paths. |
| `MetricsStage` | Compute deterministic `line_count`, `param_count`, `cyclomatic`, and `max_nesting` for callable symbols from persisted source snapshots, spans, and signatures. |
| `EmbeddingStage` | When a provider exists, embed eligible effective symbols (kind, name, signature, type, and doc comment) and optional commit messages; overlay work deletes hidden IDs and hashes inputs to skip unchanged text. |
| `FtsRefreshStage` | Insert candidate FTS rows (including `doc_comment` and camelCase/snake_case split identifier tokens) for a baseline or replace only stale/changed overlay symbol rows. |

## Data-source roles

### File discovery

`fast-glob` enumerates configured include patterns, merges built-in and caller
exclusions, maps extensions to languages, follows symlinks, canonicalizes every
path, rejects links that leave the indexed root, and de-duplicates physical
files. Discovery guarantees a snapshot for recognized in-scope files; it does
not guarantee structural symbols.

The walker and default LSP registry share 23 language names: Bash, C, C++, C#,
Elixir, Elm, Go, Haskell, Java, JavaScript, Julia, Kotlin, Lua, Objective-C,
OCaml, PHP, Python, Ruby, Rust, Scala, Swift, TypeScript, and Zig.

### SCIP baseline

The default SCIP registry has entries for TypeScript, Python, Java, Scala,
Kotlin, Rust, C, C++, C#, Ruby, PHP, Go, and Dart. Dart is not in the walker or
default LSP registry, so the registry entry alone does not make `.dart` files
part of a normal discovery pass.

SCIP is baseline-only and compiler/indexer output is authoritative when
present. Lore converts each document's SCIP position encoding to zero-based
UTF-16 storage coordinates, constructs parent relationships, classifies refs,
maps definitions to concrete IDs, preserves unresolved/external refs, and
materializes implementation dispatch edges. Indexer languages come from the
walker-selected file set, not repository-wide indicator-file detection. A
language with no selected files launches no indexer. Multiple available
indexers may contribute to one baseline.

Some scip-clang versions emit C header function declarations as references,
without header-local symbol information. For explicit scopes, Lore preserves
those declarations
only when a known SCIP function identity and metadata match a bounded,
source-verified prototype outside a function body. They are marked as forward
declarations and still point to the canonical implementation. Per-indexer
`details_json.declarationRecovery` records the recovered declaration/file counts;
this does not invent symbols for files absent from SCIP.

Precomputed `index.scip` or per-language files under `scip.indexDir` are read
without process permission, but the configured directory and each canonical
file target must remain under the indexed project root or an explicit
host-approved root. Ungranted lexical `..` escapes and symlinks to unapproved
files are rejected. Executed indexers require an explicit host grant, must
declare an `{output}` argument, and write to a securely verified private
temporary output. See
[execution-trust.md](execution-trust.md) for the complete boundary.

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

No schema migration is needed: scope records use the existing schema v3 JSON
provenance columns. `index_runs.config_json.scipScope` contains schema version 1,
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

## Overlay replacement and target repair

Changing a path creates or replaces a generation-0 overlay row and inserts its
`dirty_files` selector. Deleting or excluding an indexed path leaves the dirty
selector without an overlay file row, hiding the baseline path.

Replacing a file changes both file and symbol row IDs. Current-state edges in
unchanged files may still point at the hidden IDs, so schema v3 repairs targets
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
3. accept a globally unique name (`name_unique`), excluding macro, constant,
     and enum-member kinds from cross-file matching; and
4. when all eligible overloads reside in one target file, select the first
    candidate (`name_single_file`).

`RESOLVED_METHODS` contains those five methods. Null-target states are
`external_definition`, `ambiguous_definition`, `overlay_stale`, and
`unresolved`. Every edge retains its method so consumers can distinguish
compiler/LSP evidence from name matching.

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

Imports have a separate taxonomy: `filesystem_exact`,
`compilation_database`, `include_basename_unique`,
`include_basename_nearest`, `include_suffix_unique`,
`include_suffix_nearest`, `external_dependency`, `overlay_stale`, and
`unresolved`. Validation reports exact internal, external, heuristic internal,
and unresolved coverage separately.

## FTS, vectors, and Git data

`symbols_fts` indexes symbol name, kind, signature, resolved type, and resolved
return type. A hidden baseline inserts rows under globally unique candidate
symbol IDs without deleting active rows. Queries join FTS row IDs through
`effective_symbols`; post-promotion cleanup removes inactive IDs. Overlay
refresh deletes stale IDs and rewrites only changed-file symbols.

Embeddings are optional. The default provider is Transformers.js using
`onnx-community/Qwen3-Embedding-0.6B-ONNX`, CPU, and `q8`; dimensions are
detected at initialization and recorded with the model. Structural embedding
text combines signature, resolved type, resolved return type, and name. Batches
are bounded by estimated tokens and item count, and overlay hashes skip
unchanged input. Semantic and fused query modes fall back to structural search
when a compatible query provider or vector table is unavailable. An explicit
disabled policy prevents both provider use and reuse of the model recorded in
`lore_meta`.

Git ingestion is optional and traverses all refs unless configured otherwise.
It stores commit headers, parents, touched paths and line statistics, and refs.
When both history and embeddings are enabled, commit messages receive vectors;
semantic history falls back to recent commits without them.

## MCP registry and limits

`buildToolModules()` dynamically imports a fixed source list; it does not scan a
directory. Every handler returns one MCP text item containing JSON. The wrapper
logs the call and adds `{source, baseline_age_s, dirty_file_count}` freshness to
object results when available.

| Tool | Current behavior |
|---|---|
| `lore_architecture` | Codebase overview (modules, hubs, entry points, languages, directories), bounded symbol clusters, symbol SCC cycles, and file/symbol connected components |
| `lore_lookup` | File lookup or exact/semantic/fused symbol lookup with branch, name, kind, path, language, and browse/pagination controls |
| `lore_search` | Symbol-only FTS5 BM25 (doc comments + identifier splitting, multi-term AND→OR), vector, or reciprocal-rank-fused search |
| `lore_graph` | Call, import, inheritance, or type-dependency edges by ID or name/path; configurable depth (1–5) with per-edge `hop` distance, up to 1,000 edges |
| `lore_snippet` | Lines from persisted source snapshots for an indexed path (repo-relative or absolute) or `symbol_id`, with an optional range or unambiguous symbol |
| `lore_blame` | Live Git blame, line history, or ownership, optionally targeted by an indexed symbol |
| `lore_history` | Indexed commits by file, SHA, author, ref, semantic message, or recency |
| `lore_trace` | Forward DFS (bounded by `max_nodes`) or shortest point-to-point paths over branch-filtered resolved calls with stored-source snippets |
| `lore_diff` | Added, removed, and signature-changed symbols between two indexed branches (`exported_only` defaults to `true`) |
| `lore_cohesion` | Branch- and path-filterable repo-relative directory cohesion/instability over at most 10,000 resolved call edges |
| `lore_structure` | Branch-filterable repo-relative directory import cycles, DFS back edges, and weak-link outliers over at most 10,000 imports |
| `lore_dependents` | Callers, importers, and subclasses with configurable `depth` (1–5) hops, per-item `hop` distance, and path/`symbol_id` disambiguation, plus direct target type references; each category has a 1,000-row query cap |
| `lore_metrics` | Complexity ranking (`cyclomatic`, `line_count`, `max_nesting`, `param_count`) over `effective_symbol_metrics` with branch and path filters |

Current serving limits:

- `lore_search` has no file-content or documentation result type.
- Exact `lore_lookup` can return pre-existing `external_symbols`; indexing does
    not create them. `--index-deps` does not activate a crawler; it only adds
    TypeScript to active LSP-enrichment server selection.
- `lore_metrics` ranks persisted `symbol_metrics` populated by `MetricsStage` for
    callable symbols (`function`, `method`, `constructor`).
- `lore_diff` defaults to `exported_only: true` (`is_exported = 1`, populated by
    SCIP and LSP indexing) and accepts `exported_only: false` to compare all
    symbols across two indexed branches.
- `lore_dependents` traverses callers, importers, and subclasses. Type-reference
    results are direct references to the requested symbol or symbols in the
    requested file; they are not recursively expanded.
- `lore_history` requires prior history ingestion. Its semantic mode requires
    commit vectors and otherwise returns recent commits.
- `lore_blame` invokes Git against the live checkout, so it requires the path to
    remain in a repository and can describe a newer working state than the stored
    source snapshot.
- `lore_cohesion` and `lore_structure` normalize indexed absolute paths relative
    to the recorded index root before directory grouping and inspect at most
    10,000 relevant edges.
- Query tools expose persisted facts; they do not repair missing structural
    coverage at request time.
