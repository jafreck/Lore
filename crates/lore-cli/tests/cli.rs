use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};
use tempfile::tempdir_in;

fn run(root: &Path, args: &[&str], exit: i32) -> Output {
    let output = Command::new(env!("CARGO_BIN_EXE_lore"))
        .current_dir(root)
        .args(args)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(exit), "{args:?}: {output:?}");
    output
}

fn data(root: &Path, args: &[&str], exit: i32) -> Value {
    let output = run(root, args, exit);
    assert!(output.stderr.is_empty(), "{output:?}");
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn compiled_commands_defaults_flags_and_exit_codes() {
    let dir = tempdir_in(".").unwrap();
    let root = dir.path();
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/golden/ts-demo");
    let scip = fixture.join("index.scip");
    let fixture = fixture.to_str().unwrap();
    let scip = scip.to_str().unwrap();
    let built = data(
        root,
        &[
            "index",
            fixture,
            "--scip",
            scip,
            "--no-run-indexers",
            "--strict",
            "--db",
            ".lore/lore.db",
            "--language",
            "typescript,go",
            "--include",
            "src/**",
            "--concurrency",
            "2",
            "--timeout",
            "500",
            "--json",
        ],
        0,
    );
    assert_eq!(built["scipIndexedFiles"], 2);
    let status = data(root, &["status", "--json"], 0);
    assert_eq!(status["files"], 2);
    assert_eq!(status["symbols"], built["symbols"]);
    let overview = data(
        root,
        &[
            "overview",
            "--json",
            "--max-hubs",
            "1",
            "--directory-depth",
            "1",
        ],
        0,
    );
    assert_eq!(overview["hubs"].as_array().unwrap().len(), 1);
    let search = data(
        root,
        &[
            "search",
            "validateFormat",
            "--kind",
            "function",
            "--exported-only",
            "--json",
        ],
        0,
    );
    let hit = &search["symbols"][0];
    assert_eq!(hit["name"], "validateFormat");
    assert!(hit["scipId"].is_string());
    let no_hits = data(root, &["search", "run", "--kind", "module", "--json"], 0);
    assert_eq!(no_hits, json!({"symbols": [], "files": []}));
    let filtered = data(
        root,
        &[
            "search", "auth", "--target", "both", "--kind", "module", "--json",
        ],
        0,
    );
    assert_eq!(filtered["symbols"], json!([]));
    assert_eq!(filtered["files"][0]["path"], "src/auth.ts");
    let missing = data(root, &["inspect", "run", "--kind", "module", "--json"], 1);
    assert_eq!(missing["error"], "SYMBOL_NOT_FOUND");
    assert_eq!(
        missing["message"],
        "No symbol found matching \"run\" (kind: module)"
    );
    let unfiltered = data(root, &["inspect", "run", "--kind", "", "--json"], 0);
    assert_eq!(unfiltered["symbol"]["name"], "run");
    let inspection = data(
        root,
        &[
            "inspect",
            "--symbol-id",
            hit["id"].as_str().unwrap(),
            "--kind",
            "module",
            "--include-source",
            "--max-preview",
            "0",
            "--json",
        ],
        0,
    );
    assert_eq!(inspection["preview"]["callers"], json!([]));
    assert!(
        inspection["source"]["content"]
            .as_str()
            .unwrap()
            .contains("function validateFormat")
    );
    let file = data(root, &["inspect", "src/main.ts", "--json"], 0);
    assert_eq!(file["file"]["path"], "src/main.ts");
    let relations = data(
        root,
        &[
            "relations",
            "--path",
            "src/main.ts",
            "--kind",
            "module",
            "--direction",
            "outgoing",
            "--kinds",
            "call, import",
            "--json",
        ],
        0,
    );
    assert_eq!(
        relations["anchor"],
        json!({"type":"file","path":"src/main.ts"})
    );
    let trace = data(
        root,
        &[
            "trace",
            "--from-name",
            "run",
            "--to-name",
            "validateFormat",
            "--json",
        ],
        0,
    );
    assert_eq!(trace["steps"].as_array().unwrap().len(), 4);
    let graph = data(root, &["communities", "--max-edges", "0", "--json"], 0);
    let id = graph["nodes"][0]["id"].as_str().unwrap();
    let community = data(
        root,
        &["inspect", "--community-id", id, "--no-symbols", "--json"],
        0,
    );
    assert_eq!(community["id"], id);
    assert_eq!(community["symbols"], json!([]));
    let source = run(
        root,
        &[
            "source",
            "--path",
            "src/main.ts",
            "--start-line",
            "4",
            "--end-line",
            "4",
        ],
        0,
    );
    assert!(
        String::from_utf8(source.stdout)
            .unwrap()
            .contains("4 |   return auth.verify(token);")
    );

    let ambiguous = data(root, &["inspect", "verify", "--json"], 1);
    assert_eq!(ambiguous["ambiguous"], true);
    assert_eq!(
        ambiguous["candidates"][1]["qualifiedName"],
        "JwtAuth.verify"
    );
    let missing = data(root, &["trace", "--json"], 1);
    assert_eq!(
        missing,
        json!({"error":"SYMBOL_NOT_FOUND","message":"Provide --from-id or --from-name to lore trace."})
    );
    let missing = data(root, &["source", "--path", "missing.ts", "--json"], 1);
    assert_eq!(missing["error"], "FILE_NOT_FOUND");
}

#[test]
fn progress_help_and_invalid_arguments() {
    let dir = tempdir_in(".").unwrap();
    let root = dir.path();
    fs::write(root.join("one.rs"), "fn one() {}").unwrap();
    fs::write(root.join("two.rs"), "fn two() {}").unwrap();
    let help = run(root, &["search", "--help"], 0);
    assert!(
        String::from_utf8(help.stdout)
            .unwrap()
            .contains("--exported-only")
    );
    let version = run(root, &["-v"], 0);
    assert_eq!(
        String::from_utf8(version.stdout).unwrap().trim(),
        env!("CARGO_PKG_VERSION")
    );
    let list = run(root, &["install-scip", "--list"], 0);
    assert!(String::from_utf8(list.stdout).unwrap().contains("scip-go"));
    let result = run(
        root,
        &["index", "--no-run-indexers", "--exclude", "two.rs"],
        0,
    );
    assert!(
        String::from_utf8(result.stderr)
            .unwrap()
            .contains("lore: Discovered 1 file")
    );
    let summary = String::from_utf8(result.stdout).unwrap();
    assert!(summary.starts_with("Indexed "));
    assert!(!summary.contains("Discovered"));
    assert_eq!(data(root, &["status", "--json"], 0)["files"], 1);
    for args in [
        &["mcp", "--port", "0"][..],
        &["mcp", "--http", "--port", "65536"],
        &["index", "--root", ".", "."],
        &["index", "--concurrency", "0"],
        &["search", "x", "--target", "unknown"],
        &["overview", "--directory-depth", "6"],
        &["inspect", "--name", "a", "--community-id", "c-b"],
        &["relations", "--kinds", "call,"],
    ] {
        assert!(!run(root, args, 1).stderr.is_empty());
    }
}

#[test]
fn mcp_never_silently_rebuilds_an_existing_database() {
    let dir = tempdir_in(".").unwrap();
    let root = dir.path();
    let db = root.join("wrong.db");
    let missing = run(root, &["mcp", "--db", "wrong.db"], 1);
    assert!(
        String::from_utf8(missing.stderr)
            .unwrap()
            .contains("--root")
    );
    assert!(!db.exists());
    fs::write(&db, "not a Lore database").unwrap();
    let rejected = run(
        root,
        &[
            "mcp",
            "--db",
            "wrong.db",
            "--root",
            ".",
            "--no-run-indexers",
        ],
        1,
    );
    assert!(rejected.stdout.is_empty());
    assert!(
        String::from_utf8(rejected.stderr)
            .unwrap()
            .contains("lore index")
    );
    assert_eq!(fs::read_to_string(db).unwrap(), "not a Lore database");
}

#[cfg(unix)]
#[tokio::test]
async fn signals_cancel_real_indexing_and_mcp_bootstrap() {
    use std::{os::unix::fs::PermissionsExt, process::Stdio, time::Duration};
    use tokio::time::{sleep, timeout};

    let dir = tempdir_in(".").unwrap();
    let home = dir.path().canonicalize().unwrap();
    let root = home.join("project");
    fs::create_dir(&root).unwrap();
    fs::write(root.join("main.ts"), "export const value = 1;").unwrap();
    fs::write(root.join("tsconfig.json"), "{}").unwrap();
    let indexer = home.join(".lore/bin/scip-typescript");
    fs::create_dir_all(indexer.parent().unwrap()).unwrap();
    fs::write(&indexer, "#!/bin/sh\n: > ready\nexec sleep 15\n").unwrap();
    fs::set_permissions(&indexer, fs::Permissions::from_mode(0o755)).unwrap();
    for (command, signal, exit) in [("index", libc::SIGINT, 130), ("mcp", libc::SIGTERM, 143)] {
        let child = tokio::process::Command::new(env!("CARGO_BIN_EXE_lore"))
            .args([command, "--root", ".", "--timeout", "20000"])
            .current_dir(&root)
            .env("HOME", &home)
            .env("TMPDIR", &home)
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let ready = root.join("ready");
        timeout(Duration::from_secs(5), async {
            while !ready.exists() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        fs::remove_file(ready).unwrap();
        // SAFETY: the PID belongs to our unreaped child.
        assert_eq!(unsafe { libc::kill(child.id().unwrap() as i32, signal) }, 0);
        let result = timeout(Duration::from_secs(5), child.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.status.code(), Some(exit), "{result:?}");
        assert!(
            String::from_utf8(result.stderr)
                .unwrap()
                .contains("Cancelled by SIG")
        );
        assert!(!root.join(".lore/lore.db").exists());
    }
}

#[cfg(unix)]
#[test]
fn custom_index_candidates_match_the_rust_consumer() -> lore::Result<()> {
    use lore::{Error, Index, IndexOptions, ScipIndexerSpec, SymbolRef, index_codebase};

    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/golden/ts-demo");
    let dir = tempdir_in(".")?;
    let root = dir.path().canonicalize()?;
    let mut options = IndexOptions::new(&fixture);
    options.db_path = Some(root.join(".lore/lore.db"));
    options.strict = true;
    // Stand in for a custom fixed-output compiler with a real golden SCIP file.
    options.indexers.push(ScipIndexerSpec {
        id: "custom-ts".into(),
        languages: vec!["typescript".into()],
        command: "/bin/cp".into(),
        args: vec![
            fixture.join("index.scip").display().to_string(),
            "index.scip".into(),
        ],
        cwd: Some(root.clone()),
        ..Default::default()
    });
    let built = index_codebase(options)?;
    assert_eq!(built.units[0].indexer.as_deref(), Some("custom-ts"));
    let index = Index::open(built.db_path)?;
    let Err(Error::Ambiguous { candidates, .. }) =
        index.inspect_symbol(SymbolRef::named("verify"), Default::default())
    else {
        panic!("expected ambiguous symbol");
    };
    let cli = data(&root, &["source", "--name", "verify", "--json"], 1);
    assert_eq!(cli["candidates"], json!(candidates));
    Ok(())
}
