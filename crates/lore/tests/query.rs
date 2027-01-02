use lore::*;
use rusqlite::Connection;
use serde_json::json;
use std::ops::ControlFlow;
use std::path::Path;
use tempfile::{NamedTempFile, TempPath};

fn database_path() -> TempPath {
    NamedTempFile::new_in(".").unwrap().into_temp_path()
}

// Build v2 graphs independently of SCIP classification and file discovery.
fn fixture(sql: &str) -> (TempPath, Index) {
    let path = database_path();
    let db = Connection::open(&path).unwrap();
    db.execute_batch(include_str!("../src/schema.sql")).unwrap();
    db.execute_batch(
        "PRAGMA user_version=2;
         INSERT INTO meta VALUES ('schema_version','2'), ('schema_format','lore-scip-v2');",
    )
    .unwrap();
    db.execute(
        "INSERT INTO meta VALUES ('root_dir', ?)",
        [env!("CARGO_MANIFEST_DIR")],
    )
    .unwrap();
    db.execute_batch(sql).unwrap();
    db.execute_batch("INSERT INTO symbols_fts(symbols_fts) VALUES ('rebuild')")
        .unwrap();
    drop(db);
    let index = Index::open(&path).unwrap();
    (path, index)
}

#[test]
fn golden_qualified_lookup_ambiguity_and_persisted_ranges() -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/golden/ts-demo");
    let path = database_path();
    let mut options = IndexOptions::new(&root);
    options.run_indexers = false;
    options.db_path = Some(path.to_path_buf());
    options.scip_files.push(root.join("index.scip"));
    index_codebase(options)?;
    let index = Index::open(&path)?;

    let Error::Ambiguous {
        message,
        candidates,
    } = index
        .inspect_symbol(SymbolRef::named(" verify "), Default::default())
        .unwrap_err()
    else {
        panic!("expected structured ambiguity")
    };
    assert_eq!(
        message,
        "Ambiguous symbol \"verify\" (2 matches). Disambiguate with `id`, `path`, or `kind`."
    );
    assert_eq!(
        candidates
            .iter()
            .map(|c| (c.qualified_name.as_str(), c.line))
            .collect::<Vec<_>>(),
        [("AuthProvider.verify", 2), ("JwtAuth.verify", 8)]
    );

    let hit = index.inspect_symbol(
        SymbolRef::named("JwtAuth::verify"),
        InspectSymbolOptions {
            include_source: true,
            ..Default::default()
        },
    )?;
    assert_eq!(hit.symbol.id, candidates[1].id);
    assert_eq!(hit.parent.unwrap().name, "JwtAuth");
    assert_eq!(hit.counts.callees, 1);
    assert_eq!(hit.preview.callees[0].target_name, "validateFormat");
    assert!(hit.preview.callees[0].hop.is_none());
    assert_eq!(
        hit.source.unwrap().content,
        "  verify(token: string): boolean {\n    return validateFormat(token) && MAX_RETRIES > 0;\n  }"
    );
    let src = index.source(
        SourceOptions::symbol(&hit.symbol.id)
            .lines(9..=9)
            .context_lines(1),
    )?;
    assert_eq!((src.start_line, src.end_line), (8, 10));
    assert_eq!(src.symbol.unwrap().id, hit.symbol.id);

    let search = index.search(SearchOptions::new("JwtAuth::verify"))?;
    assert_eq!(search.symbols[0].score, 100.0);
    assert_eq!(search.symbols[0].id, hit.symbol.id);
    assert_eq!(
        serde_json::to_value(&search)?["symbols"][0]["qualifiedName"],
        "JwtAuth.verify"
    );
    let filtered = index.search(
        SearchOptions::new("JwtAuth::verify")
            .path_prefix("src/auth.ts")
            .kind(SymbolKind::Method)
            .language("typescript"),
    )?;
    assert_eq!(filtered.symbols[0].id, hit.symbol.id);
    assert!(
        filtered
            .symbols
            .iter()
            .all(|s| s.kind == SymbolKind::Method)
    );
    let auth = index.inspect_file(&root.join("src/auth.ts").to_string_lossy())?;
    assert_eq!(auth.importers[0].source_file, "src/main.ts");
    let class = index.inspect_symbol(SymbolRef::named("JwtAuth"), Default::default())?;
    assert_eq!(class.symbol.id.as_ref(), "2c3f63b0ba7b47412b93");
    assert_eq!((class.symbol.start_line, class.symbol.end_line), (7, 11));
    assert_eq!(class.children[0].id, hit.symbol.id);
    assert_eq!(class.preview.supertypes[0].target_name, "AuthProvider");
    let trace = index.trace(ShortestPath::new("run", "validateFormat").with_source(1))?;
    assert_eq!(
        trace
            .steps
            .iter()
            .map(|s| s.symbol.qualified_name.as_str())
            .collect::<Vec<_>>(),
        ["run", "handleRequest", "JwtAuth.verify", "validateFormat"]
    );
    assert_eq!(
        trace.steps[2].source.as_deref(),
        Some("  verify(token: string): boolean {")
    );
    assert_eq!(trace.steps[3].call_line, Some(9));
    Ok(())
}

