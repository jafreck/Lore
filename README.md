<div align="center">

# Lore

[![CI](https://github.com/jafreck/Lore/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jafreck/Lore/actions/workflows/ci.yml)
[![codecov](https://codecov.io/gh/jafreck/Lore/branch/main/graph/badge.svg)](https://codecov.io/gh/jafreck/Lore)
[![npm version](https://img.shields.io/npm/v/@jafreck/lore)](https://www.npmjs.com/package/@jafreck/lore)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.23.4-brightgreen)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-7.0+-blue)](https://www.typescriptlang.org)

</div>

**Structured code intelligence for MCP agents.**

Lore stores recognized source snapshots and SCIP/LSP-derived facts in a SQLite
knowledge base. It resolves calls, type references, relationships, and imports;
computes deterministic symbol export visibility and complexity metrics;
optionally ingests Git history and vector embeddings; and exposes effective
index state through 13 MCP tools over stdio or Streamable HTTP.

Lore is an index, not a compiler or full-text source search engine. Structural
facts come from SCIP and LSP; a file can be snapshotted without receiving
symbols when no structural provider is enabled or available.

See [docs/architecture.md](docs/architecture.md) for storage, pipeline, and
resolution internals, and [docs/execution-trust.md](docs/execution-trust.md)
for capability grants and untrusted-checkout boundaries.

## Prerequisites and installation

- Node.js 22.23.4 or newer (pinned to Node 22 in `.nvmrc`).
- A native C/C++ toolchain when prebuilt `better-sqlite3` or `sqlite-vec`
  binaries are unavailable.
- SCIP indexers and language servers for languages that need structural
  coverage. Lore skips unavailable providers and records provenance.

```bash
npm install @jafreck/lore
```

## Quick start

Provider requests default to enabled, while subprocess execution defaults to
denied. Grant `--allow-subprocess-execution` to allow built-in SCIP indexers
and language servers; omit it when reading only trusted precomputed SCIP files.

```bash
npx @jafreck/lore index \
  --root ./my-project \
  --db ./lore.db \
  --allow-subprocess-execution

npx @jafreck/lore doctor --db ./lore.db
npx @jafreck/lore mcp --db ./lore.db
```

For C/C++ projects without an existing compilation database, add
`--allow-build-execution` only for trusted checkouts where Lore may invoke
project build configuration.

## CLI

The service API does not add, rename, or remove CLI commands or flags.

| Command | Required input | Purpose and key options |
|---|---|---|
| `lore index` | `--root <dir> --db <path>` | Build and promote a baseline. Supports walker, SCIP scope, provider, history, embedding, validation, and execution options. |
| `lore refresh` | `--root <dir> --db <path>` | Hash effective snapshots and apply created/changed/deleted paths once, or run continuously with `--watch` or `--poll`. |
| `lore mcp` | `--root <dir>` or `--db <path>` | Serve MCP over stdio (default) or Streamable HTTP (`--http`, `--port <n>`). A root without a DB auto-indexes to `<root>/.lore/lore.db`; `--watch`/`--poll` require `--root`. |
| `lore doctor` | `--db <path>` | Read-only health, coverage, provenance, schema, and freshness report; `--json` emits machine-readable output. |
| `lore validate` | `--db <path>` | Alias for `lore doctor`. |
| `lore hooks` | `--root <dir> --db <path>` | Install Git hooks that refresh the index on commit, merge, checkout, and rewrite events. |
| `lore analyze` | `--db <path>` | Emit graph analysis JSON (`--mode`: `summary`, `cycles`, `components`, `clusters`; `--edge-kinds`: `both`, `call`, `type`; optional `--branch`, `--max-lines`). |
| `lore install-scip` | none | List (`--list`) or install SCIP indexers, optionally filtered by repeatable `--language`. |

Option groups:

- **Walker**: repeatable `--include`, `--exclude`, and `--language` on
  `index`, `refresh`, `mcp`, `doctor`, and `validate`.
- **Host SCIP scope**: repeatable `--scip-scope-language`,
  `--scip-scope-unit`, `--scip-scope-include`, and `--scip-scope-exclude` on
  `index`, `doctor`, and `validate`. At least one language or unit is required;
  scope intersects walker selection and grants no execution permissions.
- **Providers**: `--lsp`/`--no-lsp` and `--scip`/`--no-scip` on `index`,
  `refresh`, `hooks`, and `mcp` when `--root` is supplied. `--no-lsp`
  disables all index-time LSP; `--no-lsp-supplementation` disables only
  baseline fallback/repair while retaining live overlays. The corresponding
  programmatic setting is `lsp: { supplementation: { enabled: false } }`.
- **MCP transport**: `--http` (Streamable HTTP on `127.0.0.1`) and `--port <n>`
  (default `0` for an ephemeral port) on `mcp`.
- **Optional data**: `--embeddings`, `--no-embeddings`, and `--embedding-model`
  on `index` and `refresh`; `--history`, `--history-depth`, and `--history-all`
  on `index`, `refresh`, and `hooks`.
- **Validation**: `--validation-profile` (alias `--profile`), repeatable
  `--required`, count/rate thresholds (`--min-files`, `--min-symbols`,
  `--min-call-refs`, `--min-type-refs`, `--min-imports`,
  `--min-symbol-coverage`, `--min-call-resolution-rate`,
  `--min-type-resolution-rate`, `--min-import-resolution-rate`,
  `--max-symbol-less-files`, `--max-invalid-spans`, `--max-duplicate-symbols`,
  `--max-unresolved-internal-refs`, `--max-baseline-age-seconds`,
  `--max-dirty-files`), plus `--branch` and `--max-samples` on `doctor`/`validate`.
- **Execution grants**: `--allow-subprocess-execution`,
  `--allow-build-execution`, `--allow-custom-indexer-commands`,
  `--allow-custom-lsp-commands`, `--allow-auto-install`, repeatable
  `--allow-command-cwd`, and repeatable `--allow-external-build-root`.
- **Logging**: `--log-level` and `--log-file` on every command.

The CLI parser is strict and command-scoped, rejecting unknown flags,
positional arguments, duplicate non-repeatable flags, invalid values, and
conflicting pairs (`--watch`/`--poll`, `--lsp`/`--no-lsp`, `--scip`/`--no-scip`,
`--embeddings`/`--no-embeddings`, `--embedding-model`/`--no-embeddings`, and
`--no-scip` with SCIP scope flags).

## Execution trust

`.lore.config` is repository-owned input: it may request provider settings,
timeouts, precomputed SCIP paths, LSP supplementation limits, and validation
policies, but it never grants execution authority. Host grants come exclusively
from CLI flags, `IndexBuilderOptions.execution`, or `LoreOptions.execution`.
Repository `false` values can narrow a host grant; repository `true` values
cannot widen it.

See [docs/execution-trust.md](docs/execution-trust.md) for the full capability
table, path/symlink containment rules, temporary SCIP output verification, and
C/C++ build boundaries.

## Indexing overview and language coverage

Lore builds branch-scoped baselines in hidden generations, validates them
before atomic promotion, and applies incremental edits as generation-`0`
overlays queried seamlessly through persistent `effective_*` views. SCIP
provides primary baseline structure, while LSP handles changed-file overlays
and bounded baseline supplementation (default 500 files, 4 concurrent files).
TypeScript and JavaScript use Lore's bundled TypeScript 7 native language
server via the active Node runtime—no separate `typescript-language-server`
install is required. See [docs/architecture.md](docs/architecture.md) for the
complete pipeline stage order and storage design.

Derived indexes share one invalidation record: FTS, metrics, reverse
dependencies, and configured embeddings refresh for changed or affected
symbols and files. On overlays, a missing embedding provider leaves old
vectors inert rather than deleting them from the index.

Active order: `ScipIndexerStage` → `FileDiscoveryStage` →
`LspExtractionStage` → `ImportResolutionStage` →
[`LspEnrichmentStage` + `git-history`] → `symbol-resolution` →
`ReverseDepsStage` → `MetricsStage` → `EmbeddingStage` → `FtsRefreshStage`.
Baseline validation and promotion run after the pipeline; promotion is not a
stage. SCIP is baseline-only; overlays use LSP for changed files when enabled.

Discovery and the default LSP registry recognize 24 languages:

> Bash, C, C++, C#, Dart, Elixir, Elm, Go, Haskell, Java, JavaScript, Julia,
> Kotlin, Lua, Objective-C, OCaml, PHP, Python, Ruby, Rust, Scala, Swift,
> TypeScript, and Zig.

The default SCIP registry includes TypeScript, JavaScript, Python, Java, Scala,
Kotlin, Rust, C, C++, C#, Ruby, PHP, Go, and Dart. For polyglot repositories,
Lore automatically discovers manifest-anchored `project_units` (with optional
`.lore.config` `units` tier/exclude settings), runs unit-rooted SCIP indexers
with bounded concurrency (`scip.concurrency`), pools unit-rooted LSP servers
(`lsp.maxConcurrentServers`) with tier-ordered round-robin supplementation
budgets, scopes fallback symbol resolution by language ecosystem and unit,
resolves unit-rooted imports across monorepo subprojects, and reports per-unit
validation coverage (`byUnit`, `required` vs `best-effort`). Actual structural
coverage depends on executable availability, host grants, project
configuration, and provider output. Run `lore install-scip --list` to see
installable SCIP indexers; install language servers separately on `PATH`.

## Schema and validation

Lore uses SQLite schema v1 (single alpha schema, no in-place migrations).
`lore_meta.schema_version` and SQLite `user_version` must both be present and
agree. Writable opens initialize empty databases directly at v1 and reject any
non-empty incompatible database before mutating journal mode or on-disk state.
This includes databases missing the branch revision table or run HEAD column;
rebuild incompatible databases into a new database with
`lore index --root <dir> --db <fresh-path>`. Move incompatible databases and
their SQLite sidecars aside before rebuilding; both schema markers can be `1`
while required capabilities are still missing.

`branch_revisions` stores baseline/overlay checkout HEADs and pending baseline
generations per branch; `index_runs.head_sha` records attempts, including
failures and non-Git runs (`null`). Generation allocation remains global, and
embedding model/dimensions are database-global: changing models requires a new
database. HEAD is an observed revision, not proof that snapshots match a clean
Git commit.

`lore doctor` (alias `lore validate`) and `lore mcp` open the database
read-only. Incompatible databases report `SCHEMA_MISSING`, `SCHEMA_OUTDATED`,
or `SCHEMA_NEWER`.

Revision state is branch-scoped: `branch_revisions` owns `baseline_head_sha`,
`overlay_head_sha`, and `pending_generation`; `baseline_generations` remains
the sole owner of the promoted generation. A successful overlay updates only
its branch's overlay HEAD, while failed overlays and candidates retain prior
published revisions. `index_runs.head_sha` records each attempted run, including
failed candidates; non-Git runs can have a null HEAD. `expectedHeadSha`
compares the candidate run before publication and the promoted branch revision
otherwise; `last_known_head_sha` is not an authority. HEAD is an observed
checkout revision, not proof that working-tree snapshots match a clean commit.

```bash
npx @jafreck/lore doctor --db ./lore.db
npx @jafreck/lore doctor --db ./lore.db --json
npx @jafreck/lore doctor --db ./lore.db --root ./my-project \
  --validation-profile migration-grade \
  --include 'src/**' --exclude '**/*.generated.*' \
  --required 'src/core/**' --min-symbol-coverage 0.98
```

Validation profiles are cumulative:

- `standard`: reports degradation and enforces explicit thresholds, required
  globs, and effective-path integrity.
- `strict`: adds required structural symbols and valid spans, and rejects
  failed, unavailable, or degraded provider/compdb attempts for selected files.
- `migration-grade`: adds a completed baseline run aligned with root, branch,
  and promoted generation, plus a successful SCIP or LSP provider for every
  selected language.

Native `scip-clang` invocations always collect compiler diagnostics and reject
the index on compiler errors, failed/skipped translation units, or incomplete
capture (even on exit zero). Precomputed C/C++ SCIP files emit an
unverified-compilation warning (`failOnWarnings: true` or
`requireExecutedCompilerDiagnostics: true` turns this into a failure).

Because aggregate thresholds alone do not prove specific references exist
(for example, repeated conditional header inclusions in C/C++), programmatic
validation supports concrete `requiredSymbols` and `requiredCalls` plus
`expectedHeadSha`:

```ts
const validation = {
  profile: 'migration-grade' as const,
  requiredSymbols: [
    { name: 'ZSTD_createCCtx', path: 'lib/compress/zstd_compress.c', kind: 'function' },
  ],
  requiredCalls: [{
    caller: { name: 'ZSTD_createCCtx', path: 'lib/compress/zstd_compress.c' },
    callee: { name: 'ZSTD_createCCtx_advanced', path: 'lib/compress/zstd_compress.c' },
    resolutionMethod: 'scip_definition' as const,
  }],
};
```

Missing required facts fail every profile before baseline promotion. Requirements
are persisted with run configuration and reused by `doctor`/`validateIndex()`
unless explicitly replaced. When a `.lore.config` `validation` policy fails on
build, the previous promoted generation stays intact.

## Programmatic API

### Services and entry points

| Entry point | Surface |
|---|---|
| `@jafreck/lore` | `createLore()`, `openReadIndex()`, core service/domain types, and existing compatibility exports; no MCP import |
| `@jafreck/lore/queries` | The same `openReadIndex()` and read-service types plus transport-independent free query adapters; opens no writers, indexers, or LSP |
| `@jafreck/lore/indexing` | Advanced typed ports: `IndexStage`, `StageContext`, `IndexPlan`, `RunCoordinator`, `FactStore`, `DerivedIndexService`, and provider ports |
| `@jafreck/lore/mcp` | `createLoreMcpServer()` and `LoreHttpServer`; accepts `ReadIndex`, with legacy database overloads |
| `@jafreck/lore/db/read-only` | Low-level `openReadOnly()` and `getFreshness()`; callers own the SQLite handle |

`createLore()` is the lazy writable composition root: it does not perform I/O,
start indexing, start a watcher, or start MCP implicitly. `openReadIndex()` is
the synchronous read-only root; it asserts schema compatibility before returning
and never creates a database or runs indexing. `lore.openRead()` returns a
separately caller-owned read handle; `lore.close()` closes only resources that
the composition created, not borrowed providers or returned read handles.

```ts
import { createLore, openReadIndex } from '@jafreck/lore';

const lore = createLore({
  dbPath: './lore.db',
  workspace: { rootDir: './my-project', includeGlobs: ['src/**'] },
  indexing: { validation: 'strict' },
  execution: { allowSubprocessExecution: true },
});

const publication = await lore.index.build();
const read = lore.openRead();
try {
  const symbol = read.catalog.symbol({
    name: 'handleRequest', path: 'src/server.ts', branch: publication.branch,
  });
  const trace = read.graph.trace({ from: symbol.id, branch: publication.branch });
  const freshness = read.health.freshness({ branch: publication.branch });
} finally {
  read.close();
  await lore.close();
}

const readOnly = openReadIndex('./lore.db'); // also exported from /queries
try {
  await readOnly.search.symbols({ query: 'handleRequest', mode: 'structural' });
} finally {
  readOnly.close();
}
```

| Service | Ownership and public operations |
|---|---|
| `IndexService` (`lore.index`) | `resolveConfiguration()`, `build()`, `update()`, `rebuild()`, `refresh()`; returns `IndexPublication` or `RefreshResult` |
| `WorkspaceService` (`lore.workspace`) | Canonical workspace snapshots, repository paths, project units and compilation-database discovery; `snapshot()`, `repoPath()`, `compilationDatabase()` |
| `GitIngestionService` (`lore.git`) | Explicit history ingestion and hook installation; not exposed by `ReadIndex` |
| `RuntimeService` (`lore.runtime`) | `started`, `start()`, `shutdown()`; owns only resources it starts |
| `CatalogService` (`read.catalog`) | File and symbol selectors, snippets and branch diffs; `symbol()` throws for absent or ambiguous selectors |
| `GraphService` (`read.graph`) | `edges()`, `trace()`, `dependents()` |
| `SearchService` (`read.search`) | `symbols()`, `lookup()`, `clearCache()`; FTS, vector retrieval, fusion and this handle's cache |
| `ArchitectureService` (`read.architecture`) | `analyze()`, `cohesion()`, `structure()`, `metrics()` |
| `HealthService` (`read.health`) | `schema()`, `freshness()`, `validate()`, `run()` |
| `GitService` (`read.git`) | Persisted `history()` and explicit live checkout `blame()` (`blame`, `history`, or `ownership` mode) |

`IndexService.update()` accepts repo-relative or absolute paths and rejects
escapes. `IndexPublication` reports `kind` (`baseline` or `overlay`), `runId`,
`branch`, `generation`, `status` (`succeeded` or `degraded`), `fallbackDegraded`,
and optional `validation`. Failed runs throw and retain provenance; an unchanged
refresh returns `changedPaths: []` and `publication: null`. `ReadIndex` exposes
no raw `db` or writer; a caller's `EmbeddingProvider`, observer, and logger are
borrowed. `ReadIndex.close()` closes only its SQLite handle. Optional
`checkoutRoot` is explicit and containment-checked for live blame; persisted
paths and history are database-owned and are not relocated to the process cwd.

### Legacy indexing and query adapters

```ts
import { IndexBuilder } from '@jafreck/lore';

const builder = new IndexBuilder(
  './lore.db',
  {
    rootDir: './my-project',
    includeGlobs: ['src/**'],
    excludeGlobs: ['**/*.generated.ts'],
  },
  undefined,
  {
    scip: true,
    lsp: { supplementation: { maxFiles: 500, strict: true } },
    execution: { allowSubprocessExecution: true },
    validation: 'strict',
  },
);

await builder.build();
```

`IndexBuilder` construction stores options without parsing `.lore.config` or
opening SQLite; configuration resolves via `resolveConfiguration()` or on first
run. `build()`, `update()`, `refresh()`, and `baselineRebuild()` accept optional
per-call `{ signal?: AbortSignal }` combined with constructor `signal` and
`pipelineTimeoutMs`. These methods delegate to the same indexing implementation
as `IndexService`; their legacy `void` and `string[]` return shapes remain.
`IndexPipeline` adapts legacy stages, `IndexWriter` adapts numeric operations,
and the free query functions remain adapters rather than duplicate engines.

| Member | Behavior |
|---|---|
| `resolveConfiguration()` | Merge defaults, repository requests, explicit provider settings, host grants, and validation without opening the DB |
| `build(runOptions?)` | Create, validate, and promote a hidden baseline generation |
| `update(changedFiles, runOptions?)` | Apply absolute file paths in one overlay transaction |
| `refresh(runOptions?)` | Hash configured scope, build if no baseline exists, otherwise apply creations/changes/deletions; returns changed paths |
| `baselineRebuild(runOptions?)` | Reconcile overlays with a new full baseline generation |
| `validate(policy)` | Run the read-only health report for this builder's DB |
| `lastValidationReport` | Return the report from the most recent policy-enforced run |

`IndexBuilderOptions` supports `history`, `embeddings`, `embeddingModel`, `lsp`,
`scip`, host-owned `scipScope` and `execution`, `signal`, `pipelineTimeoutMs`,
`validation`, and `responseFileLimits`. Pass an explicit `EmbeddingProvider` as
the third constructor argument; `embeddings: false` suppresses both that
provider and persisted model reuse.

`createLore()` also accepts `workspace.scipScope` and `workspace.units`.
When the same fields are supplied under `indexing`, those explicit indexing
overrides take precedence. Read handles can supply `checkoutRoot` to relocate
live Git blame into an explicit checkout; persisted paths and history remain
database-owned.

Additional package entry points and helpers:

- **MCP serving**: `createLoreMcpServer(read, options?)` for stdio/custom
  transports; the legacy `(db, embedder?, options?)` overload remains available.
  `LoreHttpServer` serves multi-session Streamable HTTP on `127.0.0.1` with
  a shared read-only `ReadIndex`; use `{ dbPath, readOptions, ...httpOptions }`
  or the legacy positional constructor. Import these from `@jafreck/lore/mcp`,
  not the package root.
- **Read-only queries**: `@jafreck/lore/db/read-only` (`openReadOnly`,
  `getFreshness(db, branch?)`, global by default) and query helpers from `@jafreck/lore` (`listFiles`,
  `listSymbols`, `listResolvedEdges`, `listTypeRefs`,
  `listSymbolRelationships`).
- **Transport-independent operations**: `@jafreck/lore` and
  `@jafreck/lore/queries` export `getArchitecture`, `getBlame`, `getCohesion`,
  `getDependents`, `diffSymbols`, `queryGraph`, `getHistory`, `lookup`,
  `getMetrics`, `searchSymbols`, `getSnippet`, `getStructure`, and `traceCalls`.
  These accept an already-open read-only database; they do not start MCP or
  any indexer. The CLI owns process signals and auto-indexing; library callers
  own their own lifecycle.
- **Read services**: `openReadIndex(dbPath, options?)` opens an existing
  schema-compatible database synchronously and returns `catalog`, `graph`,
  `search`, `architecture`, `health`, and `git`. The caller owns `close()`;
  injected embedders and loggers remain borrowed. `search.clearCache()` clears
  only that handle's query cache; free query functions retain their shared
  legacy cache. Pass `checkoutRoot` explicitly to relocate live Git blame to a
  contained checkout; persisted paths and history remain database-owned.
- **Validation & fingerprinting**: `validateIndex()`,
  `formatIndexHealthReport()`, `computeIndexFingerprints()`,
  `hasPersistedEmbeddings()`.
- **Graph analysis**: `detectSymbolCycles()`, `findConnectedComponents()`,
  `clusterSymbols()`, `buildCodebaseSummary()`.
- **Custom indexing stages**: `@jafreck/lore/indexing` exports `IndexPlan`,
  `IndexStage`, `StageContext`, `RunCoordinator`, `FactStore`,
  `DerivedIndexService`, and `ScipProvider`/`LspProvider`. Custom plans must
  preserve core dependencies and declare disjoint parallel writes. `IndexRun`,
  `IndexScope`, `ProviderCoverage`, `OverlayDelta`, and `IndexWriter` remain
  legacy adapters for explicit run state and numeric fact writes.

### Host-owned SCIP scope

`ScipScope` is a host-owned file/language boundary never loaded from
`.lore.config`. It intersects `WalkerConfig` after canonical root/symlink
checks, restricts SCIP launches and imports to the selected files, filters
C/C++ compilation databases into a private temporary file, and ignores
repository `validation` settings during scoped certification.

```ts
import { IndexBuilder, validateIndex, type ScipScope } from '@jafreck/lore';

const walkerConfig = { rootDir: checkout };
const scipScope: ScipScope = {
  languages: ['c', 'cpp'],
  includeGlobs: ['lib/**/*.{c,h}', 'programs/**/*.{c,h}'],
  excludeGlobs: ['**/generated/**'],
};

const builder = new IndexBuilder(dbPath, walkerConfig, undefined, {
  scip: true,
  scipScope,
  lsp: false,
  embeddings: false,
  execution: { allowSubprocessExecution: true },
  validation: { profile: 'migration-grade', thresholds: { minCallRefs: 1 } },
});
await builder.build();

const report = validateIndex(dbPath, {
  walkerConfig,
  scipScope,
  profile: 'migration-grade',
  thresholds: { minCallRefs: 1 },
});
```

Equivalent CLI invocation (assuming an existing valid compilation database):

```bash
npx @jafreck/lore index --root ./zstd --db ./zstd.db \
  --scip --no-lsp --no-embeddings --allow-subprocess-execution \
  --scip-scope-language c --scip-scope-language cpp \
  --scip-scope-include 'lib/**/*.{c,h}' \
  --scip-scope-include 'programs/**/*.{c,h}' \
  --scip-scope-exclude '**/generated/**' \
  --validation-profile migration-grade --min-call-refs 1

npx @jafreck/lore validate --root ./zstd --db ./zstd.db \
  --scip-scope-language c --scip-scope-language cpp \
  --scip-scope-include 'lib/**/*.{c,h}' \
  --scip-scope-include 'programs/**/*.{c,h}' \
  --scip-scope-exclude '**/generated/**' \
  --validation-profile migration-grade --min-call-refs 1 --json
```

Repeat `scipScope` when certifying a scoped baseline with `validateIndex()` or
`lore validate`. Overlays do not substitute for scoped baseline SCIP coverage;
rebuild the baseline after modifying scoped files. See
[docs/architecture.md](docs/architecture.md#scope-provenance) for manifest and
compdb identity details.

## MCP tools

The MCP server exposes 13 read-only tools. Tool names, inputs, result field
names, and coordinate conventions are unchanged; built-in handlers receive
`ReadIndex` rather than a writer:

| Tool | Purpose |
|---|---|
| `lore_architecture` | Codebase overview (modules, `units`, hubs, entry points, languages, directories), bounded symbol clusters, symbol SCC cycles, and connected components; supports `language` and `unit` filters |
| `lore_lookup` | File lookup or exact, semantic, and fused symbol lookup with branch, name, kind, path prefix, `language`, `unit`, and pagination controls |
| `lore_search` | Symbol-only FTS5 BM25 (including doc comments and split camelCase/snake_case tokens, multi-term AND→OR), vector, or reciprocal-rank-fused search with `language` and `unit` filters |
| `lore_graph` | Stored call, import, inheritance, or type-dependency edges by ID or name/path; configurable `depth` (1–5) with per-edge `hop` distance, `language`/`unit` filters, and optional semantic query |
| `lore_snippet` | Persisted source lines for an indexed path (repo-relative or absolute) or `symbol_id`, using an optional line range or unambiguous symbol name |
| `lore_blame` | Live Git blame, line history, or ownership, optionally targeted by an indexed symbol |
| `lore_history` | Indexed commits by file, SHA, author, ref, semantic message, or recency |
| `lore_trace` | Forward DFS (bounded by `max_nodes`) or shortest point-to-point resolved call paths with stored-source snippets, `language` ecosystem scoping, and `from_unit`/`to_unit` endpoint disambiguation |
| `lore_diff` | Added, removed, and signature-changed symbols between indexed branches (`exported_only` defaults to `true`; supports `language` and `unit` filters) |
| `lore_cohesion` | Repo-relative directory cohesion and instability ranking with optional branch, path-prefix, `language`, and `unit` filters |
| `lore_structure` | Repo-relative directory import cycles, DFS back edges, and weak-link outliers with optional branch, `language`, and `unit` filters |
| `lore_dependents` | Callers, importers, and subclasses up to `depth` (1–5) hops with per-item `hop` distance, path/`symbol_id` disambiguation, `language`/`unit` filters, and direct type references |
| `lore_metrics` | Complexity ranking (`cyclomatic`, `line_count`, `max_nesting`, `param_count`) for callable symbols with branch, path-prefix, `language`, and `unit` filters |

Every tool returns one MCP text item containing JSON; object responses include
a `freshness` object (`source`, `baseline_age_s`, `dirty_file_count`,
`overlay_symbol_less_files`, `overlay_symbol_less_paths`) when available. The
last two report snapshots in the effective overlay with no structural symbols;
deleted paths are not snapshots. `lore doctor` reports the same branch-scoped
coverage as `freshness.overlaySymbolLessFiles` and `overlaySymbolLessPaths`.
MCP freshness scopes to an explicit `branch`, or to the resolved `new_branch`
for `lore_diff`; without one it remains a database-global aggregate. Empty
state maps to the legacy `baseline` source value. The low-level `getFreshness(db)` remains a
database-global compatibility adapter; an optional branch selector is additive.
The service can report `source: 'empty'`; MCP preserves its legacy field shape
and does not add service-only fields to tool JSON.

Key behavior and limits:

- Tools query persisted effective rows and never start an LSP server.
- All path inputs accept repo-relative or absolute paths and normalize them
  against `index_runs.root_dir`.
- `lore_search` returns symbols only, not arbitrary file text or documentation.
- Semantic and fused query modes fall back to structural results (or recent
  commits for `lore_history`) when a compatible model or vector table is
  unavailable.
- `lore_history` requires prior history ingestion; `lore_blame` invokes Git
  against the live checkout and may differ from stored snapshots.
- `lore_diff` compares exported symbols (`is_exported = 1`) by default across
  two indexed branches; pass `exported_only: false` to include all symbols.
- `lore_dependents` traverses callers, importers, and subclasses up to 5 hops
  (1,000-row cap per category) and returns direct type references only.
- `lore_graph` caps traversal at 5 hops and 1,000 edges; `lore_cohesion` and
  `lore_structure` inspect at most 10,000 edges.
- `lore_metrics` ranks callable symbols (`function`, `method`, `constructor`).
  `annotations` is not populated by the active pipeline.

Example stdio MCP client configuration:

```json
{
  "mcpServers": {
    "lore": {
      "command": "npx",
      "args": ["@jafreck/lore", "mcp", "--db", "/path/to/lore.db"]
    }
  }
}
```

For Streamable HTTP (`127.0.0.1`), run `npx @jafreck/lore mcp --db /path/to/lore.db --http --port 4321` (omit `--port` for an ephemeral port; the server prints its `{ "url": "..." }` config to stdout).

## Optional history and embeddings

Git history is disabled unless `--history`, `--history-depth <n>`, or
`--history-all` (or `IndexBuilderOptions.history`) is supplied. Ingestion
traverses all refs by default, storing commit metadata, parents, touched-file
stats, and branch/tag refs; `--history-depth <n>` caps the newest commits.

For `lore index`, embeddings are disabled unless `--embeddings` or
`--embedding-model` is passed; the default and `--no-embeddings` bypass any
model persisted in an existing DB. `lore refresh` reuses a persisted model by
default unless `--no-embeddings` (or programmatic `embeddings: false`) is set.
The default model is `onnx-community/Qwen3-Embedding-0.6B-ONNX`, run natively
via Transformers.js ONNX on CPU with `q8` quantization by default
(`LORE_EMBED_DEVICE` and `LORE_EMBED_DTYPE` override device/quantization).

Lore embeds symbol text (`kind`, `name`, `signature`, resolved type/return
type, and `doc_comment`) and, when history is enabled, commit messages.
Dimensions are auto-detected and recorded; overlay updates hash inputs to skip
unchanged symbols. Switching models or dimensions requires indexing into a new
database.

## Keeping an index fresh

```bash
npx @jafreck/lore refresh --root ./my-project --db ./lore.db
npx @jafreck/lore refresh --root ./my-project --db ./lore.db --watch
npx @jafreck/lore refresh --root ./my-project --db ./lore.db --poll
npx @jafreck/lore hooks --root ./my-project --db ./lore.db
```

One-shot `refresh` hashes the configured walk against persisted effective
SHA-256 values and updates only creations, changes, and deletions (or performs
a full baseline build if none exists). `--watch` batches filesystem events with
a 300 ms debounce; `--poll` checks mtimes every 5 seconds without overlap. Both
apply LSP overlays when enabled/available, update configured embeddings, and—when
SCIP is enabled—schedule a full baseline reconciliation after 10 quiet seconds.
Failed overlay or reconciliation batches retain their dirty path sets for retry.
Walker scope and history options are preserved across refresh modes and
installed Git hooks.

LSP is an index-time adapter: it supplies structural facts for changed files
and optional fallback/repair for baselines that SCIP did not cover. It does
not create general type references, imports, or annotations. For reproducible
baseline-only workflows, use `--no-lsp` (or `lsp: false`); to retain live
overlays but skip baseline fallback/repair, use `--no-lsp-supplementation`.
`lore mcp --db` never starts LSP; provider flags apply only when `--root` is
supplied for auto-indexing or live refresh.

## Build, test, and contribute

Lore builds and runs its native TypeScript/JavaScript LSP with TypeScript 7
(`@sourcegraph/scip-typescript` manages its own TypeScript dependency
independently). Use Node 22 for all Node/npm/Vitest commands:

```bash
nvm use 22
npm ci --strict-peer-deps --legacy-peer-deps=false
npm run build
npm run typecheck
npm test
npm run coverage
```

The repository overrides Transformers.js's pinned ONNX Runtime Web development
build with stable `onnxruntime-web` 1.31.1 (and its stable common runtime).
Lore's Node embedding provider continues to use the upstream native runtime.

Run the compiled CLI via `node dist/cli.js <command>`. Keep changes focused,
add behavior-level tests, and update `README.md`,
[docs/architecture.md](docs/architecture.md), and
[docs/execution-trust.md](docs/execution-trust.md) when public commands,
pipeline order, schema behavior, trust boundaries, or MCP tools change.

Contributions are licensed under [MIT](LICENSE).
