//! External SCIP collection. Only the indexing pipeline invokes this module.
mod installer;
mod process;
mod registry;
#[cfg(test)]
mod tests;

pub use installer::*;
pub use registry::*;

use crate::{Error, IndexOptions, Result, ScipInput, UnitRecord, UnitStatus, read_scip};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    thread,
};

type FixedLocks = Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>>;

pub(crate) fn collect(
    root: &Path,
    units: &mut [UnitRecord],
    options: &IndexOptions,
) -> Result<Vec<ScipInput>> {
    options.check_cancelled()?;
    let mut inputs = Vec::new();
    for path in &options.scip_files {
        options.check_cancelled()?;
        let path = std::path::absolute(path)?;
        let parent = path
            .parent()
            .and_then(|p| p.canonicalize().ok())
            .filter(|p| p.starts_with(root));
        inputs.push(read_scip(&path, parent.as_deref().unwrap_or(root))?);
    }
    if !options.run_indexers {
        for unit in units {
            unit.error = None;
            unit.indexer = (!inputs.is_empty()).then(|| "precomputed".into());
            unit.status = if inputs.is_empty() {
                UnitStatus::Skipped
            } else {
                UnitStatus::Unindexed
            };
        }
        return Ok(inputs);
    }

    // A worker owns both the unit and its matching slot until all sibling
    // languages are done. Completion order never changes ingestion order.
    let registry = build_indexer_registry(&options.indexers);
    let workers = options.concurrency.max(1).min(units.len());
    let mut slots: Vec<Vec<ScipInput>> = (0..units.len()).map(|_| vec![]).collect();
    let queue = Mutex::new(units.iter_mut().zip(&mut slots));
    let locks = FixedLocks::default();
    thread::scope(|scope| -> Result<()> {
        let mut handles = Vec::new();
        for _ in 0..workers {
            handles.push(
                thread::Builder::new().spawn_scoped(scope, || -> Result<()> {
                    loop {
                        options.check_cancelled()?;
                        let Some((unit, slot)) = queue.lock().unwrap().next() else {
                            return Ok(());
                        };
                        run_unit(root, unit, &registry, options, slot, &locks)?;
                    }
                })?,
            );
        }
        for worker in handles {
            worker.join().expect("SCIP worker panicked")?;
        }
        Ok(())
    })?;
    inputs.extend(slots.into_iter().flatten());
    Ok(inputs)
}

fn run_unit(
    root: &Path,
    unit: &mut UnitRecord,
    registry: &[ScipIndexerSpec],
    options: &IndexOptions,
    inputs: &mut Vec<ScipInput>,
    locks: &FixedLocks,
) -> Result<()> {
    let specs = registry::select(&unit.languages, registry);
    let precomputed = !options.scip_files.is_empty();
    if specs.is_empty() {
        unit.status = UnitStatus::Unindexed;
        unit.indexer = precomputed.then(|| "precomputed".into());
        unit.error = (!precomputed).then(|| {
            format!(
                "No SCIP indexer registered for languages: {}",
                unit.languages.join(", ")
            )
        });
        return Ok(());
    }
    let mut indexers = Vec::new();
    let mut failures = Vec::new();
    let mut skipped = Vec::new();
    let unit_dir = if unit.root_path == "." {
        root.to_owned()
    } else {
        root.join(&unit.root_path)
    };
    for spec in &specs {
        options.check_cancelled()?;
        let prepared = match prepare(root, &unit_dir, spec, &unit.languages[0]) {
            Ok(prepared) => prepared,
            Err(_) if precomputed => {
                indexers.push("precomputed");
                continue;
            }
            Err(reason) => {
                indexers.push(&spec.id);
                skipped.push(reason);
                continue;
            }
        };
        indexers.push(&spec.id);
        match execute(
            prepared,
            spec,
            &unit_dir,
            project_name(root, &unit.root_path),
            options,
            locks,
        ) {
            Ok(mut input) => {
                input.unit_id = Some(unit.id.clone());
                inputs.push(input);
            }
            Err(Error::Cancelled) => return Err(Error::Cancelled),
            Err(error) => failures.push(error.to_string()),
        }
    }
    unit.status = if !failures.is_empty() {
        UnitStatus::Failed
    } else if !skipped.is_empty() {
        UnitStatus::Skipped
    } else if inputs.len() == specs.len() {
        UnitStatus::Indexed
    } else {
        UnitStatus::Unindexed
    };
    unit.indexer = Some(
        if precomputed && unit.status == UnitStatus::Unindexed && inputs.is_empty() {
            "precomputed".into()
        } else {
            indexers.join(", ")
        },
    );
    failures.extend(skipped);
    unit.error = (!failures.is_empty()).then(|| failures.join("; "));
    Ok(())
}

struct Prepared {
    command: Command,
    cwd: PathBuf,
    compdb: PathBuf,
}

