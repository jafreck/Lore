# Lore Architecture

Lore is a deterministic, SCIP-native code-intelligence engine backed by a portable SQLite database.

## Design principles

1. **SCIP-native identity**: Every non-local SCIP symbol maps deterministically to a 20-hex-character SHA-256 ID (`computeSymbolId(scipId)`). The full SCIP symbol string is stored once in `symbols.scip_id`. Edges reference `source_id` / `target_id` without fragile auto-increment integer IDs.
2. **Portable repo-relative POSIX paths**: `files.path` is always canonical repo-relative POSIX (`src/auth/verify.ts`). Databases are portable across checkouts; incoming absolute paths are normalized against `meta.root_dir`.
3. **1-based coordinates everywhere**: All line and column numbers in SQLite, TypeScript results, and MCP responses are 1-based. SCIP's 0-based ranges (UTF-8, UTF-16, or UTF-32) are normalized to 1-based UTF-16 character coordinates once at ingestion.
4. **Atomic batch builds**: `indexCodebase()` writes a fresh SQLite database to a sibling staging file (`.lore-staging-*.db`), runs `ANALYZE`, checkpoints WAL, switches to `DELETE` journal mode, and atomically replaces the target file with `fs.renameSync`.
5. **Strict layer isolation** (enforced by Biome `noRestrictedImports`):
   - `src/types.ts` — zero internal imports
   - `src/db/**` — SQLite schema, FTS5 tokenizer, and shared line-range helpers only
   - `src/discovery/**` — languages, `.gitignore`-aware walker, manifest-anchored unit discovery
   - `src/scip/**` — SCIP protobuf bindings, registry, runner, installer, position normalization, document merge, symbol parsing, span index, ingestion
   - `src/indexer/**` — 4-step batch pipeline orchestrator
   - `src/query/**` — read-only `LoreIndex`, selectors, graph traversal
   - `src/server/**` — read-only MCP stdio & loopback Streamable HTTP adapters over `LoreIndex`

## Batch indexing pipeline

`indexCodebase()` executes four linear steps:

```
1. Discover   -> walkWorkspacePaths() + discoverUnits()
2. Collect    -> collectScipIndexes() (precomputed .scip files and/or per-unit SCIP indexers)
3. Ingest     -> stream files via readSourceSnapshot() into SQLite + ingestScipIndexes()
                 (decode protobuf, rebase/merge docs, normalize positions, load source per file,
                 recover brace spans, extract symbols + FTS tokens, build unified edges & file_imports)
4. Finalize   -> bulk-rebuild symbols_fts & install incremental sync triggers (rebuildAndEnableFts),
                 compute deterministic hierarchical symbol communities (rebuildCommunities),
                 reconcile unit statuses (throwing LoreIndexingError when strict: true and any unit is not indexed),
                 write meta, atomic swap
```

### Workspace discovery & project units

- `walkWorkspacePaths()` recursively walks `rootDir` with zero external dependencies, respecting nested `.gitignore` files by default (`respectGitignore: true`), optional `include` globs, `exclude` globs, and `languages` filters, skipping standard VCS/build directories (`.git`, `node_modules`, `.lore`, `__pycache__`, etc.), rejecting symlinks that escape `canonicalRoot`, and filtering oversized files without reading full file bodies into RAM. Step 3 then streams each file one at a time via `readSourceSnapshot()` (skipping binary/oversized files and computing SHA-256 content hashes) directly into SQLite, and `ingestScipIndexes()` loads `files.source` from SQLite on demand per file. (`walkWorkspace()` wraps `walkWorkspacePaths()` + `readSourceSnapshot()` when in-memory snapshots are desired.)
- `discoverUnits()` groups discovered files into manifest-anchored project units (`${ecosystem}:${rootPath}`), consolidating Rust Cargo workspaces, Gradle/Maven multi-module workspaces, and C/C++ build roots.
- Recognized files without SCIP coverage are still stored in `files` with `scip_indexed = 0` so full-repo file search, source reads, and coverage reporting work uniformly.

### SCIP collection & execution trust

- Lore does not bundle language-specific SCIP indexers; `resolveExecutable()` searches `~/.lore/bin`, `~/.lore/npm/node_modules/.bin`, standard user tool dirs (`~/.dotnet/tools`, Coursier), Lore's own hoisted `node_modules/.bin`, and `PATH`—never the indexed repository's `node_modules/.bin`.
- `lore install-scip` installs SCIP indexers on demand into `~/.lore/bin` or `~/.lore/npm`, verifying SHA-256 checksums for tarball releases and extracting archives in an isolated temporary directory while rejecting symlinks.
- Indexer output always writes to an OS private temporary directory (`fs.mkdtempSync`), never polluting the repository. Custom and built-in `ScipIndexerSpec` entries support declarative `inferTsconfig`, optional `env` overrides, and optional `cwd`.
- Lore never executes C/C++ build systems (`cmake`, `meson`, `make`); `scip-clang` only reads an existing `compile_commands.json` under `.`, `build/`, or `builddir/`.
- Note that running SCIP indexers (`runIndexers: true`, the default) invokes language toolchains (`rust-analyzer`, `scip-java`, `scip-dotnet`, `scip-typescript`, etc.) that may execute workspace build scripts or compiler plugins; only run indexers on trusted repositories. Passing `runIndexers: false` (`--no-run-indexers`) guarantees zero subprocesses are spawned.

### SCIP ingestion primitives