#[test]
fn golden_snapshot_lookup_and_streaming() -> Result<()> {
    fn shareable<T: Send + Sync>() {}
    fn movable<T: Send>() {}
    shareable::<Index>();
    movable::<Snapshot>();

    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/golden/ts-demo");
    let path = database_path();
    let build = Indexer::precomputed(&root)
        .db_path(&path)
        .scip_file(root.join("index.scip"))
        .strict(true)
        .run()?;
    let index = Index::open(build.db_path)?;
    let view = index.snapshot()?;
    let verify = view.resolve_symbol("JwtAuth.verify")?;
    assert_eq!(view.file("./src\\auth.ts")?.unwrap().path, verify.file_path);
    assert_eq!(index.file("missing.ts")?, None);
    assert_eq!(index.symbol(&verify.id)?.as_ref(), Some(&verify));
    assert!(matches!(
        view.resolve_symbol("verify"),
        Err(Error::Ambiguous { .. })
    ));
    let caller = index.callers(&verify)?.edges.remove(0);
    let caller_id = caller.source.unwrap();
    let handle = view.resolve_symbol(caller_id.symbol_id().unwrap())?;
    assert_eq!(handle.name, "handleRequest");
    assert_eq!(
        view.callees(&handle.id)?.edges[0].target.symbol_id(),
        Some(&verify.id)
    );
    assert_eq!(view.shortest_path("run", &verify)?.steps.len(), 3);
    assert!(index.call_tree(&handle)?.found);
    assert!(view.trace(CallTree::new(&handle).max_nodes(1))?.truncated);
    assert!(
        !view
            .trace(ShortestPath::new("run", &verify).max_depth(1))?
            .found
    );

    let mut ids = vec![verify.id.clone(); 1025];
    ids[1] = "missing".into();
    ids[1024] = handle.id.clone();
    let records = view.symbols_by_id(&ids)?;
    assert_eq!(records.len(), ids.len());
    assert_eq!(records[0].as_ref(), Some(&verify));
    assert_eq!(records[1], None);
    assert_eq!(records[1023], records[0]);
    assert_eq!(records[1024].as_ref(), Some(&handle));
    assert!(index.symbols_by_id(&[])?.is_empty());

    let mut symbols = Vec::new();
    view.scan_symbols(
        SymbolFilter {
            path_prefix: Some("src".into()),
            language: Some("typescript".into()),
            kinds: vec![SymbolKind::Function],
            exported_only: true,
            ..Default::default()
        },
        2,
        |batch| {
            symbols.push(batch.into_iter().map(|s| s.name).collect::<Vec<_>>());
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert_eq!(symbols[0], ["validateFormat", "handleRequest"]);
    assert_eq!(symbols[1], ["run"]);
    let mut edges = Vec::new();
    view.scan_edges(
        EdgeFilter {
            kinds: vec![EdgeKind::Call],
            target: Some(verify.id.clone()),
            include_external: false,
            ..Default::default()
        },
        4,
        |batch| {
            edges.extend(batch);
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert_eq!(edges.len(), 1);
    assert_eq!(edges[0].source, Some(caller_id));
    assert_eq!(edges[0].hop, None);
    let mut seen = 0;
    view.scan_edges(Default::default(), 3, |batch| {
        seen += batch.len();
        Ok(ControlFlow::Break(()))
    })?;
    assert_eq!(seen, 3);
    assert!(matches!(
        view.scan_symbols(Default::default(), 0, |_| unreachable!()),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        view.scan_symbols(Default::default(), 100, |_| Err(Error::Cancelled)),
        Err(Error::Cancelled)
    ));
    Ok(())
}

#[test]
fn graph_scopes_imports_and_exact_prefix_boundaries() -> Result<()> {
    let (_path, index) = fixture(
        "INSERT INTO units(id,root_path,ecosystem,status) VALUES ('unit','src','ts','indexed');
         INSERT INTO files(path,language,unit_id,hash,size_bytes,line_count,source,scip_indexed) VALUES
         ('src/my_pkg/a.ts','ts','unit','',0,0,'',1),
         ('src/my_pkg/b.ts','ts','unit','',0,0,'',1),
         ('src/myXpkg/c.ts','ts','unit','',0,0,'',0),
         ('src_other/entry.ts','ts',NULL,'',0,0,'',1);
         INSERT INTO symbols(id,scip_id,file_path,name,qualified_name,kind,
             start_line,start_col,end_line,end_col,selection_line,selection_col)
           SELECT path,path,path,path,path,'function',1,1,1,1,1,1 FROM files;
         INSERT INTO edges(kind,source_file,target_id,target_name,line) VALUES
         ('call','src/my_pkg/a.ts','src/my_pkg/b.ts','b',1),
         ('call','src/my_pkg/a.ts','src/my_pkg/b.ts','b',2),
         ('import','src/my_pkg/a.ts','src/my_pkg/b.ts','b',3),
         ('call','src/my_pkg/a.ts','src/my_pkg/a.ts','a',4),
         ('call','src/my_pkg/a.ts','outside','external',5),
         ('type_ref','src/my_pkg/a.ts','src/myXpkg/c.ts','c',6),
         ('call','src_other/entry.ts','src/my_pkg/a.ts','a',1);
         INSERT INTO file_imports(source_file,target_file,raw_specifier,external_package,line) VALUES
         ('src/my_pkg/a.ts','src/my_pkg/b.ts','./b',NULL,1),
         ('src/my_pkg/a.ts',NULL,'lib/mod','lib',2),
         ('src_other/entry.ts','src/my_pkg/a.ts','../src/my_pkg/a',NULL,3);"
    );
    let view = index.snapshot()?;
    let graph = view.dependency_graph(&Projection::File, &Default::default())?;
    assert_eq!(graph.total().weight, 7);
    assert_eq!(graph.total().by_kind[&EdgeKind::Import], 1);
    assert_eq!(graph.external().weight, 1);
    let a = VertexId::File("src/my_pkg/a.ts".into());
    let b = VertexId::File("src/my_pkg/b.ts".into());
    assert_eq!(graph.node(&a)?.internal.weight, 1);
    let mut sites = Vec::new();
    view.scan_dependency_evidence(
        &Projection::File,
        &Default::default(),
        &Endpoint::Vertex(a),
        &Endpoint::Vertex(b),
        2,
        |batch| {
            sites.extend(batch);
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert_eq!(sites.len(), 3);
    assert!(sites.iter().all(|e| e.source_id.is_none()));
    let overview = index.overview(OverviewOptions {
        unit: Some("unit".into()),
        language: Some("ts".into()),
        ..Default::default()
    })?;
    assert_eq!(
        (overview.files, overview.edges, overview.coverage_percent),
        (3, 6, 66.7)
    );
    assert_eq!(overview.hubs[0].incoming_count, 3);
    assert_eq!(overview.directories[0].directory, "src/my_pkg");
    assert_eq!(overview.units[0].id, "unit");
    let files = index.list_files(ListFilesOptions {
        path_prefix: Some("src/".into()),
        ..Default::default()
    })?;
    assert_eq!(files.len(), 3);
    assert_eq!(files[0].path, "src/myXpkg/c.ts");
    let query = SearchOptions {
        target: SearchTarget::Files,
        ..SearchOptions::new("my_pkg\\")
    };
    assert_eq!(index.search(query)?.files.len(), 2);
    let opts = FileGraphOptions {
        path_prefix: Some("src\\my_pkg\\".into()),
        unit: Some("unit".into()),
        ..Default::default()
    };
    let outgoing = index.file_graph(opts.clone())?;
    assert_eq!((outgoing.external_edge_count, outgoing.edges.len()), (1, 2));
    let internal = index.file_graph(FileGraphOptions {
        scope: FileGraphScope::Internal,
        ..opts.clone()
    })?;
    assert_eq!((internal.external_edge_count, internal.edges.len()), (1, 1));
    assert_eq!(internal.edges[0].weight, 3);
    assert_eq!(internal.edges[0].kinds[&EdgeKind::Call], 2);
    let touching = index.file_graph(FileGraphOptions {
        scope: FileGraphScope::Touching,
        kinds: vec![EdgeKind::Call, EdgeKind::Call],
        include_same_file: true,
        ..opts
    })?;
    assert_eq!(touching.external_edge_count, 1);
    assert_eq!(
        touching
            .edges
            .iter()
            .map(|e| (e.source_file.as_str(), e.target_file.as_str(), e.weight))
            .collect::<Vec<_>>(),
        [
            ("src/my_pkg/a.ts", "src/my_pkg/a.ts", 1),
            ("src/my_pkg/a.ts", "src/my_pkg/b.ts", 2),
            ("src_other/entry.ts", "src/my_pkg/a.ts", 1)
        ]
    );
    let imports = index.list_file_imports(ListFileImportsOptions {
        unit: Some("unit".into()),
        path_prefix: Some("src/my_pkg/a.ts".into()),
        ..Default::default()
    })?;
    assert_eq!(imports.len(), 2);
    assert_eq!(imports[0].external_package.as_deref(), Some("lib"));
    let file_relations = RelationsOptions::file("src_other/entry.ts")
        .direction(Direction::Outgoing)
        .include_external(true)
        .depth(2);
    let rel = index.relations(file_relations.clone())?;
    let repeated = index.relations(file_relations.kinds([EdgeKind::Import, EdgeKind::Import]))?;
    assert_eq!(repeated.edges, rel.edges);
    assert_eq!(
        rel.edges[0].target,
        EdgeEndpoint::File("src/my_pkg/a.ts".into())
    );
    assert_eq!(
        rel.edges[1].target,
        EdgeEndpoint::Specifier("lib/mod".into())
    );
    assert!(rel.edges[1].target.symbol_id().is_none());
    let wire = serde_json::to_value(&rel.edges[1])?;
    assert_eq!(wire["sourceId"], "src/my_pkg/a.ts");
    assert_eq!(wire["targetId"], "lib/mod");
    assert_eq!(
        rel.edges
            .iter()
            .map(|e| (e.target_name.as_str(), e.hop))
            .collect::<Vec<_>>(),
        [
            ("src/my_pkg/a.ts", Some(1)),
            ("lib", Some(2)),
            ("src/my_pkg/b.ts", Some(2))
        ]
    );
    let file_calls = index.relations(
        RelationsOptions::file("src/my_pkg/a.ts")
            .direction(Direction::Both)
            .kinds([EdgeKind::Call]),
    )?;
    assert_eq!(file_calls.edges.len(), 4);
    assert!(!file_calls.edges.iter().any(|e| e.target_is_external));
    Ok(())
}

#[test]
fn recursive_diamond_shortest_path_tree_and_both_budget() -> Result<()> {
    let (_path, index) = fixture(
        "INSERT INTO files(path,language,hash,size_bytes,line_count,source) VALUES ('g.ts','ts','',1,1,'g');
         INSERT INTO symbols(id,scip_id,file_path,name,qualified_name,kind,
               start_line,start_col,end_line,end_col,selection_line,selection_col)
           SELECT value,value,'g.ts',value,value,'function',1,1,1,1,1,1
           FROM json_each('[\"a\",\"b\",\"c\",\"x\",\"d\",\"iso\",\"sink\"]');
         INSERT INTO edges(source_id, target_id,kind,source_file,target_name,line,col) VALUES
         ('a','b','call','g.ts','b',1,1), ('a','x','call','g.ts','x',1,2),
         ('b','c','call','g.ts','c',2,1), ('b','a','call','g.ts','a',2,2),
         ('c','d','call','g.ts','d',3,1), ('c','sink','call','g.ts','sink',3,2),
         ('x','d','call','g.ts','d',4,1), ('x','sink','call','g.ts','sink',4,2),
         ('d','d','call','g.ts','d',5,1), ('d','d','call','g.ts','d',5,2);"
    );
    let mut opts = TraceOptions::new(SymbolRef::named("a"));
    opts.to = Some(SymbolRef::named("d"));
    let shortest = index.trace(opts.clone())?;
    assert_eq!(
        shortest
            .steps
            .iter()
            .map(|s| s.symbol.name.as_str())
            .collect::<Vec<_>>(),
        ["a", "x", "d"]
    );
    opts.to = Some(SymbolRef::named("iso"));
    assert!(!index.trace(opts.clone())?.found);
    opts.to = None;
    opts.max_nodes = Some(5);
    let tree = index.trace(opts)?;
    assert!(tree.truncated);
    assert_eq!(
        tree.steps
            .iter()
            .map(|s| s.symbol.name.as_str())
            .collect::<Vec<_>>(),
        ["a", "b", "c", "d", "sink"]
    );
    let mut rel = RelationsOptions::symbol("sink")
        .direction(Direction::Both)
        .limit(2);
    let sink = index.relations(rel.clone())?;
    assert_eq!(sink.edges.len(), 2);
    assert!(!sink.truncated);
    rel.target = Target::Symbol("d".into());
    assert!(index.relations(rel.clone())?.truncated);
    let exact = index.relations(rel.clone().limit(4))?;
    rel.limit = None;
    let both = index.relations(rel)?;
    assert_eq!(
        both.edges
            .iter()
            .map(|e| (e.line, e.col))
            .collect::<Vec<_>>(),
        [
            (Some(3), Some(1)),
            (Some(4), Some(1)),
            (Some(5), Some(1)),
            (Some(5), Some(2))
        ]
    );
    assert!(!both.truncated);
    assert_eq!(exact.edges, both.edges);
    assert!(!exact.truncated);

    let file = RelationsOptions::file("g.ts").kinds([EdgeKind::Call]);
    let all = index.relations(file.clone())?;
    assert_eq!(all.edges.len(), 10);
    let file = file.direction(Direction::Both);
    for limit in [10, 11] {
        let result = index.relations(file.clone().limit(limit))?;
        assert_eq!(result.edges, all.edges);
        assert!(!result.truncated);
    }
    let capped = index.relations(file.limit(9))?;
    assert_eq!(capped.edges, all.edges[..9]);
    assert!(capped.truncated);

    let cycle = RelationsOptions::symbol("a")
        .direction(Direction::Both)
        .depth(2);
    let tight = index.relations(cycle.clone().limit(2))?;
    assert_eq!(tight.depth_used, 1);
    assert!(tight.truncated);
    let odd = index.relations(cycle.limit(3))?;
    assert_eq!(
        odd.edges
            .iter()
            .map(|e| (e.line, e.col, e.hop))
            .collect::<Vec<_>>(),
        [
            (Some(2), Some(2), Some(1)),
            (Some(1), Some(1), Some(2)),
            (Some(1), Some(2), Some(1)),
        ]
    );
    assert!(odd.truncated);
    Ok(())
}

#[test]
fn symbolic_same_line_owners_diamond_cycles_and_missing_sites() -> Result<()> {
    let (_path,index)=fixture(
        "INSERT INTO files(path,language,hash,size_bytes,line_count,source) VALUES ('one.ts','ts','',1,1,'x');
         WITH ids(id) AS (VALUES ('a'),('b'),('c'),('d'),('e'),('isolated'))
         INSERT INTO symbols(id,scip_id,file_path,name,qualified_name,kind,
             start_line,start_col,end_line,end_col,selection_line,selection_col)
           SELECT id,id,'one.ts',id,id,'function',1,1,1,1,1,1 FROM ids;
         WITH pairs(a,b) AS (VALUES ('a','b'),('a','c'),('b','d'),('c','d'),('d','e'),('e','d'),('a','b'))
         INSERT INTO edges(source_id,target_id,kind,source_file,target_name)
           SELECT a,b,'call','one.ts',b FROM pairs;"
    );
    let view = index.snapshot()?;
    let partition = ["a", "b", "c", "d", "e", "isolated"]
        .into_iter()
        .fold(Partition::new(), |p, id| {
            p.group(id, Scope::new().symbol(id))
        });
    let resolved = view.resolve_partition(&partition)?;
    assert!(
        matches!(resolved.owner_at("one.ts",1),Err(Error::InvalidPartition(d)) if d[0].code=="ambiguousSite")
    );
    let graph = resolved.dependency_graph(&Default::default())?;
    let id = |s: &str| VertexId::Group(s.try_into().unwrap());
    assert_eq!(graph.direct_dependencies(&id("a"))?, [id("b"), id("c")]);
    assert_eq!(
        graph.dependencies_of("a")?,
        [id("b"), id("c"), id("d"), id("e")]
    );
    assert_eq!(
        graph.dependents_of("d")?,
        [id("a"), id("b"), id("c"), id("e")]
    );
    assert_eq!(graph.cyclic_components(), [vec![id("d"), id("e")]]);
    let dag = graph.condensation();
    assert_eq!(dag.components.len(), 5);
    for (a, b) in dag.edges {
        let position = |i| dag.dependency_order.iter().position(|&n| n == i).unwrap();
        assert!(position(b) < position(a));
    }
    let mut n = 0;
    resolved.scan_dependency_evidence(
        &Default::default(),
        &Endpoint::group("a")?,
        &Endpoint::group("b")?,
        10,
        |batch| {
            for e in batch {
                assert_eq!((e.line, e.col), (None, None));
                n += 1;
            }
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert_eq!(n, 2);
    Ok(())
}

#[test]
fn deep_dependency_chain_and_no_transitive_closure() -> Result<()> {
    let (_path,index)=fixture(
        "INSERT INTO files(path,language,hash,size_bytes,line_count,source) VALUES ('chain.ts','ts','',1,1,'g');
         WITH RECURSIVE ids(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM ids WHERE i<10000)
         INSERT INTO symbols(id,scip_id,file_path,name,qualified_name,kind,
             start_line,start_col,end_line,end_col,selection_line,selection_col)
           SELECT i,i,'chain.ts',i,i,'function',1,1,1,1,1,1 FROM ids;
         INSERT INTO edges(source_id,target_id,kind,source_file,target_name,line)
           SELECT id,id+1,'call','chain.ts',id+1,1 FROM symbols WHERE id!='10000';"
    );
    let graph = index
        .snapshot()?
        .dependency_graph(&Projection::Symbol, &Default::default())?;
    let order = graph.dependency_order();
    assert_eq!(order.len(), 10001);
    assert_eq!(order[0], [VertexId::Symbol("10000".into())]);
    assert_eq!(graph.transitive_dependents(&order[0][0])?.len(), 10000);
    Ok(())
}

fn repeated_calls(n: usize) -> Result<()> {
    let (_path,index)=fixture(&format!(
        "INSERT INTO files(path,language,hash,size_bytes,line_count,source) VALUES ('one.ts','ts','',1,2,'x');
         WITH ids(id,i) AS (VALUES ('a',1),('b',2))
         INSERT INTO symbols(id,scip_id,file_path,name,qualified_name,kind,
             start_line,start_col,end_line,end_col,selection_line,selection_col)
           SELECT id,id,'one.ts',id,id,'function',i,1,i,1,i,1 FROM ids;
         WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<{n})
         INSERT INTO edges(source_id,target_id,kind,source_file,target_name,line,col,roles)
           SELECT 'a','b','call','one.ts','b',1,1,8 FROM ids;"
    ));
    let view = index.snapshot()?;
    let started = std::time::Instant::now();
    let resolved = view.resolve_partition(
        &Partition::new()
            .group("a", Scope::new().lines("one.ts", 1..=1))
            .group("b", Scope::new().lines("one.ts", 2..=2)),
    )?;
    let graph = resolved.dependency_graph(&Default::default())?;
    assert_eq!((graph.nodes().len(), graph.edges().len()), (2, 1));
    assert_eq!(graph.edges()[0].counts.weight, n as u64);
    let aggregated = started.elapsed();
    let mut seen = 0;
    resolved.scan_dependency_evidence(
        &Default::default(),
        &Endpoint::group("a")?,
        &Endpoint::group("b")?,
        128,
        |batch| {
            assert!(batch.len() <= 128);
            assert!(batch.iter().all(|e| e.roles == 8 && e.col == Some(1)));
            seen += batch.len();
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert_eq!(seen, n);
    eprintln!(
        "{n} occurrences: graph {aggregated:?}, graph plus evidence {:?}",
        started.elapsed()
    );
    Ok(())
}

#[test]
fn repeated_5001() -> Result<()> {
    repeated_calls(5001)
}

#[test]
fn repeated_50001() -> Result<()> {
    repeated_calls(50001)
}

#[test]
fn unbounded_search_rank_ties_and_deep_traversal() -> Result<()> {
    let (_path, index) = fixture(
        "INSERT INTO files(path,language,hash,size_bytes,line_count,source) VALUES ('chain.ts','ts','',1,1,'g');
         WITH RECURSIVE ids(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM ids WHERE i<220)
         INSERT INTO symbols(id,scip_id,file_path,name,qualified_name,tokens,kind,
             start_line,start_col,end_line,end_col,selection_line,selection_col)
           SELECT 'n'||i,'n'||i,'chain.ts','handleItem_'||i,printf('handleItem_%03d',i),'handle item','function',1,1,1,1,1,1 FROM ids;
         UPDATE symbols SET name='needle', qualified_name='needle', tokens='needle' WHERE id='n0';
         UPDATE symbols SET name='needleWork', qualified_name='needleWork', tokens='needle work' WHERE id='n1';
         UPDATE symbols SET documentation='needle' WHERE id='n2';
         WITH RECURSIVE ids(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM ids WHERE i<219)
         INSERT INTO edges(source_id,target_id,kind,source_file,target_name,line)
           SELECT 'n'||i,'n'||(i+1),'call','chain.ts','n'||(i+1),i+1 FROM ids;"
    );
    let ranked = index.search(SearchOptions::new("needle"))?;
    assert_eq!(
        ranked
            .symbols
            .iter()
            .map(|s| s.id.as_ref())
            .collect::<Vec<_>>(),
        ["n0", "n1", "n2"]
    );
    assert!(ranked.symbols[1].score < 100.0 && ranked.symbols[1].score > ranked.symbols[2].score);
    let bounded = index.search(serde_json::from_value::<SearchOptions>(
        json!({"query":"handleItem"}),
    )?)?;
    assert_eq!(bounded.symbols.len(), 20);
    assert_eq!(bounded.symbols[0].id.as_ref(), "n3");
    assert_eq!(bounded.symbols[1].id.as_ref(), "n4");
    let all = index.search(serde_json::from_value::<SearchOptions>(
        json!({"query":"handleItem", "limit":null}),
    )?)?;
    assert_eq!(all.symbols.len(), 219);
    let split = index.search(SearchOptions::new("needleWorkMissing"))?;
    assert_eq!(split.symbols[0].name, "needleWork");
    for term in [
        "\"needle\"",
        "a OR b",
        "NEAR(a, b)",
        "foo-bar:baz*",
        "((( )))",
    ] {
        index.search(SearchOptions::new(term))?;
    }
    let mut rel = RelationsOptions::symbol("needle")
        .depth(None)
        .direction(Direction::Outgoing);
    let bounded = index.relations(rel.clone())?;
    assert_eq!((bounded.edges.len(), bounded.truncated), (200, true));
    let exact = index.relations(rel.clone().limit(220))?;
    assert_eq!((exact.edges.len(), exact.truncated), (220, false));
    rel.limit = None;
    let deep = index.relations(rel)?;
    assert_eq!((deep.depth_used, deep.truncated), (220, false));
    let mut path = TraceOptions::new(SymbolRef::named("needle"));
    path.to = Some(SymbolRef::Id { id: "n220".into() });
    path.max_depth = None;
    assert_eq!(index.trace(path)?.steps.len(), 221);
    Ok(())
}

#[test]
fn query_builders_reject_zero_caps() {
    let (_path, index) = fixture("");
    let view = index.snapshot().unwrap();
    assert!(matches!(
        view.search(SearchOptions::new("run").limit(0)),
        Err(Error::Invalid(_))
    ));
    for options in [
        RelationsOptions::symbol("run").limit(0),
        RelationsOptions::symbol("run").depth(0),
    ] {
        assert!(matches!(view.relations(options), Err(Error::Invalid(_))));
    }
    for options in [
        TraceOptions::from(ShortestPath::new("run", "check").max_depth(0)),
        CallTree::new("run").max_nodes(0).into(),
        CallTree::new("run").with_source(0).into(),
    ] {
        assert!(matches!(view.trace(options), Err(Error::Invalid(_))));
    }
}

#[test]
fn empty_index_and_missing_selectors() -> Result<()> {
    let (_path, index) = fixture("");
    let overview = index.overview(Default::default())?;
    assert!(overview.hubs.is_empty() && overview.directories.is_empty());
    assert_eq!(overview.coverage_percent, 0.0);
    assert_eq!(
        index.file_graph(Default::default())?,
        FileGraphResult::default()
    );
    assert!(serde_json::from_value::<RelationsOptions>(json!({})).is_err());
    assert!(serde_json::from_value::<SourceOptions>(json!({})).is_err());
    assert!(matches!(
        index.trace(TraceOptions::new(SymbolRef::Id { id: "missing".into() })),
        Err(Error::SymbolNotFound(message)) if message == "No symbol found with id \"missing\""
    ));
    Ok(())
}

#[test]
fn missing_checkout_crlf_unicode_empty_and_errors() -> Result<()> {
    let (_path, index) = fixture(
        "INSERT INTO files(path,language,hash,size_bytes,line_count,source) VALUES
         ('empty.ts','ts','',0,0,''),
         ('missing/α.ts','ts','',10,3,'one'||char(13,10)||'🦀'||char(13,10)||'three'||char(10));",
    );
    let options = SourceOptions {
        start_line: Some(2),
        end_line: Some(1),
        context_lines: 1,
        ..SourceOptions::file(format!("{}/missing/α.ts", env!("CARGO_MANIFEST_DIR")))
    };
    assert_eq!(index.source(options)?.content, "one\n🦀\nthree");
    let empty = index.source(SourceOptions::file("empty.ts"))?;
    assert_eq!(
        (empty.start_line, empty.end_line, empty.total_lines),
        (1, 0, 0)
    );
    assert_eq!(
        index.inspect_file("lost.ts").unwrap_err().to_string(),
        "File not found in index: \"lost.ts\""
    );
    let bad = SymbolRef::Name {
        name: " foo ".into(),
        path: Some("missing/α.ts".into()),
        kind: Some(SymbolKind::Class),
    };
    assert_eq!(
        index
            .inspect_symbol(bad, Default::default())
            .unwrap_err()
            .to_string(),
        "No symbol found matching \"foo\" in \"missing/α.ts\" (kind: class)"
    );
    let zero = index.overview(OverviewOptions {
        language: Some("python".into()),
        ..Default::default()
    })?;
    assert_eq!((zero.files, zero.coverage_percent), (0, 0.0));
    Ok(())
}
