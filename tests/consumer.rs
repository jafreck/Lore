//! Compiled outside the workspace against the unpacked library crate.
use lore::{
    DependencyOptions, EdgeFilter, EdgeKind, Endpoint, Error, Index, Indexer, Partition,
    ScipIndexerSpec, Scope, SearchOptions, SymbolKind, VertexId,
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
    assert_eq!(calls.len(), 3);
    assert!(view.symbols_by_id(&calls)?.iter().all(Option::is_some));
    match view.resolve_symbol("verify") {
        Err(Error::Ambiguous { candidates, .. }) => assert_eq!(candidates.len(), 2),
        other => panic!("expected ambiguity, got {other:?}"),
    }
    let groups = Partition::new()
        .group("app", Scope::new().file("src/main.ts"))
        .group("auth", Scope::new().lines("src/auth.ts", 1..=11))
        .group("format", Scope::new().lines("src/auth.ts", 13..=15));
    let resolved = view.resolve_partition(&groups)?;
    let options = DependencyOptions::default().kinds([EdgeKind::Call]);
    let graph = resolved.dependency_graph(&options)?;
    let id = |s: &str| VertexId::Group(s.try_into().unwrap());
    assert_eq!(graph.total().weight, 3);
    assert_eq!(graph.node(&id("app"))?.internal.weight, 1);
    assert_eq!(graph.dependents_of("format")?, [id("app"), id("auth")]);
    assert!(graph.cyclic_components().is_empty());
    assert_eq!(
        graph.dependency_order(),
        [vec![id("format")], vec![id("auth")], vec![id("app")]]
    );
    let mut sites = Vec::new();
    resolved.scan_dependency_evidence(
        &options,
        &Endpoint::group("auth")?,
        &Endpoint::group("format")?,
        32,
        |batch| {
            sites.extend(batch);
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert_eq!(sites.len(), 1);
    assert_eq!(
        sites[0].source_id,
        Some(view.resolve_symbol("JwtAuth.verify")?.id)
    );
    assert_eq!(
        sites[0].target_id,
        view.resolve_symbol("validateFormat")?.id
    );
    assert_eq!((sites[0].line, sites[0].col), (Some(9), Some(12)));
    let conflict = groups.group("duplicate", Scope::new().symbol(hits.symbols[0].id.clone()));
    assert!(!view.validate_partition(&conflict)?.is_empty());
    Ok(())
}
