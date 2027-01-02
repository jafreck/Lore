#!/usr/bin/env bash
set -euo pipefail

root=$(pwd)
work=$(mktemp -d)
cleanup() {
    rm -f "$work"/{consumer.db,offline.db,reply.json} "$work/consumer"/{Cargo.lock,Cargo.toml,src/main.rs}
    rmdir "$work/consumer/src" "$work/consumer" "$work"
}
trap cleanup EXIT
cargo package --workspace --locked "$@"
cargo new --quiet --vcs none --name consumer "$work/consumer"
cp tests/consumer.rs "$work/consumer/src/main.rs"
manifest="$work/consumer/Cargo.toml"
version=$(cargo pkgid -p lore | sed 's/.*[#@]//')
cargo add --quiet --manifest-path "$manifest" --path "$root/target/package/lore-$version"
fixture="$root/tests/fixtures/golden/ts-demo"
cargo run --quiet --manifest-path "$manifest" --target-dir "$root/target" -- "$fixture" "$work/consumer.db"

cargo build --locked -p lore-cli
cli="$root/target/debug/lore"
PATH="$work" "$cli" index "$fixture" --db "$work/offline.db" --strict --no-run-indexers --scip "$fixture/index.scip"
PATH="$work" "$cli" search JwtAuth --db "$work/offline.db" --json > "$work/reply.json"
grep -q '"JwtAuth"' "$work/reply.json"
PATH="$work" "$cli" mcp --db "$work/offline.db" > "$work/reply.json" <<'JSON'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"lore_search","arguments":{"query":"JwtAuth"}}}
JSON
grep -q 'JwtAuth' "$work/reply.json"
