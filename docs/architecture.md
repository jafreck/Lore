# Lore Architecture

Lore is a deterministic, SCIP-native code-intelligence engine backed by a portable SQLite database.

## Design principles

1. **SCIP-native identity**: Every non-local SCIP symbol maps deterministically to a 20-hex-character SHA-256 ID (`computeSymbolId(scipId)`). The full SCIP symbol string is stored once in `symbols.scip_id`. Edges reference `source_id` / `target_id` without fragile auto-increment integer IDs.
2. **Portable repo-relative POSIX paths**: `files.path` is always canonical repo-relative POSIX (`src/auth/verify.ts`). Databases are portable across checkouts; incoming absolute paths are normalized against `meta.root_dir`.
3. **1-based coordinates everywhere**: All line and column numbers in SQLite, TypeScript results, and MCP responses are 1-based. SCIP's 0-based ranges (UTF-8, UTF-16, or UTF-32) are normalized to 1-based UTF-16 character coordinates once at ingestion.
4. **Atomic batch builds**: `indexCodebase()` writes a fresh SQLite database to a sibling staging file (`.lore-staging-*.db`), runs `ANALYZE`, checkpoints WAL, switches to `DELETE` journal mode, and atomically replaces the target file with `fs.renameSync`.
5. **Strict layer isolation** (enforced by Biome `noRestrictedImports`):
   - `src/types.ts` — zero internal imports
   - `src/db/**` — SQLite schema & FTS5 tokenizer only
   - `src/discovery/**` — languages, `.gitignore`-aware walker, manifest-anchored unit discovery
   - `src/scip/**` — SCIP protobuf bindings, registry, runner, installer, position normalization, document merge, symbol parsing, span index, ingestion
   - `src/indexer/**` — 4-step batch pipeline orchestrator
   - `src/query/**` — read-only `LoreIndex`, selectors, graph traversal
   - `src/server/**` — read-only MCP stdio & loopback Streamable HTTP adapters over `LoreIndex`

## Batch indexing pipeline

`indexCodebase()` executes four linear steps:

```
1. Discover   -> walkWorkspace() + discoverUnits()
2. Collect    -> collectScipIndexes() (precomputed .scip files and/or per-unit SCIP indexers)
3. Ingest     -> ingestScipIndexes() (decode protobuf, rebase/merge docs, normalize positions,
                 recover brace spans, extract symbols, build unified edges & file_imports)
4. Finalize   -> populate symbols_fts (with camelCase/snake_case tokens), write meta, atomic swap
```

### Workspace discovery & project units

- `walkWorkspace()` recursively walks `rootDir` with zero external dependencies, respecting nested `.gitignore` files by default (`respectGitignore: true`), skipping standard VCS/build directories (`.git`, `node_modules`, `.lore`, `__pycache__`, etc.), rejecting symlinks that escape `canonicalRoot`, skipping binary/oversized files, and computing SHA-256 content hashes.
- `discoverUnits()` groups discovered files into manifest-anchored project units (`${ecosystem}:${rootPath}`), consolidating Rust Cargo workspaces, Gradle/Maven multi-module workspaces, and C/C++ build roots.
- Recognized files without SCIP coverage are still stored in `files` with `scip_indexed = 0` so full-repo file search, source reads, and coverage reporting work uniformly.

### SCIP collection & execution safety

- Lore does not bundle language-specific SCIP indexers; `resolveExecutable()` searches `~/.lore/bin`, `~/.lore/npm/node_modules/.bin`, ancestor `node_modules/.bin`, and `PATH`.
- `lore install-scip` installs SCIP indexers on demand into `~/.lore/bin` or `~/.lore/npm`.
- Indexer output always writes to an OS private temporary directory (`fs.mkdtempSync`), never polluting the repository.
- Lore never executes repository-supplied configuration commands or C/C++ build systems (`cmake`, `meson`, `make`); `scip-clang` only reads an existing `compile_commands.json` under `.`, `build/`, or `builddir/`.
- Passing `runIndexers: false` (`--no-run-indexers`) guarantees zero subprocesses are spawned.

