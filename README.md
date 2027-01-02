<div align="center">

# Lore

[![CI](https://github.com/jafreck/Lore/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/jafreck/Lore/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

</div>

**Simple, deterministic, SCIP-native code intelligence for AI agents and developers.**

Lore builds a portable SQLite database from source files and [SCIP](https://github.com/sourcegraph/scip). Query it through a **Rust library** (synchronous by default, optional Tokio API), **[Node.js/TypeScript](#nodejs-and-typescript)** or **[Python](#python)** bindings, a **native CLI**, or a **seven-tool MCP server** over stdio or loopback Streamable HTTP. No service or checkout is needed to query a completed index. Node.js is optional for native Rust and Python consumers.

See [the architecture guide](docs/architecture.md) for storage, indexing and query semantics.

## Prerequisites & installation

Extract the host archive from a native GitHub release and put `lore` (`lore.exe` on Windows) on `PATH`. To install from this checkout, use stable Rust 1.100+ and a C compiler for bundled SQLite with FTS5:

```bash
cargo install --locked --path crates/lore-cli
```

## Quick start

```bash
# 1. Check or install SCIP indexers (stored in ~/.lore/bin or ~/.lore/npm)
lore install-scip --list
lore install-scip typescript python go

# 2. Index a codebase (writes atomically to ./.lore/lore.db by default)
lore index ./my-project

# 3. Inspect coverage and unit status
lore status --db ./my-project/.lore/lore.db
lore search verify --db ./my-project/.lore/lore.db --json

# 4. Serve the MCP server over stdio (or --http for loopback Streamable HTTP)
lore mcp --db ./my-project/.lore/lore.db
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
lore index ./my-project --scip ./index.scip --no-run-indexers
```

The default database is `.lore/lore.db`. Existing `lore-scip-v2` indexes remain readable. If an index is incompatible, run `lore index <root>` with the same inputs and output path. Neither queries nor the MCP server migrate or rebuild it.

Lore resolves tools from `~/.lore/bin`, `~/.lore/npm/node_modules/.bin`, standard user tool directories and `PATH`, never the target repository's `node_modules/.bin`. Live tools need their language runtimes. The TypeScript and Python indexers also need Node and npm. GitHub binary installation needs `curl` and, for Go, `tar`. Use `rustup component add rust-analyzer` for Rust, Coursier and a JDK for JVM projects, the .NET SDK for C#, Composer and a standalone `scip-php` installation for PHP, and Dart's `pub` for Dart. For Scala/sbt use the Scala-capable `com.sourcegraph:scip-java_2.13:0.12.1` rather than the newer Java/Kotlin-only tool.

## Supported languages

Lore walks every recognized source file in the repository (24 languages, respecting `.gitignore` by default) and discovers manifest-anchored project units for polyglot/monorepo repositories.

Built-in SCIP indexer specs cover 14 languages:

| Ecosystem | Languages | Indexer | Manifest anchors |
|---|---|---|---|
| `js-ts` | TypeScript, JavaScript | `scip-typescript` | `tsconfig.json`, `jsconfig.json`, `package.json` |
| `python` | Python | `scip-python` | `pyproject.toml`, `pyrightconfig.json`, `setup.cfg`, `setup.py` |
| `go` | Go | `scip-go` | `go.mod` |
| `rust` | Rust | `rust-analyzer scip` | `Cargo.toml` (workspace-aware) |
| `jvm` | Java, Kotlin, Scala | `scip-java` | `settings.gradle*`, `pom.xml`, `build.gradle*`, `build.sbt` |
| `c-family` | C, C++ | `scip-clang` | Existing `compile_commands.json` (`.`, `build/`, `builddir/`) |
| `dotnet` | C# | `scip-dotnet` | `*.sln`, `*.slnx`, `*.csproj` |
| `ruby` | Ruby | `scip-ruby` | `Gemfile`, `*.gemspec` |
| `php` | PHP | `scip-php` | `composer.json` |
| `dart` | Dart | `scip_dart` | `pubspec.yaml` |

For Bash, Elixir, Elm, Haskell, Julia, Lua, Objective-C, OCaml, Swift and Zig, use `--scip <file>` or register a `ScipIndexerSpec`. Without SCIP, recognized files still have persisted source snapshots.

For C/C++, Lore reads an existing `compile_commands.json` and never executes project build systems (`cmake`, `meson`, `make`).

## Rust library API

Use `cargo add --path /path/to/Lore/crates/lore` in your application. The default build has no MCP or async runtime dependency.

```rust
use lore::{Error, Index, Indexer, SearchOptions, SourceOptions, SymbolKind};

fn main() -> lore::Result<()> {
    let result = Indexer::precomputed("./my-project") // no subprocesses
        .scip_file("./my-project/index.scip")
        .on_progress(|event| eprintln!("{event}"))
        .run()?;
    let index = Index::open(result.db_path)?;
    let view = index.snapshot()?; // pin one generation
    for hit in view.search(SearchOptions::new("verify").kind(SymbolKind::Method))?.symbols {
        let source = view.source(SourceOptions::symbol(&hit.id).context_lines(2))?;
        println!("{}:{}\n{}", hit.file_path, hit.selection_line, source.content);
    }
    match view.resolve_symbol("verify") {
        Ok(symbol) => println!("{:?}", view.callers(&symbol)?.edges),
        Err(Error::Ambiguous { candidates, .. }) => println!("{candidates:?}"),
        Err(error) => return Err(error),
    }
    Ok(())
}
```

For an existing database start at `Index::open`. Share an `Index` across threads; move a `Snapshot` to one worker for a consistent multi-query request. Both support:

- `search("verify")`, `symbol(&id)`, `file("src/main.ts")` and `symbols_by_id(&ids)`. Direct lookups return `Option` for misses; bulk results preserve input order and duplicates. `resolve_symbol` accepts a name, `SymbolId` or `SymbolRef::Name { name, path, kind }` and reports missing or ambiguous matches as errors.
- `callers("verify")`, `callees("run")`, `shortest_path("run", "check")`, `call_tree("run")`. Customize with `trace(ShortestPath::new("run", "check").max_depth(8))` or `trace(CallTree::new("run").max_nodes(25).with_source(10))`.
- `relations(RelationsOptions::symbol("run").direction(Direction::Outgoing).limit(None))`, `relations(RelationsOptions::file("src/main.ts"))` and `source(SourceOptions::file("src/main.ts").lines(1..=20))`. Search, relations and trace caps default to bounded values. Pass `None` for unlimited results or depth; zero limits, depths, node counts or snippet lengths return `Error::Invalid`.
- `status`, `overview`, `list_files`, `list_file_imports`, `file_graph`, `inspect_symbol`, `inspect_file`, `community_graph` and `resolve_community`.

For larger analyses, stream owned batches on a **pinned snapshot** instead of issuing a query per record:

```rust
use lore::{EdgeFilter, EdgeKind, Snapshot};
use std::ops::ControlFlow;

fn calls(view: &Snapshot) -> lore::Result<()> {
    let filter = EdgeFilter { kinds: vec![EdgeKind::Call], ..Default::default() };
    view.scan_edges(filter, 512, |batch| {
        for edge in batch {
            println!("{} -> {}", edge.source_file, edge.target_name);
        }
        Ok(ControlFlow::Continue(())) // or Break(()) to stop early
    })
}
```

`scan_symbols` accepts a `SymbolFilter` and uses the same callback contract. For trusted builds, `Indexer::new(root)` enables live tools; `Indexer::precomputed(root)` never starts them. Pass a cloned `CancellationToken` to `.cancellation_token(...)` and call `cancel()` on another handle to request cancellation. `Progress` events carry typed counts. The lower-level `index_codebase(IndexOptions)` remains available. See [the external consumer](tests/consumer.rs) for custom tool registration and bulk lookup.

### Source ownership and dependencies

Pin a snapshot, choose groups, then ask which groups use which others. This
example uses [ts-demo](tests/fixtures/golden/ts-demo) with its precomputed
SCIP index. No database changes, reindexing or checkout are needed for analysis.

```rust
use lore::{DependencyOptions, EdgeKind, Endpoint, Partition, Scope};
use std::ops::ControlFlow;

fn analyze(view: &lore::Snapshot) -> lore::Result<()> {
    let groups = Partition::new()
        .group("app", Scope::new().file("src/main.ts"))
        .group("auth", Scope::new().lines("src/auth.ts", 1..=11))
        .group("format", Scope::new().lines("src/auth.ts", 13..=15));
    let resolved = view.resolve_partition(&groups)?;
    let calls = DependencyOptions::default().kinds([EdgeKind::Call]);
    let graph = resolved.dependency_graph(&calls)?;
    println!("{:?}", graph.dependency_order()); // format, auth, app
    println!("{:?}", graph.dependents_of("format")?); // app and auth
    println!("{:?}", graph.coverage().uncovered); // blank line 12
    resolved.scan_dependency_evidence(&calls, &Endpoint::group("auth")?,
        &Endpoint::group("format")?, 128, |batch| {
            for call in batch { println!("{}:{:?}", call.source_file, call.line); }
            Ok(ControlFlow::Continue(()))
        })?;

    // Move format into app. The main-file community owns all of main.ts.
    let moved = Partition::new()
        .group("app", Scope::new().community("c-dd7769298424c6f4")
            .lines("src/auth.ts", 13..=15))
        .group("auth", Scope::new().lines("src/auth.ts", 1..=11));
    let next = view.resolve_partition(&moved)?.dependency_graph(&calls)?;
    assert!(graph.cyclic_components().is_empty());
    assert_eq!(next.cyclic_components().len(), 1); // app <-> auth
    Ok(())
}
```

The first graph counts `app -> auth`, `auth -> format` (same file, line 9,
UTF-16 column 12) and one internal `app` call. Moving `format` into `auth`
instead makes the same-file call internal. For a layer check, look for an
edge from a lower layer to a forbidden upper layer and scan that pair for
the original sites. Check coverage before treating a missing edge as evidence
of independence. Scheduling, exceptions and cycle-breaking belong to the caller.

`validate_partition` collects structured diagnostics; `resolve_partition`
rejects conflicts, unknown selectors and cuts through top-level declarations.
Partial ownership is valid. Use `owner_of`, `owner_at`, `members` and `coverage`
to inspect it. For built-ins use `view.dependency_graph(&Projection::File, &calls)`
or project to symbols, file-local top-level declarations, directory depth,
units or community cuts. `resolve_scope`, `resolve_communities` and `declarations`
provide uncapped bulk reads. See [analysis semantics](docs/architecture.md#source-ownership-and-dependencies)
for boundaries, ordering, fingerprints and costs.

### Optional Tokio API

Enable `lore`'s `tokio` feature (`cargo add --path /path/to/Lore/crates/lore --features tokio`). Run these calls inside your application's Tokio runtime:

```rust
use lore::{Indexer, tokio::{AsyncIndex, index_codebase}};

async fn example() -> lore::Result<()> {
    // Skip this step to read an existing database. IndexOptions works too.
    let build = index_codebase(
        Indexer::precomputed("./my-project").scip_file("./my-project/index.scip")
    ).await?;
    let index = AsyncIndex::open(build.db_path).await?;
    let overview = index.overview(Default::default()).await?;
    let matches = index.search("verify").await?;
    let callers = index.with_snapshot(|view| {
        let symbol = view.resolve_symbol("JwtAuth::verify")?;
        view.callers(&symbol)
    }).await?;
    println!("{} files, {} matches, {} calls",
             overview.files, matches.symbols.len(), callers.edges.len());
    Ok(())
}
```

`with_snapshot` runs a **synchronous** closure on a blocking worker. Use any `Snapshot` operation, including scans. Capture owned inputs with `move` and return owned `Send + 'static` data. Each call pins one generation; separate calls may see different generations. Clones share four concurrent reads by default (`AsyncIndex::open_with_limit(path, n)` to change it). Opens and builds share four separate slots process-wide.

For explicit cancellation use `index.with_snapshot_cancellable(token.clone(), |view| ...)` or set the indexer's `.cancellation_token(token.clone())`, call `token.cancel()` and await the result. Dropping a future requests cancellation only for that job, not other users of the token. SQLite checks periodically. Blocking code, callbacks and file I/O can continue until they cooperate, holding their slot; publication cannot be undone. See [architecture](docs/architecture.md#optional-tokio-adapter) for details.

### Embedding MCP

Add `crates/lore-mcp` and Tokio to the host application. In an async function, pass an already-open index to either transport. `serve` also accepts caller-owned async streams.

```rust
let index = lore::Index::open(".lore/lore.db")?;
let http = lore_mcp::HttpServer::start(index.clone(), Default::default()).await?;
eprintln!("Listening at {}", http.url());
lore_mcp::serve_stdio(index).await?;
http.stop().await?;
```

## Node.js and TypeScript

Build the ESM package with Node.js 22+, stable Rust and a C compiler. From this checkout:

```sh
cd bindings/node
npm ci
npm run typecheck
npm test  # builds the addon, tests golden data and installs a packed consumer
npm pack
```

In your app, `npm install /path/to/jafreck-lore-0.13.0.tgz` using the tarball printed by `npm pack`. It contains JS, declarations and the native addon for the **build host**; match OS, architecture and libc. No npm release or cross-platform binary distribution is required for local use.

```ts
import { Index, indexCodebase } from '@jafreck/lore';

// Skip indexing if you already have a Lore database.
const { dbPath } = await indexCodebase({
  rootDir: './my-project', scipFiles: ['./my-project/index.scip'],
  runIndexers: false, onProgress: console.log,
});
using index = await Index.open(dbPath);
using view = await index.snapshot();
for (const hit of (await view.search({ query: 'verify', kind: 'method' })).symbols) {
  const source = await view.source({ symbolId: hit.id, contextLines: 2 });
  console.log(hit.filePath, hit.selectionLine, source.content);
}
```

`Index.open` and reads return promises. Each index read sees the latest generation; `snapshot()` pins one for related reads. Use TypeScript `using` or call `close()` in `finally`. `openLore(dbPath)` and `Index.openSync(dbPath)` return a blocking `LoreIndex` with the same query methods and a synchronous `snapshot()`.

On a pinned `ts-demo` snapshot:

```ts
const groups = [
  { id: 'app', scope: { files: ['src/main.ts'] } },
  { id: 'auth', scope: { ranges: [{ path: 'src/auth.ts', start: 1, end: 11 }] } },
  { id: 'format', scope: { ranges: [{ path: 'src/auth.ts', start: 13, end: 15 }] } },
] as const;
const request = { projection: { type: 'partition', groups }, kinds: ['call'], impact: 'format' } as const;
const graph = await view.dependencyGraph(request);
console.log(graph.impact, graph.cycles, graph.condensation.dependencyOrder);
const pair = { from: 'auth', to: 'format' };
const proof = await view.dependencyEvidence(request, pair);
await view.scanDependencyEvidence(request, pair, batch => console.log(batch), { batchSize: 128 });
```

`validatePartition` and `InvalidPartitionError.diagnostics` report conflicts.
`resolvePartition().groups` is a map in native order. `scanSymbols`, `scanEdges`
and `scanDependencyEvidence` accept batch visitors and an optional `signal`.
Async visitors are awaited before the next batch. Return `false` to stop.

Both support `status`, `overview`, `listFiles`, `listFileImports`, `fileGraph`, `search`, `inspectSymbol`, `inspectFile`, `relations`, `trace`, `source`, `communityGraph` and `resolveCommunity`, plus `symbol`, `symbolsById`, `resolveSymbol`, `file`, `callers`, `callees`, `shortestPath` and `callTree`. Select symbols by name, `{ name, path, kind }` or `{ id }`. Direct lookups use `null` for misses. Omit limits for defaults; `null` removes nullable caps. `LoreError.code` identifies failures, including `AmbiguousSymbolError.candidates` and `LoreIndexingError.failedUnits`.

`indexCodebase` runs live tools by default. **Use live tools only on trusted code.** Set `runIndexers: false` for zero subprocesses. Pass `signal: controller.signal` to request cooperative cancellation and await cleanup.

`onProgress` callbacks run in order, one at a time. `indexCodebase` waits for returned promises before settling. A thrown error or rejected promise stops further callbacks, requests cancellation and rejects `indexCodebase` with the original cause. Native indexing continues while callbacks run, so cancellation cannot undo publication. See [the adapter design](docs/architecture.md#node-api-adapter).

## Python

Build the local `jafreck-lore` wheel with CPython 3.10+, stable Rust and a C compiler. The `abi3` wheel is platform-specific and has no Python runtime dependencies. From this checkout on POSIX:

```sh
cd bindings/python
python3 -m venv .venv
. .venv/bin/activate
python -m pip install maturin==1.17.3
maturin build --release --locked --out dist
python -m pip install dist/*-cp310-abi3-*.whl
python -I -m unittest discover -s tests -v
```

```python
from pathlib import Path
from lore import Index, index_codebase

root = Path("my-project")
# Skip this step if you already have a database.
result = index_codebase(root, scip_files=[root / "index.scip"],
                        run_indexers=False, on_progress=lambda event: print(event.stage))
with Index.open(result.db_path) as index, index.snapshot() as view:
    for hit in view.search("verify", kind="method").symbols:
        print(hit.file_path, hit.selection_line, view.source(hit, context_lines=2).content)
    view.scan_symbols(lambda batch: print(len(batch)), batch_size=256)
```

`Index` reads the latest generation per call. A `Snapshot` pins one generation even after the index closes. Use `with` or call `close()` / `dispose()`. Both expose `status`, `overview`, `list_files`, `list_file_imports`, `file_graph`, `search`, `inspect_symbol`, `inspect_file`, `relations`, `trace`, `source`, `community_graph`, `resolve_community`, `symbol`, `symbols_by_id`, `resolve_symbol`, `file`, `callers`, `callees`, `shortest_path` and `call_tree`. Use `from_` for Python's reserved `from`. Pass a name, `{"name": ..., "path": ..., "kind": ...}`, `{"id": ...}` or a symbol record. Results are typed dataclasses. Missing lookups return `None`; omit limits for defaults or pass `None` for unbounded caps.

`scan_symbols` and `scan_edges` deliver ordered batches synchronously. Return `False` to stop. Don't reuse the same snapshot during a scan; use a separate handle for other queries. `LoreError.code` identifies failures, with `AmbiguousSymbolError.candidates` and `IndexingError.failed_units` for details.

```python
import lore

groups = (
    lore.Group("app", lore.Scope(files=("src/main.ts",))),
    lore.Group("auth", lore.Scope(ranges=(lore.SourceRange("src/auth.ts", 1, 11),))),
    lore.Group("format", lore.Scope(ranges=(lore.SourceRange("src/auth.ts", 13, 15),))),
)
request = lore.DependencyRequest(lore.Projection("partition", groups=groups),
                                 kinds=("call",), impact="format")
with index.snapshot() as view:
    graph = view.dependency_graph(request)
    print(graph.impact, graph.cycles, graph.condensation.dependency_order)
    proof = view.dependency_evidence(request, from_="auth", to="format")
    view.scan_dependency_evidence(request, print, from_="auth", to="format")
```

Use `validate_partition` or inspect `InvalidPartitionError.diagnostics`.
Both bindings default to 256 items for a single evidence response; check
`truncated` or scan for all occurrences. Reuse the same request and snapshot.

**Live indexing is the default; use it only on trusted code.** `run_indexers=False` guarantees zero subprocesses. Pass `cancel=token` with a `lore.CancellationToken()` and call `token.cancel()` to request cooperative cancellation. Progress callbacks run synchronously; exceptions request cancellation and propagate. Publication cannot be undone. Native work releases the GIL. For asyncio use `await asyncio.to_thread(index.search, "verify", limit=5)` or offload `index_codebase` similarly. Cancelling the await alone doesn't stop a worker. See [adapter details](docs/architecture.md#python-adapter).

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
      "command": "lore",
      "args": ["mcp", "--db", "/path/to/lore.db"]
    }
  }
}
```

For Streamable HTTP (`127.0.0.1`), run:

```bash
lore mcp --db /path/to/lore.db --http --port 4321
```

Connect the client to `http://127.0.0.1:4321/mcp`. HTTP defaults to a 4 MiB request limit, 32 sessions and a 30-minute idle timeout.

## Build & test

```bash
cargo build --workspace --locked
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
bash scripts/package-smoke.sh
```

## License

MIT — see [LICENSE](LICENSE).
