use super::*;
use crate::{Error, Snapshot};
use rusqlite::{Connection, params};

fn fixture() -> Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("PRAGMA foreign_keys=ON; BEGIN")?;
    db.execute_batch(include_str!("../schema.sql"))?;
    Ok(db)
}

fn file(db: &Connection, path: &str, lines: usize) -> Result<()> {
    db.execute(
        "INSERT INTO files(path, language, hash, size_bytes, line_count, source)
         VALUES (?1, 'typescript', 'h', 0, ?2, '')",
        params![path, lines],
    )?;
    Ok(())
}

fn symbol(
    db: &Connection,
    path: &str,
    id: &str,
    start: usize,
    end: usize,
    parent: Option<&str>,
) -> Result<()> {
    db.execute(
        "INSERT INTO symbols(id, scip_id, file_path, name, qualified_name, kind,
         start_line, start_col, end_line, end_col, selection_line, selection_col, parent_id)
         VALUES (?1, ?1, ?2, ?1, ?1, 'function', ?3, 1, ?4, 1, ?3, 1, ?5)",
        params![id, path, start, end, parent],
    )?;
    Ok(())
}

fn edge(db: &Connection, from: &str, to: &str, kind: &str, count: usize) -> Result<()> {
    let mut stmt = db.prepare_cached(
        "INSERT INTO edges(source_id, source_file, target_id, target_name, kind)
         SELECT id, file_path, ?2, ?2, ?3 FROM symbols WHERE id = ?1",
    )?;
    for _ in 0..count {
        assert_eq!(stmt.execute([from, to, kind])?, 1);
    }
    Ok(())
}

fn clique(db: &Connection, members: &[String], count: usize) -> Result<()> {
    for from in members {
        for to in members {
            if from != to {
                edge(db, from, to, "call", count)?;
            }
        }
    }
    Ok(())
}

fn build(db: Connection) -> Result<Snapshot> {
    rebuild(&db)?;
    db.execute_batch("COMMIT; PRAGMA query_only=ON")?;
    Ok(Snapshot {
        db,
        cancel: Default::default(),
    })
}

fn children(snapshot: &Snapshot, id: &str) -> Result<CommunityGraphResult> {
    snapshot.community_graph(CommunityGraphOptions {
        parent_id: Some(id.to_owned()),
        ..Default::default()
    })
}

#[test]
fn empty_scope_and_missing_ids() -> Result<()> {
    let snapshot = build(fixture()?)?;
    let root = snapshot.community_graph(Default::default())?;
    assert!(root.nodes.is_empty() && root.edges.is_empty() && root.scope.is_empty());
    assert_eq!(root.totals, CommunityGraphTotals::default());
    assert!(matches!(
        children(&snapshot, "missing"),
        Err(Error::CommunityNotFound(_))
    ));
    assert_eq!(
        snapshot
            .resolve_community("missing", Default::default())
            .unwrap_err()
            .to_string(),
        "Community not found: missing"
    );
    Ok(())
}

#[test]
fn utf16_order_and_merged_intervals() {
    assert!(compare_text("\u{10000}", "\u{e000}").is_lt());
    let span = |start, end| CommunityLineRange { start, end };
    let spans = vec![
        span(10, 15),
        span(0, 3),
        span(4, 6),
        span(12, 13),
        span(16, 25),
        span(9, 2),
    ];
    assert_eq!(
        merge_ranges(spans, 20),
        (vec![span(1, 6), span(10, 20)], 17)
    );
    assert_eq!(merge_ranges(vec![span(1, 5)], 0), (vec![], 0));
}

