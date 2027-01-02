mod common;
#[path = "live/corpus.rs"]
mod corpus;
#[path = "live/toolchain.rs"]
mod toolchain;

use lore::{IndexOptions, UnitStatus, index_codebase};
use std::{collections::BTreeMap, fs};

// Counts and ordered call paths from 0.12.0 at 6eecd02, not regenerated at test time.
const CASES: [(&str, [usize; 5], &str); 15] = [
    (
        "c-demo",
        [3, 6, 8, 2, 3],
        "run handle_request verify_token validate_format",
    ),
    (
        "cpp-demo",
        [3, 8, 14, 4, 3],
        "run handle_request JwtAuth.verify validate_format",
    ),
    (
        "csharp-demo",
        [2, 8, 16, 1, 2],
        "Entry.Run Entry.HandleRequest JwtAuth.Verify JwtAuth.ValidateFormat",
    ),
    (
        "dart-demo",
        [2, 6, 20, 1, 2],
        "run handleRequest JwtAuth.verify",
    ),
    (
        "go-demo",
        [2, 8, 11, 1, 3],
        "Run HandleRequest JwtAuth.Verify validateFormat",
    ),
    (
        "java-demo",
        [3, 10, 26, 3, 2],
        "Main.run Main.handleRequest JwtAuth.verify JwtAuth.validateFormat",
    ),
    (
        "js-demo",
        [3, 9, 27, 1, 3],
        "run handleRequest JwtAuth.verify validateFormat",
    ),
    (
        "kotlin-demo",
        [2, 8, 32, 1, 2],
        "run handleRequest JwtAuth.verify JwtAuth.validateFormat",
    ),
    (
        "php-demo",
        [3, 8, 8, 2, 2],
        "Main.run Main.handleRequest JwtAuth.verify JwtAuth.validateFormat",
    ),
    (
        "polyglot-demo",
        [2, 4, 4, 0, 2],
        "buildPayload formatHeader",
    ),
    (
        "py-demo",
        [3, 9, 39, 3, 3],
        "run handle_request JwtAuth.verify validate_format",
    ),
    (
        "ruby-demo",
        [2, 6, 6, 1, 2],
        "run handle_request verify validate_format",
    ),
    (
        "rust-demo",
        [2, 7, 13, 1, 2],
        "run handle_request verify validate_format",
    ),
    (
        "scala-demo",
        [2, 9, 32, 1, 2],
        "Main.run Main.handleRequest JwtAuth.verify JwtAuth.validateFormat",
    ),
    (
        "ts-demo",
        [2, 8, 17, 1, 2],
        "run handleRequest JwtAuth.verify validateFormat",
    ),
];
#[test]
fn real_scip_fixtures() -> lore::Result<()> {
    let fixtures = common::fixtures();
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(fixtures.join("manifest.json"))?)?;
    assert_eq!(CASES.len(), manifest["fixtures"].as_object().unwrap().len());
    let dir = tempfile::tempdir()?;
    for (name, counts, path) in CASES {
        let root = fixtures.join(name);
        let mut options = IndexOptions::new(&root);
        options.db_path = Some(dir.path().join(format!("{name}.db")));
        options.run_indexers = false;
        options.strict = true;
        options.scip_files = manifest["fixtures"][name]["scipFiles"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| root.join(s.as_str().unwrap()))
            .collect();
        let result = index_codebase(options.clone())?;
        assert_eq!(
            [
                result.files,
                result.symbols,
                result.edges,
                result.imports,
                result.communities
            ],
            counts,
            "{name}"
        );
        assert_eq!(result.files, result.scip_indexed_files, "{name}");
        assert!(result.units.iter().all(
            |u| u.status == UnitStatus::Indexed && u.indexer.as_deref() == Some("precomputed")
        ));
        let index = common::invariants(&result)?;
        common::trace(&index, path)?;
        if name == "polyglot-demo" {
            common::trace(&index, "Serve checkToken")?;
        }
        let ordered = || -> lore::Result<_> {
            let snap = index.snapshot()?;
            let mut contents = BTreeMap::new();
            for file in snap.list_files(Default::default())? {
                let inspection = snap.inspect_file(&file.path)?;
                let relations = snap.relations(lore::RelationsOptions {
                    file: Some(file.path.clone()),
                    direction: lore::Direction::Outgoing,
                    include_external: true,
                    limit: None,
                    ..Default::default()
                })?;
                contents.insert(file.path, serde_json::to_value((inspection, relations))?);
            }
            Ok((
                contents,
                serde_json::to_value(snap.community_graph(Default::default())?)?,
            ))
        };
        let first = ordered()?;
        options.scip_files.reverse();
        index_codebase(options)?;
        assert_eq!(ordered()?, first, "{name}");
    }
    Ok(())
}
