//! Compiled outside the workspace against the unpacked library crate.
use lore::{
    EdgeFilter, EdgeKind, Error, Index, Indexer, ScipIndexerSpec, SearchOptions, SymbolKind,
};
use std::{env, fs, ops::ControlFlow, path::PathBuf};

fn main() -> lore::Result<()> {
    let mut args = env::args_os().skip(1);
    let root = PathBuf::from(args.next().expect("fixture directory"));
    let db = PathBuf::from(args.next().expect("database path"));
    if let Some(output) = args.next() {
        fs::copy(root.join("index.scip"), output)?;
        return Ok(());
    }

    let custom = ScipIndexerSpec {
        id: "fixture-indexer".into(),
        languages: vec!["typescript".into()],
        command: env::current_exe()?.to_string_lossy().into_owned(),
        args: vec![
            root.display().to_string(),
            db.display().to_string(),
            "{output}".into(),
        ],
        ..Default::default()
    };
    let summary = Indexer::new(&root)
        .db_path(db)
        .strict(true)
        .indexer(custom)
        .run()?;
    assert_eq!(summary.units[0].indexer.as_deref(), Some("fixture-indexer"));
    let index = Index::open(summary.db_path)?;
    let view = index.snapshot()?;
    let hits = view.search(SearchOptions::new("JwtAuth").kind(SymbolKind::Class))?;
    assert_eq!(hits.symbols[0].qualified_name, "JwtAuth");
    assert_eq!(
        view.symbol(&hits.symbols[0].id)?.unwrap(),
        hits.symbols[0].symbol
    );
    let mut calls = Vec::new();
    view.scan_edges(
        EdgeFilter {
            kinds: vec![EdgeKind::Call],
            include_external: false,
            ..Default::default()
        },
        32,
        |edges| {
            calls.extend(
                edges
                    .into_iter()
                    .map(|e| e.target.symbol_id().unwrap().clone()),
            );
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert!(!calls.is_empty());
    assert!(view.symbols_by_id(&calls)?.iter().all(Option::is_some));
    match view.resolve_symbol("verify") {
        Err(Error::Ambiguous { candidates, .. }) => assert_eq!(candidates.len(), 2),
        other => panic!("expected ambiguity, got {other:?}"),
    }
    Ok(())
}
