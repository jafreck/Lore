# CLAUDE.md

## Project

Lore is a simple, deterministic, SCIP-native code-intelligence toolkit. It batch-indexes entire codebases via SCIP into a portable SQLite database (6 tables + FTS5) and exposes structured symbol/relationship insight through a TypeScript library API (`@jafreck/lore`) and a 6-tool MCP server (`@jafreck/lore/mcp`, stdio or loopback Streamable HTTP).

## Architecture invariants

- **4-step batch pipeline**: `walkWorkspace` + `discoverUnits` → `collectScipIndexes` → `ingestScipIndexes` → FTS5 + `meta` + atomic file swap (`finalizeAtomicDb`).
- **SCIP-native deterministic IDs**: `symbols.id` is `sha256(scip_id).slice(0, 20)`. `edges.target_id` has no foreign key so external symbols are preserved and future unit-level incremental replacement never breaks incoming edges.
- **Portable paths & 1-based coordinates**: `files.path` is canonical repo-relative POSIX; all stored and returned line/column coordinates are 1-based.
- **Read-only query & serving boundary**: `openLore()`, `createLoreMcpServer()`, and `LoreHttpServer` open SQLite strictly read-only and never spawn indexers or writers. Biome `noRestrictedImports` enforces module boundaries.
- **No bundled SCIP indexers**: Runtime `dependencies` are limited to `better-sqlite3`, `@bufbuild/protobuf`, `@modelcontextprotocol/sdk`, and `zod`. Indexers are resolved on demand from `~/.lore/bin`, `~/.lore/npm/node_modules/.bin`, ancestor `node_modules/.bin`, and `PATH`, or installed via `lore install-scip`.
- **Safe execution**: Lore never executes repo-supplied config commands or C/C++ build systems (`cmake`/`meson`/`make`).

## Toolchain

Use **Node.js 22** (`nvm use 22`).

```sh
npm run build
npm run typecheck
npm test
npm run coverage
```

Run the compiled CLI via `node dist/cli.js <command>`. Keep changes focused, preserve layer boundaries, maintain coverage above Vitest thresholds, and keep `README.md` and `docs/architecture.md` synchronized with public changes.
