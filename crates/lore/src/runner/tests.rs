use super::*;
#[cfg(unix)]
use std::{env, time::Duration};

fn unit(relative: &str, languages: &[&str]) -> UnitRecord {
    UnitRecord {
        id: format!("{}:{relative}", languages[0]),
        root_path: relative.into(),
        ecosystem: languages[0].into(),
        languages: languages.iter().copied().map(String::from).collect(),
        status: UnitStatus::Unindexed,
        manifest_path: None,
        manifest_hash: None,
        indexer: None,
        error: None,
    }
}

fn indexer(command: &Path, language: &str, args: &[&str]) -> ScipIndexerSpec {
    ScipIndexerSpec {
        command: command.to_string_lossy().into_owned(),
        id: format!("fake-{language}"),
        languages: vec![language.into()],
        args: args.iter().copied().map(String::from).collect(),
        ..Default::default()
    }
}

#[cfg(unix)]
fn script(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, format!("#!/bin/sh\nset -eu\n{body}\n")).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn last_override_by_id_wins_without_dropping_sibling_languages() {
    let first = indexer(Path::new("first"), "scala", &[]);
    let mut second = first.clone();
    second.command = "second".into();
    let registry = build_indexer_registry(&[first, second]);
    let selected = registry::select(&["java".into(), "kotlin".into(), "scala".into()], &registry);
    assert_eq!(
        selected
            .iter()
            .map(|s| s.command.as_str())
            .collect::<Vec<_>>(),
        ["scip-java", "second"]
    );
}

#[cfg(unix)]
#[test]
fn managed_installs_are_discoverable_and_idempotent() {
    // Isolate HOME and PATH in a subprocess, not in the parallel test runner.
    const FIXTURE: &str = "LORE_TEST_MANAGED_HOME";
    if let Some(home) = env::var_os(FIXTURE) {
        let home = PathBuf::from(home);
        for tool in ["npm", "dotnet", "cs", "dart"] {
            assert_eq!(resolve_executable(tool).unwrap(), home.join(tool));
        }
        let filter = ["javascript", "python", "csharp", "scala", "dart"].map(String::from);
        for already in [false, true] {
            let results = install_scip_indexers(&filter);
            assert_eq!(results.len(), 5);
            for result in results {
                assert!(result.installed, "{result:?}");
                assert_eq!(result.already_available, already);
                assert!(result.path.unwrap().starts_with(&home));
            }
        }
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().canonicalize().unwrap();
    fs::create_dir(home.join("work")).unwrap();
    for command in ["cp", "mkdir"] {
        std::os::unix::fs::symlink(Path::new("/bin").join(command), home.join(command)).unwrap();
    }
    script(
        &home.join("npm"),
        r#"
        test "$1 $2 $4 $5" = "install --prefix --no-audit --no-fund"
        mkdir -p "$3/node_modules/.bin"
        cp "$0" "$3/node_modules/.bin/${6##*/}"
    "#,
    );
    script(
        &home.join("dotnet"),
        r#"
        test "$1 $2 $3" = "tool install --tool-path"
        cp "$0" "$4/$5"
    "#,
    );
    script(
        &home.join("cs"),
        r#"
        test "$1 $2 $3" = "bootstrap -f -o"
        test "$5 $6 $7" = "org.scip-code:scip-java:latest.release --main org.scip_code.scip_java.ScipJava"
        cp "$0" "$4"
    "#,
    );
    script(
        &home.join("dart"),
        r#"
        test "$*" = "pub global activate scip_dart"
        mkdir -p "$HOME/.pub-cache/bin"
        cp "$0" "$HOME/.pub-cache/bin/$4"
    "#,
    );
    let status = Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            "runner::tests::managed_installs_are_discoverable_and_idempotent",
        ])
        .current_dir(home.join("work"))
        .env(FIXTURE, &home)
        .env("HOME", &home)
        .env("PATH", &home)
        .status()
        .unwrap();
    assert!(status.success());
    assert!(home.join(".lore/bin/scip-java").is_file());
}

