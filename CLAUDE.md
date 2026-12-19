# CLAUDE.md

## Project

Lore is a pre-release code-intelligence service. It stores recognized source
snapshots and SCIP/LSP-derived facts in SQLite, computes deterministic symbol
complexity metrics and export visibility, optionally ingests Git history and
vector embeddings, and serves effective index state through 13 MCP tools over
stdio or Streamable HTTP. Structural extraction uses SCIP and LSP only (no
documentation corpus or dependency crawler).

## Architecture invariants

- Active stage order: `ScipIndexerStage` → `FileDiscoveryStage` →
  `LspExtractionStage` → `ImportResolutionStage` →
  [`LspEnrichmentStage` + `git-history`] → `symbol-resolution` →
  `ReverseDepsStage` → `MetricsStage` → `EmbeddingStage` → `FtsRefreshStage`.
- Baseline validation and generation promotion run in `IndexRunCoordinator`
  after the stage pipeline; promotion is not an active pipeline stage.
- SCIP is the primary baseline structural source and does not run for overlay
  updates. LSP extracts changed-file overlays and runs bounded baseline
  supplementation for non-SCIP-sourced files plus SCIP-sourced C/C++ files with
  zero symbols or repairable spans (`supplementation.maxFiles` and
  `fileConcurrency`; `strict: true` fails instead of truncating).
- Schema v1 uses branch-scoped promoted generations, dirty-file selectors,
  `project_units`, persistent `effective_*` views, and connection-local staging
  views. Keep candidate generations hidden until validation succeeds.
- Public query paths read effective state. When overlays replace targets,
  reconcile stored file IDs and requeue symbol targets before resolution.
- `IndexService` and `FileDiscoveryStage` canonicalize symlinked roots; MCP
  tools normalize repo-relative and absolute paths through
  `src/server/path-resolution.ts` using `index_runs.root_dir`.
- `createLoreMcpServer()` and `LoreHttpServer` open read-only SQLite
  connections, enforce schema compatibility via `assertLoreSchemaCompatible()`,
  and never start writers or LSP servers.
- Repository `.lore.config` values are requests, never execution authority.
  Host grants must remain separate and explicit.

## Change policy

Lore may make clean breaking changes before 1.0. Remove dead implementations
instead of maintaining parallel APIs, and prefer the smallest complete design.

Lore uses a single alpha SQLite schema (`CURRENT_LORE_SCHEMA_VERSION = 1`).
Both schema markers (`lore_meta.schema_version` and `user_version`) must be
present and agree, and both writable and read-only opens reject incompatible
non-empty databases rather than maintaining legacy migration paths. Any schema
change must update DDL, capability inspection, and tests together.

Keep documentation as a current-state snapshot without development history.
Update `README.md`, `docs/architecture.md`, `docs/execution-trust.md`, and
`tests/documentation-contract.test.ts` when public commands, options, pipeline
stages, schema contracts, trust boundaries, or MCP tools change.

## Toolchain

Always use **Node.js 22**. Before `node`, `npx`, `npm`, or `vitest`, run
`nvm use 22`. The package requires native `better-sqlite3` and `sqlite-vec`
dependencies.

Build before running the CLI, and run compiled JavaScript rather than `tsx`:

```sh
npm run build
node dist/cli.js <command>
```

Run focused tests with:

```sh
npx vitest run <test-path>
```

Before finishing a change, run `npm run build`, `npm run typecheck`, and
`npm test` on Node 22. When modifying LSP behavior, also run
`LORE_RUN_LSP_SMOKE=1 npm run test:lsp-smoke`.
