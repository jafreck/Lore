//! Compiled outside the workspace against the unpacked library crate.
use lore::{Error, Index, IndexOptions, ScipIndexerSpec, SearchOptions, SymbolRef, index_codebase};
use std::{env, fs, path::PathBuf};

fn main() -> lore::Result<()> {
    let mut args = env::args_os().skip(1);
    let root = PathBuf::from(args.next().expect("fixture directory"));
    let db = PathBuf::from(args.next().expect("database path"));
    if let Some(output) = args.next() {
        fs::copy(root.join("index.scip"), output)?;
        return Ok(());
    }

    let mut options = IndexOptions::new(&root);
    options.db_path = Some(db.clone());
    options.strict = true;
    options.indexers.push(ScipIndexerSpec {
        id: "fixture-indexer".into(),
        languages: vec!["typescript".into()],
        command: env::current_exe()?.to_string_lossy().into_owned(),
        args: vec![
            root.display().to_string(),
            db.display().to_string(),
            "{output}".into(),
        ],
        ..Default::default()
    });
    let summary = index_codebase(options)?;
    assert_eq!(summary.units[0].indexer.as_deref(), Some("fixture-indexer"));
    let index = Index::open(summary.db_path)?;
    let hits = index.search(SearchOptions::new("JwtAuth"))?;
    assert_eq!(hits.symbols[0].qualified_name, "JwtAuth");
    match index.inspect_symbol(SymbolRef::named("verify"), Default::default()) {
        Err(Error::Ambiguous { candidates, .. }) => assert_eq!(candidates.len(), 2),
        other => panic!("expected ambiguity, got {other:?}"),
    }
    Ok(())
}
