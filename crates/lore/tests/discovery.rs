use lore::{Index, IndexOptions, index_codebase};
use std::{fs, path::Path};

fn write(root: &Path, files: &[(&str, &str)]) {
    for (name, text) in files {
        let path = root.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
}

#[test]
fn unit_and_overview_ties_use_the_same_unicode_order() -> lore::Result<()> {
    let root = tempfile::tempdir()?;
    write(
        root.path(),
        &[
            ("Zulu/go.mod", ""),
            ("Zulu/z.go", ""),
            ("éclair/go.mod", ""),
            ("éclair/e.go", ""),
            ("apple/go.mod", ""),
            ("apple/a.go", ""),
        ],
    );
    let mut opts = IndexOptions::new(root.path());
    opts.run_indexers = false;
    let result = index_codebase(opts)?;
    let expected = ["apple", "éclair", "Zulu"];
    assert_eq!(
        result
            .units
            .iter()
            .map(|u| u.root_path.as_str())
            .collect::<Vec<_>>(),
        expected
    );
    let view = Index::open(result.db_path)?.overview(Default::default())?;
    assert_eq!(
        view.directories
            .iter()
            .map(|d| d.directory.as_str())
            .collect::<Vec<_>>(),
        expected
    );
    Ok(())
}

#[test]
fn nested_rules_are_shared_by_disk_and_embedded_sources() -> lore::Result<()> {
    use protobuf::Message;
    let root = tempfile::tempdir()?;
    write(
        root.path(),
        &[
            (".gitignore", "*.gen.ts\n!keep.gen.ts\n/root.ts\n"),
            ("root.ts", ""),
            ("src/root.ts", "x\n"),
            ("src/.gitignore", "inner.ts\n"),
            ("src/ignore.gen.ts", ""),
            ("src/keep.gen.ts", "x"),
            ("src/too_big.ts", "123456"),
            ("src/binary.ts", "\0"),
            ("src/generated/file.ts", ""),
            ("src/other.py", ""),
            ("src/node_modules/a.ts", ""),
            ("other/index.ts", ""),
        ],
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("root.ts", root.path().join("src/alias.ts"))?;
        std::os::unix::fs::symlink("../", root.path().join("src/cycle"))?;
    }
    let mut options = IndexOptions::new(root.path());
    options.include = vec!["./src/".into()];
    options.exclude = vec!["**/generated/**".into()];
    options.max_file_bytes = 5;
    options.languages = vec![" TypeScript ".into()];
    options.run_indexers = false;
    let mut input = scip::types::Index::new();
    for path in [
        "src/missing.ts",
        "src/inner.ts",
        "src/skip.gen.ts",
        "src/generated/new.ts",
        "src/other.py",
        "other/out.ts",
        "src/.lore/x.ts",
    ] {
        input.documents.push(scip::types::Document {
            relative_path: path.into(),
            text: "abc".into(),
            ..Default::default()
        });
    }
    let file = root.path().join("index.scip");
    fs::write(&file, input.write_to_bytes().unwrap())?;
    options.scip_files.push(file);
    let db = Index::open(index_codebase(options)?.db_path)?;
    let files = db.list_files(Default::default())?;
    assert_eq!(
        files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(),
        ["src/keep.gen.ts", "src/missing.ts", "src/root.ts"]
    );
    assert!(files[1].scip_indexed);
    assert_eq!(files[2].line_count, 1);
    Ok(())
}

#[test]
fn outer_workspaces_override_nearest_manifests_and_share_headers() -> lore::Result<()> {
    let root = tempfile::tempdir()?;
    write(
        root.path(),
        &[
            ("rust/Cargo.toml", "[workspace.package]\n"),
            ("rust/a/Cargo.toml", "[package]"),
            ("rust/a/lib.rs", ""),
            ("j/pom.xml", "<modules></modules>"),
            ("j/sub/pom.xml", ""),
            ("j/sub/A.java", ""),
            ("net/App.slnx", ""),
            ("net/app/App.csproj", ""),
            ("net/app/App.cs", ""),
            ("native/CMakeLists.txt", ""),
            ("native/sub/build/compile_commands.json", "[]"),
            ("native/sub/lib.h", ""),
            ("native/sub/lib.C", ""),
            ("native/sub/legacy.c", ""),
            ("pkg/package.json", "{}"),
            ("pkg/tsconfig.json", "{}"),
            ("pkg/src/app.ts", ""),
            ("tools/run.sh", ""),
        ],
    );
    let mut opts = IndexOptions::new(root.path());
    opts.run_indexers = false;
    let result = index_codebase(opts.clone())?;
    assert_eq!(
        result
            .units
            .iter()
            .map(|u| (u.id.as_str(), u.manifest_path.as_deref()))
            .collect::<Vec<_>>(),
        [
            ("bash:.", None),
            ("jvm:j", Some("j/pom.xml")),
            (
                "c-family:native/sub",
                Some("native/sub/build/compile_commands.json")
            ),
            ("dotnet:net", Some("net/App.slnx")),
            ("js-ts:pkg", Some("pkg/tsconfig.json")),
            ("rust:rust", Some("rust/Cargo.toml"))
        ]
    );
    opts.languages = vec!["CPP".into()];
    let result = index_codebase(opts)?;
    let files = Index::open(result.db_path)?.list_files(Default::default())?;
    assert_eq!(files.len(), 2);
    assert!(
        files
            .iter()
            .all(|f| f.language == "cpp" && f.unit_id.as_deref() == Some("c-family:native/sub"))
    );
    Ok(())
}
