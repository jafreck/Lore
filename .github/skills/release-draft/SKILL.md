---
name: release-draft
description: Prepare a native Lore release PR, changelog and GitHub release assets.
---

# Draft a Lore release

1. Compare the latest published tag with `origin/main`. Summarize user-facing changes, compatibility and reindex requirements. Refresh README and architecture docs.
2. Branch from `origin/main` as `release/vX.Y.Z`. Update `[workspace.package].version` and the matching path dependency versions in the adapter manifests. Run `cargo check --workspace` and review `Cargo.lock` for unrelated changes.
3. Run `cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked`, and `bash scripts/package-smoke.sh --allow-dirty`.
4. Open the release PR. Require all offline platforms, live toolchains, and standard corpus gates. Exercise the stress tier through `corpus-matrix.yml` before cutover and record any upstream exclusions.
5. Only after explicit approval, merge and publish a GitHub release tagged `vX.Y.Z` at the merge commit. The release workflow verifies and attaches native host archives and Cargo packages. Check the uploaded artifacts. This does not publish to a package registry.
