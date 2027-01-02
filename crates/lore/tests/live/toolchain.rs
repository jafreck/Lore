use super::{CASES, common};
use lore::{IndexOptions, index_codebase};
use std::{fs, path::Path, process::Command, time::Duration};

fn copy_sources(src: &Path, dest: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dest)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let output = dest.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_sources(&entry.path(), &output)?;
        } else if entry.path().extension().is_none_or(|e| e != "scip") {
            fs::copy(entry.path(), output)?;
        }
    }
    Ok(())
}

fn prepare(root: &Path, name: &str) -> lore::Result<()> {
    match name {
        "c-demo" | "cpp-demo" => {
            let cpp = name == "cpp-demo";
            let ext = if cpp { "cpp" } else { "c" };
            let compiler = if cpp { "clang++" } else { "clang" };
            let commands = ["auth", "main"].map(|file| {
                let src = format!("src/{file}.{ext}");
                let mut args = vec![compiler, "-c", &src, "-Isrc"];
                if cpp {
                    args.push("-std=c++17");
                }
                serde_json::json!({"directory":root,"file":root.join(&src),"arguments":args})
            });
            fs::write(
                root.join("compile_commands.json"),
                serde_json::to_vec(&commands)?,
            )?;
        }
        "php-demo" => assert!(
            Command::new("composer")
                .args(["install", "--no-interaction"])
                .current_dir(root)
                .status()?
                .success()
        ),
        "dart-demo" => assert!(
            Command::new("dart")
                .args(["pub", "get"])
                .current_dir(root)
                .status()?
                .success()
        ),
        _ => {}
    }
    Ok(())
}

#[test]
#[ignore = "runs installed language toolchains on clean copies without precomputed indexes"]
fn installed_indexers() -> lore::Result<()> {
    let languages = std::env::var("LORE_SCIP_LANGUAGES").expect("set LORE_SCIP_LANGUAGES");
    for language in languages.split(',') {
        let names: &[&str] = match language {
            "typescript" => &["ts-demo", "js-demo"],
            "python" => &["py-demo"],
            "dotnet" => &["csharp-demo"],
            _ => &[&format!("{language}-demo")],
        };
        for name in names {
            let (_, counts, trace) = CASES
                .iter()
                .find(|case| case.0 == *name)
                .expect("unknown fixture");
            let tmp = tempfile::tempdir()?;
            let root = tmp.path().join(name);
            copy_sources(&common::fixtures().join(name), &root)?;
            prepare(&root, name)?;
            let mut opts = IndexOptions::new(&root);
            if *name == "php-demo" {
                // Composer generates PHP autoloaders that aren't part of the golden sources.
                opts.exclude.push("/vendor/".into());
            }
            opts.strict = true;
            opts.timeout = Duration::from_secs(300);
            let summary = index_codebase(opts)?;
            assert_eq!(summary.files, counts[0], "{name}");
            assert_eq!(summary.scip_indexed_files, counts[0], "{name}");
            let index = common::invariants(&summary)?;
            common::trace(&index, trace)?;
            if *name == "polyglot-demo" {
                common::trace(&index, "Serve checkToken")?;
            }
        }
    }
    Ok(())
}