- **Position normalization** (`src/scip/positions.ts`): Converts UTF-8 byte offsets (including `scip-clang`'s unspecified encoding) and UTF-32 code points into UTF-16 columns with an ASCII fast path.
- **Document merge** (`src/scip/documents.ts`): Rebases `Document.relativePath` against each index's `metadata.projectRoot` (with relocation fallback) and deterministically unions duplicate documents.
- **Span index & brace recovery** (`src/scip/spans.ts`): Builds an $O(n \log n)$ sweep-line `SymbolSpanIndex` per file for narrowest-enclosing-symbol caller attribution, and recovers closing-brace body spans when indexers (`scip-clang`, `scip-go`) omit `enclosingRange`.
- **Virtual dispatch** (`src/scip/ingest.ts`): Materializes `overrides` edges between concrete methods and matching interface methods from SCIP `isImplementation` type relationships.

## SQLite schema (`lore-scip-v2`)

| Table | Role |
|---|---|
| `meta` | Key-value metadata: `schema_version`, `schema_format`, `lore_version`, `root_dir`, `indexed_at`, `git_head`. |
| `units` | Manifest-anchored project units (`id`, `root_path`, `ecosystem`, `manifest_path`, `manifest_hash`, `indexer`, `status`, `error`). |
| `files` | Every discovered source file (`path PRIMARY KEY`, `language`, `unit_id`, `hash`, `mtime_ms`, `size_bytes`, `line_count`, `source`, `scip_indexed`). |
| `symbols` | Canonical symbol definitions (`id PRIMARY KEY`, `scip_id UNIQUE`, `file_path`, `name`, `qualified_name`, split identifier `tokens`, `kind`, `parent_id`, 1-based spans & selection, `signature`, `documentation`, `is_exported`). |
| `edges` | Unified directed relationships (`kind`, `source_id`, `source_file`, `target_id`, `target_name`, `target_scip_id`, 1-based `line`/`col`, `roles`). Kinds: `call`, `reference`, `type_ref`, `implements`, `extends`, `overrides`, `import`. Queries derive live `target_is_external` via `LEFT JOIN symbols`. |
| `file_imports` | File-to-file internal imports and external package dependencies derived from SCIP import and cross-file occurrences. |
| `symbols_fts` | External-content FTS5 virtual table (`content='symbols', content_rowid='rowid'`) over `name`, `qualified_name`, `tokens`, `signature`, and `documentation`, bulk-rebuilt after batch ingest (`rebuildAndEnableFts`) and kept in sync via `AFTER INSERT`/`DELETE`/`UPDATE` triggers on `symbols`. |
| `communities` | Hierarchical symbol-community nodes (`id` content-addressed `c-<12hex>`, `parent_id`, bottom-up height `level` with leaves at `0`, `label`, `kind`, `hub_symbols_json`, `sample_files_json`, `symbol_count`, `file_count`, additive `total_lines`, `has_children`). |
| `community_members` | Normalized leaf-only membership mapping (`community_id`, nullable `symbol_id` for zero-symbol files, `file_path`). |
| `community_edges` | Directed inter-community edges scoped by nullable `parent_id` (`NULL` at root) with integer SCIP edge `weight`. |

## Read-only querying & MCP serving

- `openLore(dbPath)` opens SQLite in strict read-only mode (`{ readonly: true, fileMustExist: true }`, with a 64 MiB page cache), asserts schema compatibility synchronously, and returns a `LoreIndex` with `overview`, `listFiles`, `listFileImports`, `fileGraph`, `communityGraph`, `resolveCommunity`, `search`, `inspectSymbol`, `inspectFile`, `relations`, `trace`, `source`, `status`, and `close`. On POSIX systems, queries automatically detect file-identity changes and reopen the handle after an atomic DB swap.
- `createLoreMcpServer(lore)` registers 7 orthogonal Zod-validated tools directly onto `@modelcontextprotocol/sdk`'s `McpServer` (`lore_communities` for graph drill-down, auto-resolving leaf members, and `lore_inspect` supporting `community_id` resolution alongside symbols and files).
- `LoreHttpServer` hosts multi-session Streamable HTTP bound strictly to `127.0.0.1` with `Host` header validation (DNS rebinding protection), 4 MiB body limits, session caps (default 32), idle session eviction (default 30 minutes), and graceful shutdown.

## Incremental indexing seam (future)

Although v2 focuses on batch indexing, the schema requires zero structural changes to add unit-level or file-level incremental indexing later:

1. Diff workspace file `mtime_ms`/SHA-256 `hash` and unit `manifest_hash` against SQLite to identify added, modified, and deleted paths and their owning `unit_id`s.
2. Re-run SCIP indexers only for dirty units (or per-file incremental providers where supported).
3. In a single `BEGIN IMMEDIATE` WAL transaction: `DELETE FROM files WHERE unit_id IN (...)` (or `WHERE path IN (...)`) cascades cleanly to `symbols`, outgoing `edges`, `file_imports`, and—via `AFTER DELETE` triggers on `symbols`—automatically updates `symbols_fts` in $O(\log N)$ time by `rowid`.
4. Because `edges.target_id` is the deterministic hash of the SCIP symbol string (not an auto-increment integer) and read queries derive `target_is_external` dynamically via `LEFT JOIN symbols`, incoming edges from unchanged units stay valid and accurate without overlay tables, generation views, or repair triggers.
5. Before committing the write transaction, call `rebuildCommunities(db)` to refresh the global `communities`, `community_members`, and `community_edges` tables from the updated graph.
