<div align="center">

# Lore

[![CI](https://github.com/jafreck/Lore/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jafreck/Lore/actions/workflows/ci.yml)
[![coverage](https://img.shields.io/badge/coverage-%E2%89%A590%25%20lines-brightgreen)](vitest.config.ts)
[![npm version](https://img.shields.io/npm/v/@jafreck/lore)](https://www.npmjs.com/package/@jafreck/lore)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.23.4-brightgreen)](https://nodejs.org)

</div>

**Simple, deterministic, SCIP-native code intelligence for AI agents and developers.**

Lore batch-indexes an entire codebase via [SCIP](https://github.com/sourcegraph/scip) into a portable SQLite database and exposes exact, deterministic answers about any symbol, where it is defined, and how it relates to other symbols — through both a **TypeScript library API** and a **7-tool MCP server** (stdio or loopback Streamable HTTP).

See [docs/architecture.md](docs/architecture.md) for the schema, indexing pipeline, and incremental-readiness design.

## Prerequisites & installation

- Node.js 22.23.4 or newer.
- SCIP indexers for the languages you want structural coverage for (installable via `lore install-scip`, or bring your own `.scip` files with `--scip`).

```bash
npm install @jafreck/lore
```

## Quick start

```bash
# 1. Check or install SCIP indexers (stored in ~/.lore/bin or ~/.lore/npm)
npx @jafreck/lore install-scip --list
npx @jafreck/lore install-scip typescript python go

# 2. Index a codebase (writes atomically to ./.lore/lore.db by default)
npx @jafreck/lore index ./my-project

# 3. Inspect coverage and unit status
npx @jafreck/lore status --db ./my-project/.lore/lore.db

# 4. Serve the MCP server over stdio (or --http for loopback Streamable HTTP)
npx @jafreck/lore mcp --db ./my-project/.lore/lore.db
```

## CLI

| Command | Usage | Purpose |
|---|---|---|
| `lore index` | `lore index [root] [--root <dir>] [--db <path>] [--scip <file>...] [--include <glob>...] [--exclude <glob>...] [--language <lang>...] [--no-gitignore] [--no-run-indexers] [--strict] [--concurrency <n>] [--timeout <ms>] [--json]` | Batch-index a codebase into a portable SQLite database via atomic file swap (writes progress milestones to `stderr` unless `--json` is set, and cancels cleanly on `SIGINT`/`SIGTERM`). |
| `lore mcp` | `lore mcp [--db <path>] [--root <dir>] [--http] [--port <n>] [--scip <file>...] [--include <glob>...] [--exclude <glob>...] [--language <lang>...] [--no-gitignore] [--no-run-indexers] [--strict] [--concurrency <n>] [--timeout <ms>]` | Serve the 7 read-only MCP tools over stdio (default) or loopback Streamable HTTP (`127.0.0.1`). If `--root` is given and `--db` does not exist yet, auto-indexes once first. On POSIX, running servers automatically reopen after atomic DB swaps. |
| `lore status` | `lore status [--db <path>] [--json]` | Report index metadata, project units, SCIP coverage %, and any indexer errors. |
| `lore overview` | `lore overview [--db <path>] [--language <lang>] [--unit <id>] [--max-hubs <n>] [--max-directories <n>] [--directory-depth <n>] [--json]` | Codebase map: languages, project units, SCIP coverage %, directories, and top hub symbols. |
| `lore search` | `lore search <query> [--db <path>] [--target symbols\|files\|both] [--kind <kind>] [--language <lang>] [--unit <id>] [--path-prefix <prefix>] [--exported-only] [--limit <n>] [--json]` | Deterministic symbol (exact + FTS5 BM25) and/or file path search. |
| `lore inspect` | `lore inspect [name-or-path] [--db <path>] [--symbol-id <id>] [--name <name>] [--path <path>] [--community-id <id>] [--no-symbols] [--max-symbols <n>] [--kind <kind>] [--include-source] [--max-preview <n>] [--json]` | Inspect a single symbol (definition, signature, docs, parent/children, edges, optional source), a file (imports, importers, symbols), or a community (whole files, split-file ranges, bounded symbols). |
| `lore relations` | `lore relations [--db <path>] [--symbol-id <id>] [--name <name>] [--path <path>] [--kind <kind>] [--direction incoming\|outgoing\|both] [--kinds <k1,k2>] [--depth <n>] [--include-external] [--limit <n>] [--json]` | Traverse incoming, outgoing, or bidirectional relationships for a symbol or file (1–5 hops). |
| `lore trace` | `lore trace [--db <path>] [--from-id <id>] [--from-name <name>] [--from-path <path>] [--to-id <id>] [--to-name <name>] [--to-path <path>] [--max-depth <n>] [--max-nodes <n>] [--include-source] [--max-source-lines <n>] [--json]` | Find the shortest call path between two symbols or expand a bounded forward call tree. |
| `lore source` | `lore source [--db <path>] [--symbol-id <id>] [--name <name>] [--path <path>] [--kind <kind>] [--start-line <n>] [--end-line <n>] [--context-lines <n>] [--json]` | Read exact persisted 1-based source lines by symbol ID, symbol name (with optional `--path`/`--kind`), or file path/range. |
| `lore communities` | `lore communities [--db <path>] [--parent-id <id>] [--max-nodes <n>] [--max-edges <n>] [--json]` | Explore hierarchical symbol communities at the root level or drill into `--parent-id` (drilling into a leaf resolves its files, line ranges, and symbols). |
| `lore install-scip` | `lore install-scip [--list] [languages...]` | List availability or install SCIP indexers on demand. |

Global flags: `-v, --version` prints the Lore version; `-h, --help` prints usage (or per-command help via `lore <command> --help`).

All 7 query commands (`overview`, `search`, `inspect`, `relations`, `trace`, `source`, `communities`) open SQLite strictly read-only, default `--db` to `.lore/lore.db`, and support `--json` for machine-readable output. On ambiguous symbols or missing symbols/files/communities, they exit with code `1` (emitting `{ ambiguous: true, message, candidates }` or `{ error, message }` in `--json` mode).

### Bring-your-own `.scip` files & untrusted repositories

By default, `lore index` invokes installed SCIP indexers (`scip-typescript`, `rust-analyzer`, `scip-java`, etc.), which may run language toolchains or build plugins inside the target workspace. Only run indexer subprocesses on **trusted repositories**.

For untrusted checkouts—or any language/build system that already produces a `.scip` file—pass `--scip` with `--no-run-indexers` so zero subprocesses are spawned:

```bash
npx @jafreck/lore index ./my-project --scip ./index.scip --no-run-indexers
```

Lore resolves indexer executables only from `~/.lore/bin`, `~/.lore/npm/node_modules/.bin`, standard user tool dirs (`~/.dotnet/tools`, Coursier), Lore's own package directory, and `PATH`—never from the indexed repository's `node_modules/.bin`.

## Supported languages

Lore walks every recognized source file in the repository (26 languages, respecting `.gitignore` by default) and discovers manifest-anchored project units for polyglot/monorepo repositories.

Built-in SCIP indexer specs cover 16 languages across 12 indexers:

| Ecosystem | Languages | Indexer | Manifest anchors |
|---|---|---|---|
| `js-ts` | TypeScript, JavaScript | `scip-typescript` | `tsconfig.json`, `jsconfig.json`, `package.json` |
| `python` | Python | `scip-python` | `pyproject.toml`, `pyrightconfig.json`, `setup.cfg`, `setup.py` |
| `go` | Go | `scip-go` | `go.mod` |
| `rust` | Rust | `rust-analyzer scip` | `Cargo.toml` (workspace-aware) |
| `jvm` | Java, Kotlin, Scala | `scip-java` | `settings.gradle*`, `pom.xml`, `build.gradle*`, `build.sbt` |
| `c-family` | C, C++ | `scip-clang` | Existing `compile_commands.json` (`.`, `build/`, `builddir/`) |
| `dotnet` | C# | `scip-dotnet` | `*.sln`, `*.csproj` |
| `ruby` | Ruby | `scip-ruby` | `Gemfile`, `*.gemspec` |
| `php` | PHP | `scip-php` | `composer.json` |
| `dart` | Dart | `scip-dart` | `pubspec.yaml` |
| `ada` | Ada / SPARK | `scip_ada` | `alire.toml`, `*.gpr` |
| `erlang` | Erlang | `scip-erlang` | `rebar.config`, `build_info.json`, `erlang.mk` |

Any other language with a SCIP indexer (Swift, Zig, Elixir, OCaml, Bazel, custom compilers) works either by passing `--scip <file>` or by registering a custom `ScipIndexerSpec` in `indexCodebase({ indexers: [...] })`.

For C/C++, Lore reads an existing `compile_commands.json` and never executes project build systems (`cmake`, `meson`, `make`).

## TypeScript library API

Lore exports two clean entry points:

- **`@jafreck/lore`** — `indexCodebase()`, `openLore()`, `LoreIndex`, `installScipIndexers()`, `listScipInstallStatus()`, `DEFAULT_SCIP_INDEXERS`, and all domain types/errors. Imports no MCP code.
- **`@jafreck/lore/mcp`** — `createLoreMcpServer()`, `LoreHttpServer`, `startLoreHttpServer()`. Read-only serving layer over `LoreIndex`.

```ts
import { indexCodebase, openLore } from '@jafreck/lore';

// 1. Batch-index the codebase
const summary = await indexCodebase({
  rootDir: './my-project',
  dbPath: './my-project/.lore/lore.db',
  include: ['src/**'],
  exclude: ['**/generated/**'],
  languages: ['typescript'],
  respectGitignore: true,
});

// 2. Open read-only and query deterministically
const lore = openLore(summary.dbPath);
try {
  const map = lore.overview();
  const communities = lore.communityGraph();
  const members = communities.nodes[0] ? lore.resolveCommunity(communities.nodes[0].id) : null;
  const files = lore.listFiles({ language: 'typescript', pathPrefix: 'src/' });
  const graph = lore.fileGraph({ pathPrefix: 'src/', scope: 'internal' });
  const imports = lore.listFileImports({ pathPrefix: 'src/' });
  const hits = lore.search({ query: 'verifyToken', kind: 'method' });

  const detail = lore.inspectSymbol(
    { name: 'AuthService.verifyToken' },
    { includeSource: true },
  );

  const callers = lore.relations({
    symbol: { id: detail.symbol.id },
    direction: 'incoming',
    kinds: ['call', 'reference'],
    depth: 3,
  });

  const path = lore.trace({
    from: { name: 'handleRequest', path: 'src/http.ts' },
    to: { id: detail.symbol.id },
    includeSource: true,
  });

  const snippet = lore.source({ symbolId: detail.symbol.id, contextLines: 2 });
  const file = lore.inspectFile('src/auth.ts');
  const status = lore.status();
} finally {
  lore.close();
}
```

### Embedding the MCP server programmatically

```ts
import { openLore } from '@jafreck/lore';
import { createLoreMcpServer, startLoreHttpServer } from '@jafreck/lore/mcp';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const lore = openLore('./my-project/.lore/lore.db');

// Stdio
const server = createLoreMcpServer(lore);
await server.connect(new StdioServerTransport());

// Or minimal loopback Streamable HTTP on 127.0.0.1
const httpServer = await startLoreHttpServer(lore, { port: 0 });
console.log(httpServer.url); // http://127.0.0.1:<port>/mcp
```

## MCP tools

The MCP server exposes **7 orthogonal, read-only tools** (all annotated with `readOnlyHint: true`, `idempotentHint: true`, and `openWorldHint: false`). All paths are repo-relative POSIX paths (absolute paths are accepted and normalized), and all line and column numbers are **1-based**.

| Tool | Purpose |
|---|---|
| `lore_overview` | Codebase map: languages, project units, SCIP coverage %, directory summary (with `directory_depth` 1–5; auto-descends to 2 when a single top-level directory holds nested files), and top hub symbols. |
| `lore_search` | Deterministic search across symbols (exact match + FTS5 BM25 with `camelCase`/`snake_case` tokenization) and/or file paths. Supports `unit`, `language`, `kind`, `path_prefix`, `exported_only`, and `include_docs` (compact symbol payloads omitting `scipId`, `documentation`, and column offsets by default). |
| `lore_inspect` | Inspect a single symbol (definition location, signature, docs, parent/children, relationship summary, optional source), a file (imports, importers, symbol outline), or a community by `community_id` (whole files, split-file line ranges, top-level symbols). |
| `lore_relations` | Traverse incoming, outgoing, or bidirectional relationships (`call`, `reference`, `type_ref`, `implements`, `extends`, `overrides`, `import`) for a symbol or file up to 5 hops (omitting raw SCIP `roles` bitmasks and null `targetScipId` fields). |
| `lore_trace` | Find the shortest call path between `from` and `to` symbols, or expand a bounded forward call tree from `from`, with optional source snippets. |
| `lore_source` | Read exact persisted 1-based source lines by `symbol_id` or `name` (with optional `path`/`kind` to disambiguate), or by `path` + line range. |
| `lore_communities` | Explore hierarchical symbol communities at the root level or drill into `parent_id` (directed edges, hub symbols, sample files). Drilling into a leaf community automatically resolves its constituent files, line ranges, and symbols. |

Ambiguous symbol names return `{ ambiguous: true, candidates: [...] }` with exact `id`, `qualifiedName`, `kind`, `filePath`, and `line` so agents can disambiguate cleanly on the next call.

### MCP client configuration (stdio)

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

For Streamable HTTP (`127.0.0.1`), run:

```bash
npx @jafreck/lore mcp --db /path/to/lore.db --http --port 4321
```

## Build & test

Use Node 22:

```bash
npm ci
npm run build
npm run typecheck
npm test
npm run coverage
```

## License

MIT — see [LICENSE](LICENSE).
