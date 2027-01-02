use lore::{Error, Index, IndexOptions, SourceOptions, index_codebase};
use std::{
    fs,
    sync::{Arc, atomic::Ordering},
};

#[test]
fn read_only_open_rejects_missing_and_foreign_files_without_writes() -> lore::Result<()> {
    let root = tempfile::tempdir()?;
    let path = root.path().join("a #1.db");
    let error = Index::open(&path).unwrap_err();
    assert!(error.to_string().contains("lore index"));
    assert!(!path.exists());
    fs::write(&path, b"not a database")?;
    assert!(matches!(Index::open(&path), Err(Error::Schema(_))));
    assert_eq!(fs::read(&path)?, b"not a database");
    assert_eq!(fs::read_dir(root.path())?.count(), 1);
    Ok(())
}

#[test]
fn strict_failure_and_cancellation_preserve_previous_generation() -> lore::Result<()> {
    let root = tempfile::tempdir()?;
    let source = root.path().join("x.ts");
    fs::write(&source, "const x = 1;\n")?;
    let mut options = IndexOptions::new(root.path());
    options.run_indexers = false;
    let result = index_codebase(options.clone())?;
    let original = fs::read(&result.db_path)?;
    fs::write(&source, "const x = 2;\n")?;
    options.strict = true;
    options.scip_files = vec![root.path().join("empty.scip")];
    fs::write(&options.scip_files[0], [])?;
    assert!(
        matches!(index_codebase(options.clone()),Err(Error::Indexing{failed_units,..}) if failed_units.len()==1)
    );
    options.strict = false;
    let signal = options.cancel.clone();
    options.on_progress = Some(Arc::new(move |msg| {
        if msg.starts_with("Finalizing") {
            signal.store(true, Ordering::Relaxed);
        }
    }));
    assert!(matches!(index_codebase(options), Err(Error::Cancelled)));
    assert_eq!(fs::read_dir(result.db_path.parent().unwrap())?.count(), 1);
    assert_eq!(fs::read(&result.db_path)?, original);
    let index = Index::open(result.db_path)?;
    fs::remove_file(source)?;
    let saved = index.source(SourceOptions {
        path: Some("x.ts".into()),
        ..Default::default()
    })?;
    assert_eq!(saved.content, "const x = 1;");
    Ok(())
}

#[cfg(unix)]
#[test]
fn one_snapshot_stays_consistent_across_atomic_publication() -> lore::Result<()> {
    let root = tempfile::tempdir()?;
    let mut options = IndexOptions::new(root.path());
    options.run_indexers = false;
    let index = Index::open(index_codebase(options.clone())?.db_path)?;
    let old = index.snapshot()?;
    fs::write(root.path().join("example.py"), "x = 1\n")?;
    index_codebase(options)?;
    assert_eq!(old.status()?.files, 0);
    assert_eq!(index.status()?.files, 1);
    Ok(())
}
