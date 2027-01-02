use lore::*;
use rusqlite::Connection;
use serde_json::json;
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
    let src = index.source(SourceOptions {
        symbol_id: Some(hit.symbol.id.clone()),
        start_line: Some(9),
        end_line: Some(9),
        context_lines: 1,
        ..Default::default()
    })?;
    assert_eq!((src.start_line, src.end_line), (8, 10));
    assert_eq!(src.symbol.unwrap().id, hit.symbol.id);

    let search = index.search(SearchOptions::new("JwtAuth::verify"))?;
    assert_eq!(search.symbols[0].score, 100.0);
    assert_eq!(search.symbols[0].id, hit.symbol.id);
    assert_eq!(
        serde_json::to_value(&search)?["symbols"][0]["qualifiedName"],
        "JwtAuth.verify"
    );
    let filtered = index.search(SearchOptions {
        path_prefix: Some("src/auth.ts".into()),
        kind: Some("method".into()),
        language: Some("typescript".into()),
        ..SearchOptions::new("JwtAuth::verify")
    })?;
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
    let mut trace = TraceOptions::new(SymbolRef::named("run"));
    trace.to = Some(SymbolRef::named("validateFormat"));
    trace.include_source = true;
    trace.max_source_lines = 1;
    let trace = index.trace(trace)?;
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
    let rel = index.relations(RelationsOptions {
        file: Some("src_other/entry.ts".into()),
        direction: Direction::Outgoing,
        include_external: true,
        depth: 2,
        ..Default::default()
    })?;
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
    let file_calls = index.relations(RelationsOptions {
        file: Some("src/my_pkg/a.ts".into()),
        direction: Direction::Both,
        kinds: vec![EdgeKind::Call],
        ..Default::default()
    })?;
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
    opts.max_nodes = 5;
    let tree = index.trace(opts)?;
    assert!(tree.truncated);
    assert_eq!(
        tree.steps
            .iter()
            .map(|s| s.symbol.name.as_str())
            .collect::<Vec<_>>(),
        ["a", "b", "c", "d", "sink"]
    );
    let mut rel = RelationsOptions {
        symbol: Some(SymbolRef::named("sink")),
        direction: Direction::Both,
        limit: Some(2),
        ..Default::default()
    };
    let sink = index.relations(rel.clone())?;
    assert_eq!(sink.edges.len(), 2);
    assert!(!sink.truncated);
    rel.symbol = Some(SymbolRef::named("d"));
    assert!(index.relations(rel.clone())?.truncated);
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
    Ok(())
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
    let bounded = index.search(serde_json::from_value(json!({"query":"handleItem"}))?)?;
    assert_eq!(bounded.symbols.len(), 20);
    assert_eq!(bounded.symbols[0].id.as_ref(), "n3");
    assert_eq!(bounded.symbols[1].id.as_ref(), "n4");
    let all = index.search(serde_json::from_value(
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
    let mut rel = RelationsOptions {
        symbol: Some(SymbolRef::named("needle")),
        depth: 300,
        direction: Direction::Outgoing,
        ..Default::default()
    };
    let bounded = index.relations(rel.clone())?;
    assert_eq!((bounded.edges.len(), bounded.truncated), (200, true));
    rel.limit = None;
    let deep = index.relations(rel)?;
    assert_eq!((deep.depth_used, deep.truncated), (220, false));
    let mut path = TraceOptions::new(SymbolRef::named("needle"));
    path.to = Some(SymbolRef::Id { id: "n220".into() });
    path.max_depth = 220;
    assert_eq!(index.trace(path)?.steps.len(), 221);
    Ok(())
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
    assert_eq!(
        index.relations(Default::default()).unwrap_err().to_string(),
        "Either `symbol` or `file` must be provided to relations()"
    );
    assert_eq!(
        index.source(Default::default()).unwrap_err().to_string(),
        "Either `symbol`, `symbolId`, or `path` must be provided to source()"
    );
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
        path: Some(format!("{}/missing/α.ts", env!("CARGO_MANIFEST_DIR"))),
        start_line: Some(2),
        end_line: Some(1),
        context_lines: 1,
        ..Default::default()
    };
    assert_eq!(index.source(options)?.content, "one\n🦀\nthree");
    let empty = index.source(SourceOptions {
        path: Some("empty.ts".into()),
        ..Default::default()
    })?;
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
        kind: Some("class".into()),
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