#[test]
fn split_file_rolls_up_nested_calls_and_keeps_disjoint_ranges_when_capped() -> Result<()> {
    let db = fixture()?;
    let path = "src/god.ts";
    file(&db, path, 200)?;
    for (id, start, end, parent) in [
        ("OrderSvc", 0, 50, None),
        ("OrderSvc.run", 10, 30, Some("OrderSvc")),
        ("parseOrder", 51, 90, None),
        ("orderConst", 92, 95, None),
        ("AuthSvc", 110, 155, None),
        ("AuthSvc.check", 120, 145, Some("AuthSvc")),
        ("hashPass", 160, 999, None),
    ] {
        symbol(&db, path, id, start, end, parent)?;
    }
    for (from, to) in [
        ("OrderSvc.run", "parseOrder"),
        ("parseOrder", "OrderSvc"),
        ("AuthSvc.check", "hashPass"),
        ("hashPass", "AuthSvc"),
        ("orderConst", "external"),
    ] {
        edge(&db, from, to, "call", 1)?;
    }
    let snapshot = build(db)?;
    let root = snapshot.community_graph(Default::default())?;
    assert_eq!(root.totals.files, 1);
    assert_eq!(root.totals.symbols, 5);
    assert_eq!(root.totals.lines, 181);
    assert_eq!(root.nodes.len(), 2);
    assert_eq!(root.nodes[0].id, "c-0aead96fb7e37ba7");
    assert_eq!(root.nodes[1].id, "c-ad71c93765382ec0");
    let id = &root.nodes[0].id;
    let bulk = snapshot
        .resolve_communities(&root.nodes.iter().map(|n| n.id.clone()).collect::<Vec<_>>())?;
    assert_eq!(bulk[id].source_lines, 94);
    assert_eq!(bulk[id].ranges.len(), 2);
    assert!(bulk[id].symbols.contains(&"OrderSvc.run".into()));
    assert!(!bulk[id].symbols.contains(&"AuthSvc".into()));
    let projection = crate::Projection::Community { parent_id: None };
    let graph = snapshot.dependency_graph(&projection, &Default::default())?;
    assert_eq!(graph.external().weight, 1);
    assert_eq!(graph.total().weight, 5);
    assert!(graph.edges().is_empty());
    let full = snapshot.resolve_community(id, Default::default())?;
    assert_eq!(full.kind, CommunityNodeKind::SymbolSlice);
    assert_eq!(
        full.symbols
            .iter()
            .map(|s| s.id.as_ref())
            .collect::<Vec<_>>(),
        ["OrderSvc", "parseOrder", "orderConst"]
    );
    assert_eq!(full.symbols[0].start_line, 1);
    assert_eq!(full.partial_files[0].owned_lines, 94);
    assert_eq!(
        serde_json::to_value(&full)?["partialFiles"][0]["ranges"],
        serde_json::json!([
            {"start":1,"end":90}, {"start":92,"end":95}
        ])
    );
    for limit in [Some(0), Some(2), None] {
        let result = snapshot.resolve_community(
            id,
            ResolveCommunityOptions {
                max_symbols: limit,
                ..Default::default()
            },
        )?;
        assert_eq!(result.symbols.len(), limit.unwrap_or(3));
        assert_eq!(result.truncated_symbols, limit.is_some());
        assert_eq!(result.partial_files, full.partial_files);
    }
    let omit =
        snapshot.resolve_community(id, serde_json::from_str(r#"{"includeSymbols":false}"#)?)?;
    assert!(omit.symbols.is_empty() && !omit.truncated_symbols);
    assert_eq!(omit.partial_files, full.partial_files);
    let other = snapshot.resolve_community(&root.nodes[1].id, Default::default())?;
    assert_eq!(other.symbols[1].end_line, 200);
    Ok(())
}

#[test]
fn oriented_weights_are_scoped_to_the_lowest_common_ancestor() -> Result<()> {
    let db = fixture()?;
    for d in 0..3 {
        for s in 0..3 {
            let mut group = Vec::new();
            for k in 0..4 {
                let path = format!("d{d}/s{s}/f{k}.ts");
                let id = format!("d{d}_s{s}_{k}");
                file(&db, &path, 20)?;
                symbol(&db, &path, &id, 1, 20, None)?;
                group.push(id);
            }
            clique(&db, &group, 6)?;
        }
        for k in 0..2 {
            let id = |s| format!("d{d}_s{s}_{k}");
            edge(&db, &id(0), &id(1), "call", 2)?;
            edge(&db, &id(1), &id(2), "call", 2 - k)?;
            edge(&db, &id(2), &id(0), "call", 1)?;
        }
    }
    edge(&db, "d0_s0_0", "d1_s0_0", "reference", 3)?;
    edge(&db, "d1_s2_0", "d2_s0_0", "reference", 1)?;
    let snapshot = Snapshot {
        db,
        cancel: Default::default(),
    };
    rebuild(&snapshot.db)?;
    let first = snapshot.community_graph(Default::default())?;
    let snapshot = build(snapshot.db)?;
    let root = snapshot.community_graph(Default::default())?;
    assert_eq!(first, root);
    // IDs and orientations from the same fixture at 6eecd02.
    let [d0, d1, d2] = [
        "c-76bfcde24907f567",
        "c-c3df6d87ab48e986",
        "c-db0da287aa39ec9b",
    ];
    let link = |from: &str, to: &str, weight| CommunityGraphEdge {
        from: from.into(),
        to: to.into(),
        weight,
    };
    assert_eq!(root.nodes.len(), 3);
    assert_eq!(root.edges, [link(d0, d1, 3), link(d1, d2, 1)]);
    assert_eq!(
        root.nodes[0].hub_symbols,
        ["d0_s1_0", "d0_s1_1", "d0_s2_0", "d0_s0_0", "d0_s0_1"]
    );
    assert_eq!(root.totals.lines, 720);
    let limited = snapshot.community_graph(serde_json::from_str(r#"{"maxEdges":1}"#)?)?;
    assert!(limited.truncated_edges && !limited.truncated_nodes);
    assert_eq!(limited.totals, root.totals);
    assert_eq!(limited.edges, [link(d0, d1, 3)]);
    let single =
        snapshot.community_graph(serde_json::from_str(r#"{"maxEdges":0,"maxNodes":0}"#)?)?;
    assert!(single.truncated_nodes && !single.truncated_edges);
    assert_eq!(single.nodes.len(), 1);
    assert!(single.edges.is_empty());

    let sub = children(&snapshot, d0)?;
    let [s0, s1, s2] = [
        "c-e9eb63ece422e1a5",
        "c-652ce1d3763b6a61",
        "c-6ca5ccd1ff1537b7",
    ];
    assert_eq!(
        sub.edges,
        [link(s0, s1, 4), link(s1, s2, 3), link(s2, s0, 2)]
    );
    assert_eq!(sub.totals.lines, 240);
    assert_eq!(sub.totals.files, 12);
    assert_eq!(
        snapshot
            .resolve_community(d0, Default::default())?
            .whole_files
            .len(),
        12
    );
    let leaf = children(&snapshot, s0)?;
    assert!(leaf.nodes.is_empty() && leaf.edges.is_empty());
    assert_eq!(
        leaf.scope
            .iter()
            .map(|c| c.label.as_str())
            .collect::<Vec<_>>(),
        ["d0", "d0/s0"]
    );
    assert_eq!(leaf.totals.symbols, 4);
    Ok(())
}

#[test]
fn unbalanced_hierarchy_has_bottom_up_levels_and_additive_totals() -> Result<()> {
    let db = fixture()?;
    file(&db, "standalone/alone.ts", 15)?;
    symbol(&db, "standalone/alone.ts", "alone_fn", 1, 15, None)?;
    for d in 0..3 {
        let mut subgroups = Vec::new();
        for s in 0..3 {
            let mut leaves = Vec::new();
            for l in 0..3 {
                let mut group = Vec::new();
                for k in 0..4 {
                    let path = format!("d{d}/s{s}/l{l}/f{k}.ts");
                    let id = format!("d{d}_s{s}_l{l}_f{k}");
                    file(&db, &path, 20)?;
                    symbol(&db, &path, &id, 1, 20, None)?;
                    group.push(id);
                }
                clique(&db, &group, 6)?;
                leaves.push(group.remove(0));
            }
            clique(&db, &leaves, 2)?;
            subgroups.push(leaves.remove(0));
        }
        clique(&db, &subgroups, 1)?;
    }
    clique(&db, &["d0_s0_l0_f0".into(), "d1_s0_l0_f0".into()], 1)?;
    let snapshot = build(db)?;
    let root = snapshot.community_graph(Default::default())?;
    assert!(root.level >= 2);
    let alone = root
        .nodes
        .iter()
        .find(|n| n.label == "standalone/alone.ts")
        .unwrap();
    assert!(!alone.can_drill_down);
    assert_eq!(alone.level, 0);
    let branch = root.nodes.iter().find(|n| n.level >= 2).unwrap();
    let mid = children(&snapshot, &branch.id)?;
    assert_eq!(
        mid.nodes.iter().map(|n| n.total_lines).sum::<usize>(),
        branch.total_lines
    );
    let child = mid.nodes.iter().find(|n| n.can_drill_down).unwrap();
    let leaves = children(&snapshot, &child.id)?;
    assert_eq!(leaves.scope[0].id, branch.id);
    assert_eq!(leaves.scope[1].id, child.id);
    assert_eq!(leaves.level, child.level - 1);
    assert!(leaves.nodes.len() >= 2);
    Ok(())
}

#[test]
fn isolated_symbols_choose_the_nearest_fixed_anchor_without_cascading() -> Result<()> {
    let db = fixture()?;
    file(&db, "split.ts", 200)?;
    for (id, start, end) in [
        ("top", 1, 10),
        ("d1", 30, 32),
        ("d2", 70, 72),
        ("d3", 110, 112),
        ("d4", 140, 142),
        ("d5", 162, 164),
        ("bottom", 190, 200),
    ] {
        symbol(&db, "split.ts", id, start, end, None)?;
    }
    for anchor in ["top", "bottom"] {
        let mut group = vec![anchor.to_owned()];
        for i in 1..=2 {
            let id = format!("{anchor}{i}");
            let path = format!("{id}.ts");
            file(&db, &path, 30)?;
            symbol(&db, &path, &id, 1, 30, None)?;
            group.push(id);
        }
        clique(&db, &group, 2)?;
    }
    let snapshot = build(db)?;
    let root = snapshot.community_graph(Default::default())?;
    assert_eq!(root.nodes.len(), 2);
    for node in root.nodes {
        let result = snapshot.resolve_community(&node.id, Default::default())?;
        let ids: Vec<_> = result
            .symbols
            .iter()
            .filter(|s| s.file_path == "split.ts")
            .map(|s| s.id.as_ref())
            .collect();
        if result.whole_files[0] == "top1.ts" {
            assert_eq!(ids, ["top", "d1", "d2"]);
        } else {
            assert_eq!(ids, ["d3", "d4", "d5", "bottom"]);
        }
    }
    Ok(())
}

#[test]
fn repeated_calls_to_a_shared_hub_do_not_merge_unrelated_cliques() -> Result<()> {
    let db = fixture()?;
    file(&db, "src/logger.ts", 30)?;
    symbol(&db, "src/logger.ts", "log_info", 1, 30, None)?;
    for domain in ["auth", "billing", "search"] {
        let mut group = Vec::new();
        for i in 1..=4 {
            let id = format!("{domain}_{i}");
            let path = format!("src/{id}.ts");
            file(&db, &path, 25)?;
            symbol(&db, &path, &id, 1, 25, None)?;
            edge(&db, &id, "log_info", "call", 5)?;
            group.push(id);
        }
        clique(&db, &group, 1)?;
    }
    let snapshot = build(db)?;
    let root = snapshot.community_graph(Default::default())?;
    assert!(root.nodes.len() >= 3);
    for node in root.nodes {
        let result = snapshot.resolve_community(&node.id, Default::default())?;
        let members: Vec<_> = result
            .whole_files
            .iter()
            .filter(|p| p.as_str() != "src/logger.ts")
            .collect();
        if let Some(path) = members.first() {
            let prefix = path.split('_').next().unwrap();
            assert_eq!(members.len(), 4);
            assert!(members.iter().all(|p| p.starts_with(prefix)));
        }
    }
    Ok(())
}

#[test]
fn disconnected_roots_ascend_directories_and_keep_zero_symbol_files() -> Result<()> {
    let db = fixture()?;
    for package in ["pkg_a", "pkg_b"] {
        for i in 0..15 {
            file(&db, &format!("{package}/sub_{i:02}/empty.ts"), 10)?;
        }
    }
    let snapshot = build(db)?;
    let root = snapshot.community_graph(Default::default())?;
    assert_eq!(root.nodes.len(), 4);
    assert_eq!(root.totals.files, 30);
    assert_eq!(root.totals.symbols, 0);
    let mut seen = std::collections::HashSet::new();
    for node in root.nodes {
        let result = snapshot.resolve_community(&node.id, Default::default())?;
        let package = result.whole_files[0].split('/').next().unwrap();
        assert!(
            result
                .whole_files
                .iter()
                .all(|path| path.starts_with(package))
        );
        assert!(result.symbols.is_empty() && result.partial_files.is_empty());
        seen.extend(result.whole_files);
    }
    assert_eq!(seen.len(), 30);
    Ok(())
}

#[test]
fn module_links_and_deduplicated_imports_anchor_files_without_real_symbol_edges() -> Result<()> {
    let db = fixture()?;
    for path in ["entry.ts", "service.ts", "barrel.ts", "other.ts"] {
        file(&db, path, 60)?;
    }
    symbol(&db, "entry.ts", "helperA", 1, 10, None)?;
    symbol(&db, "entry.ts", "helperB", 11, 20, None)?;
    symbol(&db, "service.ts", "VERSION", 1, 3, None)?;
    symbol(&db, "service.ts", "run", 10, 50, None)?;
    symbol(&db, "other.ts", "other", 1, 30, None)?;
    db.execute_batch(
        "INSERT INTO edges(source_file, target_id, target_name, kind)
         VALUES ('entry.ts', 'run', 'run', 'call');
         INSERT INTO file_imports(source_file, target_file, raw_specifier)
         VALUES ('barrel.ts', 'service.ts', 'service'), ('barrel.ts', 'service.ts', './service')",
    )?;
    let snapshot = build(db)?;
    let root = snapshot.community_graph(Default::default())?;
    assert_eq!(root.nodes.len(), 2);
    let service = snapshot.resolve_community(&root.nodes[0].id, Default::default())?;
    assert_eq!(service.whole_files, ["barrel.ts", "entry.ts", "service.ts"]);
    assert_eq!(service.hub_symbols[0], "run");
    assert_eq!(service.symbols.len(), 4);
    Ok(())
}

#[test]
fn cross_file_parents_preserve_methods_but_not_nested_locals() -> Result<()> {
    let db = fixture()?;
    for (file_a, file_b, name) in [
        ("go/types.go", "go/handlers.go", "Server"),
        ("cpp/foo.h", "cpp/foo.cpp", "Foo"),
    ] {
        file(&db, file_a, 40)?;
        file(&db, file_b, 90)?;
        let a = format!("{name}.a");
        let b = format!("{name}.b");
        let inner = format!("{name}.a.inner");
        symbol(&db, file_a, name, 1, 25, None)?;
        symbol(&db, file_b, &a, 1, 40, Some(name))?;
        symbol(&db, file_b, &b, 45, 85, Some(name))?;
        symbol(&db, file_b, &inner, 10, 20, Some(&a))?;
        edge(&db, &inner, &b, "call", 1)?;
    }
    let snapshot = build(db)?;
    let root = snapshot.community_graph(Default::default())?;
    assert_eq!(root.nodes.len(), 2);
    assert_eq!(root.totals.symbols, 6);
    let members = snapshot.resolve_scope(&crate::Scope::new().symbol("Foo.a"))?;
    assert_eq!(
        members.symbols,
        [SymbolId::from("Foo.a"), SymbolId::from("Foo.a.inner")]
    );
    let decls = snapshot.declarations(&crate::Scope::new().file("cpp/foo.cpp"), true)?;
    assert_eq!(decls.len(), 2);
    let graph = snapshot.dependency_graph(&crate::Projection::TopLevel, &Default::default())?;
    assert_eq!(graph.edges().len(), 2);
    assert_eq!(graph.total().weight, 2);
    for node in root.nodes {
        let result = snapshot.resolve_community(&node.id, Default::default())?;
        assert_eq!(result.symbols.len(), 3);
        assert_eq!(result.whole_files.len(), 2);
        assert!(result.symbols.iter().all(|s| !s.id.ends_with(".inner")));
        if result.whole_files[0] == "cpp/foo.cpp" {
            assert_eq!(result.label, "foo");
        } else {
            assert_eq!(result.whole_files, ["go/handlers.go", "go/types.go"]);
        }
    }
    Ok(())
}