### SCIP ingestion primitives

- **Position normalization** (`src/scip/positions.ts`): Converts UTF-8 byte offsets (including `scip-clang`'s unspecified encoding) and UTF-32 code points into UTF-16 columns with an ASCII fast path.
- **Document merge** (`src/scip/documents.ts`): Rebases `Document.relativePath` against each index's `metadata.projectRoot` (with relocation fallback) and deterministically unions duplicate documents.
- **Span index & brace recovery** (`src/scip/spans.ts`): Builds an $O(n \log n)$ sweep-line `SymbolSpanIndex` per file for narrowest-enclosing-symbol caller attribution, and recovers closing-brace body spans when indexers (`scip-clang`, `scip-go`) omit `enclosingRange`.
- **Virtual dispatch** (`src/scip/ingest.ts`): Materializes `overrides` edges between concrete methods and matching interface methods from SCIP `isImplementation` type relationships.

## SQLite schema (`lore-scip-v1`)

| Table | Role |
|---|---|
| `meta` | Key-value metadata: `schema_version`, `schema_format`, `lore_version`, `root_dir`, `indexed_at`, `git_head`. |
| `units` | Manifest-anchored project units (`id`, `root_path`, `ecosystem`, `manifest_path`, `indexer`, `status`, `error`). |
| `files` | Every discovered source file (`path PRIMARY KEY`, `language`, `unit_id`, `hash`, `size_bytes`, `line_count`, `source`, `scip_indexed`). |
| `symbols` | Canonical symbol definitions (`id PRIMARY KEY`, `scip_id UNIQUE`, `file_path`, `name`, `qualified_name`, `kind`, `parent_id`, 1-based spans & selection, `signature`, `documentation`, `is_exported`). |
| `edges` | Unified directed relationships (`kind`, `source_id`, `source_file`, `target_id`, `target_name`, `target_scip_id`, `target_is_external`, 1-based `line`/`col`, `roles`). Kinds: `call`, `reference`, `type_ref`, `implements`, `extends`, `overrides`, `import`. |
| `file_imports` | File-to-file internal imports and external package dependencies derived from SCIP import and cross-file occurrences. |
| `symbols_fts` | FTS5 virtual table over `symbol_id UNINDEXED`, `name`, `qualified_name`, split identifier `tokens`, `signature`, and `documentation`. |

## Read-only querying & MCP serving

- `openLore(dbPath)` opens SQLite in strict read-only mode (`{ readonly: true, fileMustExist: true }`), asserts schema compatibility synchronously, and returns a `LoreIndex` with `overview`, `search`, `inspectSymbol`, `inspectFile`, `relations`, `trace`, `source`, `status`, and `close`.
- `createLoreMcpServer(lore)` registers 6 orthogonal Zod-validated tools directly onto `@modelcontextprotocol/sdk`'s `McpServer`.
- `LoreHttpServer` hosts multi-session Streamable HTTP bound strictly to `127.0.0.1` with `Host` header validation (DNS rebinding protection), 4 MiB body limits, session caps, and graceful shutdown.

## Incremental indexing seam (future)

Although v1 focuses on batch indexing, the schema requires zero structural changes to add incremental indexing later:

1. Diff workspace file SHA-256 hashes against `files.hash` to identify added, modified, and deleted paths and their owning `unit_id`s.
2. Re-run SCIP indexers only for dirty units.
3. In a single `BEGIN IMMEDIATE` WAL transaction: `DELETE FROM files WHERE unit_id IN (...)` (cascading cleanly to `symbols`, outgoing `edges`, and `file_imports`), delete affected `symbols_fts` rows by `symbol_id`, and insert the re-indexed unit's rows.
4. Because `edges.target_id` is the deterministic hash of the SCIP symbol string (not an auto-increment integer), incoming edges from unchanged units stay valid automatically without overlay tables, generation views, or repair triggers.
