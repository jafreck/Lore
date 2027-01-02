# Working on Lore

Use stable Rust 1.100 or newer and a C compiler for bundled SQLite. Run from
the workspace root:

```sh
cargo build --locked --workspace
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
bash scripts/package-smoke.sh --allow-dirty
```

`crates/lore` owns discovery, external tools, SCIP ingestion, atomic storage
and all queries. Keep its public API synchronous and free of SQLite, protobuf
and transport types. `crates/lore-cli` and `crates/lore-mcp` are adapters.
Keep README and docs/architecture.md synchronized with public changes.

- Stable symbol IDs are the first 20 lowercase hex digits of SHA-256 over the
  exact SCIP string. Use repo-relative POSIX paths and 1-based UTF-16 columns.
- Keep unresolved edges. Determine external status at read time, not on insert.
- Publish only closed, finalized generations. Query and MCP handlers never
  install, index or write. Pin one snapshot per request.
- Never run build systems for C/C++ or select target `node_modules/.bin`.
  `--no-run-indexers` means zero subprocesses. Run live tools only on trusted code.

The default suite uses checked-in real SCIP files in `tests/fixtures/golden`.
Do not replace these with generated lookalikes. Run opt-in tests as follows:

```sh
LORE_SCIP_LANGUAGES=rust cargo test -p lore --test golden installed_indexers -- --ignored
LORE_CORPUS_REPOS=once_cell cargo test -p lore --test golden pinned_repository -- --ignored
```

The second command expects a checkout at `.integration-repos/once_cell` at
the exact revision in `tests/corpus/repos.json`. Play Framework also needs
full Git history and tags for sbt-dynver. The live workflows supply
the external tools, pinned checkouts and preparation steps. Run the stress
tier separately before cutover. Keep platform exclusions explicit.