fn prepare(
    root: &Path,
    unit_dir: &Path,
    spec: &ScipIndexerSpec,
    language: &str,
) -> std::result::Result<Prepared, String> {
    let cwd = spec
        .cwd
        .as_ref()
        .map_or_else(|| unit_dir.to_owned(), |p| root.join(p));
    let path = spec.env.get("PATH").map(String::as_str);
    let dirs = registry::search_dirs(root, path);
    let executable = registry::resolve(&spec.command, &cwd, root, &dirs).ok_or_else(|| {
        format!("SCIP indexer \"{}\" not found on PATH or ~/.lore/bin (run `lore install-scip {language}`)", spec.command)
    })?;
    if let Some(name) = executable.file_stem().and_then(|name| name.to_str())
        && ["cmake", "meson", "make", "gmake"]
            .iter()
            .any(|tool| name.eq_ignore_ascii_case(tool))
    {
        return Err(format!(
            "Refusing to run build system {name} as a SCIP indexer"
        ));
    }
    let compdb = if spec.requires_compdb {
        ["compile_commands.json", "build/compile_commands.json", "builddir/compile_commands.json"]
            .map(|name| unit_dir.join(name)).into_iter().find(|path| path.is_file())
            .ok_or("compile_commands.json not found — generate it with your build system (e.g. cmake -DCMAKE_EXPORT_COMPILE_COMMANDS=ON) or pass --scip <file>")?
    } else {
        PathBuf::new()
    };
    let mut command = Command::new(executable);
    command
        .current_dir(&cwd)
        .envs(&spec.env)
        .env("PATH", registry::child_path(root, &dirs, path)?);
    Ok(Prepared {
        command,
        cwd,
        compdb,
    })
}

fn project_name(root: &Path, relative: &str) -> String {
    let raw = if relative == "." {
        root.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("")
    } else {
        relative
    };
    let mut name = String::new();
    let mut invalid = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || "._-".contains(ch) {
            name.push(ch);
            invalid = false;
        } else if !invalid {
            name.push('-');
            invalid = true;
        }
    }
    match name.trim_matches('-') {
        "" => "project".into(),
        name => name.into(),
    }
}

fn execute(
    mut prepared: Prepared,
    spec: &ScipIndexerSpec,
    unit_dir: &Path,
    name: String,
    options: &IndexOptions,
    locks: &FixedLocks,
) -> Result<ScipInput> {
    let mut run = |path: &Path| -> Result<ScipInput> {
        let output = path.to_string_lossy();
        let compdb = prepared.compdb.to_string_lossy();
        let args = spec.args.iter().map(|arg| {
            arg.replace("{output}", &output)
                .replace("{compdb}", &compdb)
                .replace("{projectName}", &name)
        });
        prepared.command.args(args);
        if spec.infer_tsconfig
            && !spec.args.iter().any(|arg| arg == "--infer-tsconfig")
            && !unit_dir.join("tsconfig.json").exists()
            && !unit_dir.join("jsconfig.json").exists()
        {
            prepared.command.arg("--infer-tsconfig");
        }
        process::run(&mut prepared.command, options.timeout, Some(options))?;
        if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return Err(Error::Invalid(format!(
                "Indexer \"{}\" exited cleanly without writing {}",
                spec.id,
                path.display()
            )));
        }
        read_scip(path, unit_dir)
    };
    if spec.args.iter().any(|arg| arg.contains("{output}")) {
        let temp = tempfile::Builder::new().prefix("lore-scip-").tempdir()?;
        run(&temp.path().join("index.scip"))
    } else {
        // Distinct units may specify the same working directory.
        let cwd = prepared.cwd.canonicalize()?;
        let lock = locks
            .lock()
            .unwrap()
            .entry(cwd.clone())
            .or_default()
            .clone();
        let _guard = lock.lock().unwrap();
        options.check_cancelled()?;
        fixed_output(&cwd, run)
    }
}

/// A rename preserves permissions, links (including broken symlinks) and
/// contents. The backup is never removed if restoration fails.
fn fixed_output<T>(cwd: &Path, run: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let path = cwd.join("index.scip");
    let backup_dir = cwd.join(".lore-scip-backup");
    let backup = backup_dir.join("index.scip");
    fs::create_dir(&backup_dir)?;
    if path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        fs::remove_dir(backup_dir)?;
        return Err(Error::Invalid(format!("{} is a directory", path.display())));
    }
    let existing = match fs::rename(&path, &backup) {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => {
            let _ = fs::remove_dir(backup_dir);
            return Err(error.into());
        }
    };
    let result = run(&path);
    // Move an unexpected directory or symlink aside without following it.
    match fs::rename(&path, backup_dir.join("generated")) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    if existing {
        fs::rename(&backup, &path).map_err(|error| {
            Error::Invalid(format!(
                "Could not restore {} from {}: {error}",
                path.display(),
                backup.display()
            ))
        })?;
    }
    fs::remove_dir_all(backup_dir)?;
    result
}
