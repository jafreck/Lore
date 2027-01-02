use lore::*;
use std::ops::ControlFlow;
use std::path::Path;
use tempfile::{NamedTempFile, TempPath};

fn golden() -> Result<(TempPath, Snapshot)> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/golden/ts-demo");
    let path = NamedTempFile::new_in(".")?.into_temp_path();
    let build = Indexer::precomputed(&root)
        .db_path(&path)
        .scip_file(root.join("index.scip"))
        .strict(true)
        .run()?;
    Ok((path, Index::open(build.db_path)?.snapshot()?))
}

fn partition() -> Partition {
    Partition::new()
        .group("app", Scope::new().file("src/main.ts"))
        .group("auth", Scope::new().lines("src/auth.ts", 1..=11))
        .group("format", Scope::new().lines("src/auth.ts", 13..=15))
}

fn group(id: &str) -> VertexId {
    VertexId::Group(id.try_into().unwrap())
}

#[test]
fn split_file_reconciles_and_repartitioning_does_not_mutate_the_result() -> Result<()> {
    let (_path, view) = golden()?;
    let resolved = view.resolve_partition(&partition())?;
    let verify = view.resolve_symbol("JwtAuth.verify")?;
    let format = view.resolve_symbol("validateFormat")?;
    assert_eq!(resolved.owner_of(&verify.id)?.unwrap().as_ref(), "auth");
    assert_eq!(
        resolved.owner_at("src/auth.ts", 9)?,
        resolved.owner_of(&verify.id)?
    );
    assert_eq!(resolved.owner_at("src/auth.ts", 12)?, None);
    assert!(resolved.members("missing").is_err());
    let auth = resolved.members("auth")?;
    assert_eq!(
        (
            auth.recognized_files,
            auth.scip_indexed_files,
            auth.source_lines,
            auth.symbols.len()
        ),
        (1, 1, 11, 5)
    );
    let options = DependencyOptions::default().kinds([EdgeKind::Call]);
    let graph = resolved.dependency_graph(&options)?;
    let merged = view
        .resolve_partition(
            &Partition::new()
                .group("auth", Scope::new().file("src/auth.ts"))
                .group("app", Scope::new().community("c-dd7769298424c6f4")),
        )?
        .dependency_graph(&options)?;
    assert_eq!(merged.edges().len(), 1);
    assert_eq!(merged.node(&group("auth"))?.internal.weight, 1);
    assert_eq!(graph.total().weight, 3);
    assert_eq!(graph.node(&group("app"))?.internal.weight, 1);
    assert_eq!(
        graph
            .edges()
            .iter()
            .map(|e| (&e.from, &e.to, e.counts.weight))
            .collect::<Vec<_>>(),
        [
            (&group("app"), &group("auth"), 1),
            (&group("auth"), &group("format"), 1)
        ]
    );
    assert_eq!(
        graph.dependency_order(),
        [
            vec![group("format")],
            vec![group("auth")],
            vec![group("app")]
        ]
    );
    assert_eq!(
        graph.dependents_of("format")?,
        [group("app"), group("auth")]
    );
    assert_eq!(
        graph.dependencies_of("app")?,
        [group("auth"), group("format")]
    );
    assert!(graph.cyclic_components().is_empty());
    assert!(graph.dependents_of("absent").is_err());
    let mut proof = Vec::new();
    resolved.scan_dependency_evidence(
        &options,
        &Endpoint::group("auth")?,
        &Endpoint::group("format")?,
        1,
        |batch| {
            proof.extend(batch);
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert_eq!(proof.len(), 1);
    let site = &proof[0];
    assert_eq!(
        (site.source_file.as_str(), site.line, site.col, site.kind),
        ("src/auth.ts", Some(9), Some(12), EdgeKind::Call)
    );
    assert_eq!(site.source_id.as_ref(), Some(&verify.id));
    assert_eq!(site.target_id, format.id);
    let target = site.target.as_ref().unwrap();
    assert_eq!((target.start_line, target.end_line), (13, 15));
    assert_eq!(
        graph.coverage().uncovered,
        [SourceRange {
            path: "src/auth.ts".into(),
            start: 12,
            end: 12
        }]
    );
    let shuffled = Partition::new()
        .group(
            "format",
            Scope::new()
                .symbol(format.id)
                .lines("./src/auth.ts", 13..=15),
        )
        .group(
            "auth",
            Scope::new()
                .lines("src/auth.ts", 9..=11)
                .lines("src/auth.ts", 1..=8),
        )
        .group(
            "app",
            Scope::new()
                .lines("src/main.ts", 4..=4)
                .file("src\\main.ts"),
        );
    let equivalent = view.dependency_graph(
        &Projection::Partition { groups: shuffled },
        &DependencyOptions::default().kinds([EdgeKind::Call, EdgeKind::Call]),
    )?;
    assert_eq!(
        serde_json::to_vec(&graph)?,
        serde_json::to_vec(&equivalent)?
    );
    assert_ne!(graph.analysis_fingerprint(), merged.analysis_fingerprint());
    Ok(())
}

#[test]
fn diagnostics_are_canonical_and_not_incomplete_coverage() -> Result<()> {
    let (_path, view) = golden()?;
    let class = view.resolve_symbol("JwtAuth")?.id;
    let s = Scope::new().symbol(class.clone());
    let first = Partition::new().group("z", s.clone()).group("a", s.clone());
    let other = Partition::new().group("a", s.clone()).group("z", s.clone());
    let diagnostics = view.validate_partition(&first)?;
    assert_eq!(diagnostics, view.validate_partition(&other)?);
    assert!(
        diagnostics
            .iter()
            .any(|d| d.symbol_id.as_ref() == Some(&class) && d.groups == ["a", "z"])
    );
    assert!(matches!(
        view.resolve_partition(&first),
        Err(Error::InvalidPartition(_))
    ));
    let bad = Partition::new()
        .group(" ", Scope::new())
        .group(
            "bad",
            Scope::new()
                .file("../src/auth.ts")
                .directory("no-such")
                .symbol("missing")
                .community("missing")
                .lines("src/auth.ts", 0..=1)
                .lines("src/auth.ts", 1..=16)
                .lines("src/auth.ts", 8..=10),
        )
        .group("bad", s);
    let diagnostics = view.validate_partition(&bad)?;
    for code in [
        "blankGroup",
        "duplicateGroup",
        "unknownFile",
        "unknownDirectory",
        "unknownSymbol",
        "unknownCommunity",
        "invalidRange",
        "emptySelection",
        "cutDeclaration",
    ] {
        assert!(diagnostics.iter().any(|d| d.code == code), "{code}");
    }
    let cut = diagnostics
        .iter()
        .find(|d| d.code == "cutDeclaration")
        .unwrap();
    assert_eq!(cut.symbol_id.as_ref(), Some(&class));
    assert_eq!(
        cut.expected,
        Some(SourceRange {
            path: "src/auth.ts".into(),
            start: 7,
            end: 11
        })
    );
    let partial = Partition::new().group("auth", Scope::new().lines("src/auth.ts", 1..=11));
    let resolved = view.resolve_partition(&partial)?;
    let graph = resolved.dependency_graph(&DependencyOptions::default().kinds([EdgeKind::Call]))?;
    assert_eq!(graph.external().weight, 0);
    assert_eq!(graph.boundaries().len(), 3);
    let node = graph.node(&group("auth"))?;
    assert_eq!(
        (node.incoming_boundary.weight, node.outgoing_boundary.weight),
        (1, 1)
    );
    assert_eq!(graph.coverage().unassigned_files, ["src/main.ts"]);
    assert!(
        graph
            .coverage()
            .unassigned_symbols
            .contains(&view.resolve_symbol("validateFormat")?.id)
    );
    assert!(
        graph
            .boundaries()
            .iter()
            .any(|b| b.from == Endpoint::Vertex(group("auth"))
                && b.to == Endpoint::Boundary(Boundary::Unassigned))
    );
    Ok(())
}

#[test]
fn touching_scope_projections_and_isolated_files() -> Result<()> {
    let (_path, view) = golden()?;
    let options = DependencyOptions::default()
        .kinds([EdgeKind::Call])
        .scope(Scope::new().file("src/auth.ts"));
    for projection in [
        Projection::File,
        Projection::Directory { depth: 1 },
        Projection::TopLevel,
        Projection::Unit,
        Projection::Community { parent_id: None },
        Projection::Symbol,
        Projection::Partition {
            groups: partition(),
        },
    ] {
        let graph = view.dependency_graph(&projection, &options)?;
        assert_eq!(graph.total().weight, 2);
        assert!(
            graph
                .boundaries()
                .iter()
                .any(|e| e.from == Endpoint::Boundary(Boundary::OutsideScope))
        );
    }
    let root = tempfile::tempdir_in(".")?;
    let db = NamedTempFile::new_in(".")?.into_temp_path();
    for dir in ["src", "src-other"] {
        std::fs::create_dir(root.path().join(dir))?;
        std::fs::write(root.path().join(dir).join("空.ts"), "")?;
    }
    Indexer::precomputed(root.path()).db_path(&db).run()?;
    drop(root);
    let view = Index::open(&db)?.snapshot()?;
    let scope = Scope::new().directory("src");
    let selected = view.resolve_scope(&scope)?;
    assert_eq!(selected.files, ["src/空.ts"]);
    assert_eq!(selected.source_lines, 0);
    let p = Partition::new().group("empty", scope);
    let graph = view
        .resolve_partition(&p)?
        .dependency_graph(&Default::default())?;
    assert_eq!(graph.dependency_order(), [vec![group("empty")]]);
    assert_eq!(graph.coverage().unindexed_files.len(), 2);
    assert!(
        view.resolve_partition(&p.group("again", Scope::new().file("src/空.ts")))
            .is_err()
    );
    Ok(())
}

#[test]
fn every_kind_and_boundary_reconciles_on_one_snapshot() -> Result<()> {
    let (_path, view) = golden()?;
    let resolved = view.resolve_partition(
        &Partition::new()
            .group(
                "auth",
                Scope::new().symbol(view.resolve_symbol("JwtAuth")?.id),
            )
            .group("app", Scope::new().file("src/main.ts")),
    )?;
    let options = DependencyOptions::default();
    let graph = resolved.dependency_graph(&options)?;
    let mut seen = 0;
    let mut verify = |from: Endpoint, to: Endpoint, counts: &CountsByKind| -> Result<()> {
        let mut actual = std::collections::BTreeMap::new();
        resolved.scan_dependency_evidence(&options, &from, &to, 2, |batch| {
            for site in batch {
                assert_eq!((&site.from, &site.to), (&from, &to));
                *actual.entry(site.kind).or_insert(0u64) += 1;
                seen += 1;
            }
            Ok(ControlFlow::Continue(()))
        })?;
        assert_eq!(actual, counts.by_kind);
        assert_eq!(actual.values().sum::<u64>(), counts.weight);
        Ok(())
    };
    for n in graph.nodes() {
        verify(
            Endpoint::Vertex(n.id.clone()),
            Endpoint::Vertex(n.id.clone()),
            &n.internal,
        )?;
    }
    for e in graph.edges() {
        verify(
            Endpoint::Vertex(e.from.clone()),
            Endpoint::Vertex(e.to.clone()),
            &e.counts,
        )?;
    }
    for e in graph.boundaries() {
        verify(e.from.clone(), e.to.clone(), &e.counts)?;
    }
    assert_eq!(seen, graph.total().weight);
    assert_eq!(seen, view.status()?.edges as u64);
    Ok(())
}

#[test]
fn fingerprint_excludes_storage_identity_but_tracks_locations_and_multiplicity() -> Result<()> {
    let (path, view) = golden()?;
    let initial = view.snapshot_fingerprint()?;
    let graph = view.dependency_graph(&Projection::File, &Default::default())?;
    drop(view);
    let edit = |sql: &str| -> Result<Snapshot> {
        rusqlite::Connection::open(&path)?.execute_batch(sql)?;
        Index::open(&path)?.snapshot()
    };
    let reordered = edit(
        "UPDATE edges SET id=-id;
        UPDATE files SET mtime_ms=123;
        UPDATE meta SET value='/other' WHERE key='root_dir';",
    )?;
    assert_eq!(reordered.snapshot_fingerprint()?, initial);
    drop(reordered);
    let moved = edit("UPDATE symbols SET start_col=start_col+1 WHERE name='JwtAuth'")?;
    let changed = moved.snapshot_fingerprint()?;
    assert_ne!(changed, initial);
    drop(moved);
    let fewer = edit("DELETE FROM edges WHERE kind='call' AND line=4")?;
    assert_ne!(fewer.snapshot_fingerprint()?, changed);
    assert_ne!(
        fewer
            .dependency_graph(&Projection::File, &Default::default())?
            .analysis_fingerprint(),
        graph.analysis_fingerprint()
    );
    Ok(())
}

#[test]
fn fingerprints_and_cancellation_are_generation_local() -> Result<()> {
    let (_path, mut view) = golden()?;
    let (_other, rebuilt) = golden()?;
    let digest = view.snapshot_fingerprint()?;
    assert_eq!(digest, rebuilt.snapshot_fingerprint()?);
    let token = CancellationToken::new();
    let result = view.with_cancellation(token.clone(), |view| {
        view.resolve_partition(&partition())?
            .scan_dependency_evidence(
                &Default::default(),
                &Endpoint::group("app")?,
                &Endpoint::group("auth")?,
                1,
                |_| {
                    token.cancel();
                    Ok(ControlFlow::Continue(()))
                },
            )
    });
    assert!(matches!(result, Err(Error::Cancelled)));
    assert_eq!(view.snapshot_fingerprint()?, digest);
    Ok(())
}

#[test]
fn stored_calls_and_legacy_projections() -> Result<()> {
    let (_path, view) = golden()?;
    let mut calls = Vec::new();
    view.scan_edges(
        EdgeFilter {
            kinds: vec![EdgeKind::Call],
            ..Default::default()
        },
        2,
        |batch| {
            for e in batch {
                calls.push((
                    e.source_name.unwrap(),
                    e.target_name,
                    e.line.unwrap(),
                    e.col.unwrap(),
                ));
            }
            Ok(ControlFlow::Continue(()))
        },
    )?;
    assert_eq!(
        calls,
        [
            ("JwtAuth.verify".into(), "validateFormat".into(), 9, 12),
            ("handleRequest".into(), "JwtAuth.verify".into(), 4, 15),
            ("run".into(), "handleRequest".into(), 9, 10),
        ]
    );
    let files = view.file_graph(FileGraphOptions {
        kinds: vec![EdgeKind::Call],
        ..Default::default()
    })?;
    assert_eq!(files.edges.len(), 1);
    let edge = &files.edges[0];
    assert_eq!(
        (
            edge.source_file.as_str(),
            edge.target_file.as_str(),
            edge.weight
        ),
        ("src/main.ts", "src/auth.ts", 1)
    );
    let nodes = view.community_graph(Default::default())?.nodes;
    assert_eq!(nodes.len(), 2);
    for node in nodes {
        let members = view.resolve_community(&node.id, Default::default())?;
        let (path, names) = match node.id.as_str() {
            "c-52bde164ffc0e1bc" => (
                "src/auth.ts",
                vec!["AuthProvider", "MAX_RETRIES", "JwtAuth", "validateFormat"],
            ),
            "c-dd7769298424c6f4" => ("src/main.ts", vec!["handleRequest", "run"]),
            _ => panic!("unexpected community {}", node.id),
        };
        assert_eq!(members.whole_files, [path]);
        assert!(members.partial_files.is_empty());
        assert_eq!(
            members
                .symbols
                .iter()
                .map(|s| s.name.as_str())
                .collect::<Vec<_>>(),
            names
        );
    }
    Ok(())
}