#[test]
fn disabled_never_runs_even_executable_overrides_and_precomputed_is_first() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let command = root.join(if cfg!(windows) {
        "with spaces.cmd"
    } else {
        "with spaces"
    });
    #[cfg(unix)]
    script(&command, "touch sentinel\n: > \"$1\"");
    #[cfg(windows)]
    fs::write(
        &command,
        "@echo off\r\ntype nul >sentinel\r\ntype nul >\"%~1\"\r\n",
    )
    .unwrap();
    let mut options = IndexOptions::new(&root);
    options
        .indexers
        .push(indexer(&command, "zig", &["{output}"]));
    let mut units = [unit(".", &["zig"]), unit(".", &["elm"])];
    options.run_indexers = false;
    assert!(collect(&root, &mut units, &options).unwrap().is_empty());
    assert_eq!(units[0].status, UnitStatus::Skipped);
    let archive = root.join("saved.scip");
    fs::write(&archive, b"\x0a\x00").unwrap();
    options.scip_files.push(archive);
    assert_eq!(collect(&root, &mut units, &options).unwrap().len(), 1);
    assert_eq!(units[0].indexer.as_deref(), Some("precomputed"));
    assert_eq!(units[0].status, UnitStatus::Unindexed);
    assert!(!root.join("sentinel").exists());

    options.run_indexers = true;
    let inputs = collect(&root, &mut units, &options).unwrap();
    assert!(root.join("sentinel").exists());
    assert_eq!(units[0].status, UnitStatus::Indexed, "{:?}", units[0].error);
    assert_eq!(units[1].indexer.as_deref(), Some("precomputed"));
    assert_eq!(inputs.len(), 2);
    assert!(inputs[0].unit_id.is_none());
    assert_eq!(inputs[1].unit_id.as_ref(), Some(&units[0].id));
}

#[cfg(unix)]
#[test]
fn ordered_parallel_collection_and_partial_failures() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let driver = root.join("driver");
    script(
        &driver,
        r#"
        test "$CUSTOM" = value
        test "$3" = --infer-tsconfig
        if [ "$1" = slow ]; then
            while [ ! -f fast ]; do sleep 0.02; done
        else
            touch fast
        fi
        : > "$2"
    "#,
    );
    let mut ts = indexer(
        Path::new("driver"),
        "typescript",
        &["{projectName}", "{output}"],
    );
    ts.infer_tsconfig = true;
    ts.cwd = Some("tools".into());
    ts.env.insert("CUSTOM".into(), "value".into());
    ts.env
        .insert("PATH".into(), format!("{}:/bin:/usr/bin", root.display()));
    let js = indexer(
        Path::new("/bin/sh"),
        "javascript",
        &["-c", "echo failed >&2; exit 42", "{output}"],
    );
    for path in ["tools", "slow", "fast"] {
        fs::create_dir(root.join(path)).unwrap();
    }
    let mut options = IndexOptions::new(&root);
    options.indexers = vec![ts, js];
    options.concurrency = 2;
    options.timeout = Duration::from_secs(5);
    let mut units = [
        unit("slow", &["javascript", "typescript"]),
        unit("fast", &["typescript"]),
    ];
    let got = collect(&root, &mut units, &options).unwrap();
    assert_eq!(units[0].status, UnitStatus::Failed);
    assert!(units[0].error.as_deref().unwrap().contains("failed"));
    assert_eq!(
        units[0].indexer.as_deref(),
        Some("fake-javascript, fake-typescript")
    );
    assert_eq!(units[1].status, UnitStatus::Indexed);
    assert_eq!(got.len(), 2);
    for (input, unit) in got.iter().zip(units.iter()) {
        assert_eq!(input.unit_id.as_ref(), Some(&unit.id));
    }
}

