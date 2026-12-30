# CLAUDE.md

## Project

Lore is a simple, deterministic, SCIP-native code-intelligence toolkit. It batch-indexes entire codebases via SCIP into a portable SQLite database (9 tables + FTS5) and exposes structured symbol/relationship insight through a TypeScript library API (`@jafreck/lore`) and a 7-tool MCP server (`@jafreck/lore/mcp`, stdio or loopback Streamable HTTP).

## Architecture invariants

- **4-step batch pipeline**: `walkWorkspacePaths` + `discoverUnits` → `collectScipIndexes` → stream files via `readSourceSnapshot` + `ingestScipIndexes` (on-demand source loading, deferred FTS triggers) → bulk-rebuild `symbols_fts` & install incremental sync triggers (`rebuildAndEnableFts`) + `rebuildCommunities` + unit status reconciliation + `meta` + atomic file swap (`finalizeAtomicDb`).
- **SCIP-native deterministic IDs**: `symbols.id` is `sha256(scip_id).slice(0, 20)`. `edges.target_id` has no foreign key and queries derive `target_is_external` live via `LEFT JOIN symbols`, so external symbols are preserved and future unit/file-level incremental replacement never breaks or stales incoming edges.
- **Portable paths & 1-based coordinates**: `files.path` is canonical repo-relative POSIX; all stored and returned line/column coordinates are 1-based.
- **Read-only query & serving boundary**: `openLore()`, `createLoreMcpServer()`, and `LoreHttpServer` open SQLite strictly read-only and never spawn indexers or writers (on POSIX, `LoreIndex` automatically detects and reopens after an atomic DB swap). Biome `noRestrictedImports` enforces module boundaries.
- **No bundled SCIP indexers**: Runtime `dependencies` are limited to `better-sqlite3`, `@bufbuild/protobuf`, `@modelcontextprotocol/sdk`, `commander`, and `zod`. Indexers are resolved on demand from `~/.lore/bin`, `~/.lore/npm/node_modules/.bin`, standard user tool dirs (`~/.dotnet/tools`, Coursier), Lore's own hoisted `node_modules/.bin`, and `PATH` (never the indexed repo's `node_modules/.bin`), or installed via `lore install-scip`.
- **Execution trust**: Lore never invokes C/C++ build systems (`cmake`/`meson`/`make`) or target-repo `node_modules/.bin`, and `--no-run-indexers` guarantees zero subprocesses. Running SCIP indexers (`runIndexers: true`) invokes language toolchains on the workspace and is intended for trusted checkouts.

## Toolchain

Use **Node.js 22** (`nvm use 22`).

```sh
npm run build
npm run typecheck
npm test
npm run coverage
```

Run the compiled CLI via `node dist/cli.js <command>`. Keep changes focused, preserve layer boundaries, maintain coverage above Vitest thresholds, and keep `README.md` and `docs/architecture.md` synchronized with public changes.
