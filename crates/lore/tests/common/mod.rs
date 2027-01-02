use lore::{Index, IndexResult, SymbolId, SymbolRef, TraceOptions};
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};

pub fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/golden")
}

pub fn invariants(result: &IndexResult) -> lore::Result<Index> {
    let db = Connection::open_with_flags(&result.db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let integrity: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    assert_eq!(integrity, "ok");
    for sql in [
        "SELECT * FROM pragma_foreign_key_check",
        "SELECT * FROM symbols s LEFT JOIN symbols p ON s.parent_id=p.id WHERE s.parent_id IS NOT NULL AND p.id IS NULL",
        "SELECT * FROM symbols WHERE name='' OR scip_id='' OR start_line<1 OR start_col<1 OR end_line<start_line OR end_col<1 OR selection_col<1 OR selection_line<1",
        "SELECT 1 FROM symbols s JOIN files f ON s.file_path=f.path WHERE s.end_line>f.line_count
         OR s.selection_line NOT BETWEEN s.start_line AND s.end_line
         OR (s.start_line=s.end_line AND s.start_col>s.end_col)",
        "SELECT 1 WHERE (SELECT count(*) FROM symbols_fts_docsize) != (SELECT count(*) FROM symbols)",
        "SELECT * FROM edges e LEFT JOIN symbols s ON s.id=e.source_id WHERE e.source_id IS NOT NULL AND s.id IS NULL",
        "SELECT 1 FROM edges e LEFT JOIN symbols s ON s.id=e.target_id WHERE s.id IS NULL AND coalesce(trim(e.target_scip_id),'')=''",
        "SELECT 1 FROM edges e JOIN files f ON e.source_file=f.path WHERE e.line>f.line_count",
        "SELECT * FROM edges WHERE target_id='' OR line<1 OR col<1 OR kind NOT IN ('call','reference','type_ref','implements','extends','overrides','import')",
        "SELECT * FROM file_imports i LEFT JOIN files f ON i.target_file=f.path WHERE i.target_file IS NOT NULL AND f.path IS NULL",
        "SELECT * FROM files f WHERE NOT EXISTS(SELECT 1 FROM community_members m WHERE m.file_path=f.path)",
        "SELECT * FROM community_edges WHERE weight<=0 OR from_id=to_id",
    ] {
        assert!(!db.prepare(sql)?.exists([])?, "Invariant violated: {sql}");
    }
    let index = Index::open(&result.db_path)?;
    let snapshot = index.snapshot()?;
    let status = snapshot.status()?;
    assert_eq!(
        (
            status.files,
            status.scip_indexed_files,
            status.symbols,
            status.edges,
            status.imports,
            status.communities
        ),
        (
            result.files,
            result.scip_indexed_files,
            result.symbols,
            result.edges,
            result.imports,
            result.communities
        )
    );
    let files = snapshot.list_files(Default::default())?;
    assert_eq!(files.len(), status.files);
    for file in &files {
        assert!(!file.path.contains('\\'));
        assert!(
            file.path
                .split('/')
                .all(|p| !matches!(p, "" | "." | ".." | ".git" | "node_modules"))
        );
    }
    for file in files.iter().step_by((files.len() / 10).max(1)).take(10) {
        let inspection = snapshot.inspect_file(&file.path)?;
        assert_eq!(file, &inspection.file);
        for symbol in inspection.symbols.iter().take(3) {
            assert_eq!(symbol.id, SymbolId::from_scip(&symbol.scip_id));
            let info = snapshot.inspect_symbol(
                SymbolRef::Id {
                    id: symbol.id.clone(),
                },
                lore::InspectSymbolOptions {
                    include_source: true,
                    ..Default::default()
                },
            )?;
            assert_eq!(info.symbol, *symbol);
            assert_eq!(info.source.unwrap().path, file.path);
        }
    }
    Ok(index)
}

pub fn trace(index: &Index, expected: &str) -> lore::Result<()> {
    let names: Vec<_> = expected.split_whitespace().collect();
    let mut opts = TraceOptions::new(SymbolRef::named(names[0]));
    opts.to = Some(SymbolRef::named(*names.last().unwrap()));
    opts.include_source = true;
    let trace = index.trace(opts)?;
    assert!(trace.found, "{expected}");
    assert_eq!(
        trace
            .steps
            .iter()
            .map(|s| s.symbol.qualified_name.as_str())
            .collect::<Vec<_>>(),
        names
    );
    assert!(
        trace
            .steps
            .iter()
            .all(|s| s.source.as_ref().is_some_and(|v| !v.is_empty()))
    );
    Ok(())
}