#[cfg(unix)]
#[test]
fn never_selects_project_node_shims_or_generates_compilation_database() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let shims = root.join("node_modules/.bin");
    fs::create_dir_all(&shims).unwrap();
    script(&shims.join("sentinel-indexer"), "touch sentinel");
    for tool in ["make", "meson", "cmake"] {
        script(&root.join(tool), "touch sentinel");
    }
    let mut tool = indexer(
        Path::new("sentinel-indexer"),
        "c",
        &["{compdb}", "{output}"],
    );
    tool.requires_compdb = true;
    tool.env.insert(
        "PATH".into(),
        format!("{}:{}:/bin", shims.display(), root.display()),
    );
    let mut options = IndexOptions::new(&root);
    options.indexers.push(tool);
    let mut units = [unit(".", &["c"])];
    collect(&root, &mut units, &options).unwrap();
    assert_eq!(units[0].status, UnitStatus::Skipped);
    assert!(
        units[0]
            .error
            .as_deref()
            .unwrap()
            .contains("not found on PATH")
    );
    let command = root.join("driver");
    script(&command, "test -f \"$1\"\n: > \"$2\"");
    options.indexers[0].command = command.to_string_lossy().into_owned();
    collect(&root, &mut units, &options).unwrap();
    assert!(
        units[0]
            .error
            .as_deref()
            .unwrap()
            .contains("compile_commands.json not found")
    );
    assert!(!root.join("sentinel").exists());
    fs::create_dir(root.join("build")).unwrap();
    fs::write(root.join("build/compile_commands.json"), "[]").unwrap();
    assert_eq!(collect(&root, &mut units, &options).unwrap().len(), 1);
    assert_eq!(units[0].status, UnitStatus::Indexed);
    options.indexers[0].command = root.join("make").to_string_lossy().into_owned();
    collect(&root, &mut units, &options).unwrap();
    assert_eq!(units[0].status, UnitStatus::Skipped);
    assert!(!root.join("sentinel").exists());
}

#[cfg(unix)]
#[test]
fn fixed_output_preserves_original_even_when_no_new_file_was_written() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let mut options = IndexOptions::new(&root);
    let mut units = [unit(".", &["php"])];
    let output = root.join("index.scip");
    fs::write(root.join("original"), b"preexisting").unwrap();
    std::os::unix::fs::symlink("original", &output).unwrap();
    for (cmd, expected) in [
        ("test ! -e index.scip; : > index.scip", 1),
        ("true", 0),
        (": > index.scip; exit 1", 0),
    ] {
        options.indexers = vec![indexer(Path::new("/bin/sh"), "php", &["-c", cmd])];
        let inputs = collect(&root, &mut units, &options).unwrap();
        assert_eq!(inputs.len(), expected);
        assert_eq!(units[0].status == UnitStatus::Failed, expected == 0);
        assert!(output.is_symlink());
        assert_eq!(fs::read(&output).unwrap(), b"preexisting");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    }
}

#[cfg(unix)]
#[test]
fn cancellation_and_timeout_stop_descendants_and_restore_output() {
    use std::sync::atomic::Ordering;
    for cancel in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let mut units = [unit(".", &["php"])];
        let mut options = IndexOptions::new(&root);
        options.timeout = Duration::from_millis(if cancel { 5000 } else { 250 });
        let output = root.join("index.scip");
        fs::write(&output, "original").unwrap();
        options.indexers = vec![indexer(
            Path::new("/bin/sh"),
            "php",
            &[
                "-c",
                ": > index.scip; (sleep 0.6; touch leaked) & touch started; wait",
            ],
        )];
        thread::scope(|scope| {
            if cancel {
                scope.spawn(|| {
                    for _ in 0..300 {
                        if root.join("started").exists() {
                            break;
                        }
                        thread::sleep(Duration::from_millis(10));
                    }
                    options.cancel.store(true, Ordering::Relaxed);
                });
            }
            let result = collect(&root, &mut units, &options);
            if cancel {
                assert!(matches!(result, Err(Error::Cancelled)));
            } else {
                assert!(result.unwrap().is_empty());
                assert_eq!(units[0].status, UnitStatus::Failed);
                assert!(units[0].error.as_deref().unwrap().contains("timed out"));
            }
        });
        assert!(root.join("started").exists());
        assert_eq!(fs::read_to_string(output).unwrap(), "original");
        thread::sleep(Duration::from_millis(650));
        assert!(!root.join("leaked").exists());
        assert_eq!(fs::read_dir(root).unwrap().count(), 2);
    }
}
