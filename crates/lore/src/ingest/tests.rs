use super::*;
use scip::types::{Document, Index, Relationship};

fn occ(symbol: &str, line: i32, col: i32, roles: i32) -> Occurrence {
    Occurrence {
        symbol: symbol.into(),
        range: vec![line, col, col + 1],
        symbol_roles: roles,
        ..Default::default()
    }
}

fn doc(path: &str, text: &str, occurrences: Vec<Occurrence>) -> Document {
    Document {
        relative_path: path.into(),
        text: text.into(),
        occurrences,
        ..Default::default()
    }
}

fn database(index: Index) -> Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch(include_str!("../schema.sql"))?;
    let root = std::env::current_dir()?.canonicalize()?;
    let input = ScipInput {
        root: root.clone(),
        index,
        unit_id: None,
    };
    ingest(&db, &root, vec![input], &IndexOptions::new(&root))?;
    Ok(db)
}

#[test]
fn canonical_declarations_and_recursive_edges_keep_distinct_roles() -> Result<()> {
    let f = "s m . . f().";
    let header = doc("sample.h", "int f();\n", vec![occ(f, 0, 4, 65)]);
    let source = doc(
        "sample.c",
        "int f() {\n  return f();\n}\n",
        vec![
            occ(f, 0, 4, 1),
            occ(f, 0, 4, 0),
            occ(f, 1, 9, 8),
            occ(f, 1, 9, 0),
            occ("local 0", 1, 2, 1),
        ],
    );
    let db = database(Index {
        documents: vec![header, source],
        ..Default::default()
    })?;
    let row: (String, usize) =
        db.query_row("SELECT file_path, end_line FROM symbols", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    assert_eq!(row, ("sample.c".into(), 3));
    let edges = db
        .prepare("SELECT kind, source_id = target_id, roles FROM edges ORDER BY id")?
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<bool>>(1)?,
                r.get::<_, i32>(2)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(
        edges,
        [
            ("reference".into(), None, 65),
            ("call".into(), Some(true), 8)
        ]
    );
    Ok(())
}

#[test]
fn dispatch_and_imports_are_deduplicated_across_sources_of_evidence() -> Result<()> {
    let iface = "s m p v I#";
    let concrete = "s m p v C#";
    let module = "s m p v api/";
    let api = doc(
        "api.ts",
        "export interface I {\n f(): void;\n}\n",
        vec![
            occ(module, 0, 0, 1),
            occ(iface, 0, 17, 1),
            occ("s m p v I#f().", 1, 1, 1),
        ],
    );
    let mut client = doc(
        "client.ts",
        "import {I} from './api';\nclass C implements I {\n f() {}\n}\n",
        vec![
            occ(module, 0, 0, 2),
            occ(iface, 0, 8, 2),
            occ(concrete, 1, 6, 1),
            occ(iface, 1, 19, 0),
            occ("s m p v C#f().", 2, 1, 1),
            occ("s npm ext 1 x.", 0, 2, 2),
            occ("s npm ext 1 y.", 0, 3, 2),
        ],
    );
    client.symbols.push(SymbolInformation {
        symbol: concrete.into(),
        relationships: vec![Relationship {
            symbol: iface.into(),
            is_implementation: true,
            ..Default::default()
        }],
        ..Default::default()
    });
    let mut api = api;
    api.symbols.push(SymbolInformation {
        symbol: iface.into(),
        documentation: vec!["interface I".into()],
        ..Default::default()
    });
    let db = database(Index {
        documents: vec![api, client],
        ..Default::default()
    })?;
    let pair: (String, String) = db.query_row(
        "SELECT s.qualified_name, t.qualified_name FROM edges e
         JOIN symbols s ON s.id=e.source_id JOIN symbols t ON t.id=e.target_id
         WHERE e.kind='overrides'",
        [],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!(pair, ("C.f".into(), "I.f".into()));
    let imports = db
        .prepare("SELECT raw_specifier FROM file_imports ORDER BY id")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(imports, ["api.ts", "ext"]);
    Ok(())
}
