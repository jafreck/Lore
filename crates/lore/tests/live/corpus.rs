use super::common;
use lore::{
    Index, IndexOptions, InspectSymbolOptions, SearchOptions, TraceOptions, UnitStatus,
    index_codebase,
};
use serde::Deserialize;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

#[derive(Deserialize)]
struct Manifest {
    repos: Vec<Repo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repo {
    id: String,
    rev: String,
    ecosystem: String,
    required_indexers: Vec<String>,
    #[serde(default)]
    prepare: Vec<Step>,
    index_options: Options,
    expectations: Expectations,
}

#[derive(Deserialize)]
struct Step {
    command: String,
    args: Vec<String>,
    cwd: Option<String>,
    #[serde(rename = "checkFile")]
    check_file: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    languages: Vec<String>,
    timeout_ms: u64,
    #[serde(default)]
    strict: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expectations {
    min_files: usize,
    min_coverage_percent: f64,
    min_symbols: usize,
    min_edges: usize,
    min_imports: usize,
    required_indexed_ecosystems: Option<Vec<String>>,
    required_edge_kinds: Vec<lore::EdgeKind>,
    probes: Vec<Probe>,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Probe {
    InspectSymbol {
        selector: lore::SymbolRef,
        expect_kind: Option<lore::SymbolKind>,
        expect_file_contains: Option<String>,
        expect_exported: Option<bool>,
        expect_multiline: Option<bool>,
    },
    Search {
        query: String,
        expect_name: String,
        expect_file_contains: Option<String>,
    },
    Trace {
        from: lore::SymbolRef,
        to: lore::SymbolRef,
        expect_min_steps: usize,
    },
}

impl Probe {
    fn check(self, index: &Index) -> lore::Result<()> {
        match self {
            Self::InspectSymbol {
                selector,
                expect_kind,
                expect_file_contains,
                expect_exported,
                expect_multiline,
            } => {
                let inspection = index.inspect_symbol(
                    selector,
                    InspectSymbolOptions {
                        include_source: true,
                        ..Default::default()
                    },
                )?;
                let symbol = inspection.symbol;
                if let Some(kind) = expect_kind {
                    assert_eq!(symbol.kind, kind);
                }
                if let Some(path) = expect_file_contains {
                    assert!(symbol.file_path.contains(&path));
                }
                if let Some(exported) = expect_exported {
                    assert_eq!(symbol.is_exported, exported);
                }
                if expect_multiline == Some(true) {
                    assert!(symbol.end_line > symbol.start_line);
                }
                assert!(!inspection.source.unwrap().content.is_empty());
            }
            Self::Search {
                query,
                expect_name,
                expect_file_contains,
            } => {
                let hits = index.search(SearchOptions {
                    query,
                    limit: Some(25),
                    ..Default::default()
                })?;
                assert!(
                    hits.symbols.iter().any(|hit| hit.name == expect_name
                        && expect_file_contains
                            .as_ref()
                            .is_none_or(|path| hit.file_path.contains(path))),
                    "Missing {expect_name}"
                );
            }
            Self::Trace {
                from,
                to,
                expect_min_steps,
            } => {
                let trace = index.trace(TraceOptions {
                    to: Some(to),
                    ..TraceOptions::new(from)
                })?;
                assert!(trace.found && trace.steps.len() >= expect_min_steps);
            }
        }
        Ok(())
    }
}

fn manifest() -> lore::Result<Manifest> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/corpus/repos.json");
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

#[test]
fn pinned_cases_have_supported_probes() -> lore::Result<()> {
    for repo in manifest()?.repos {
        assert!(repo.rev.len() == 40 && repo.rev.bytes().all(|b| b.is_ascii_hexdigit()));
        assert!(!repo.expectations.probes.is_empty());
    }
    Ok(())
}

#[test]
#[ignore = "requires pinned checkout, trusted preparation commands and live indexers"]
fn pinned_repository() -> lore::Result<()> {
    let id = std::env::var("LORE_CORPUS_REPOS").expect("set one repository ID");
    let repo = manifest()?
        .repos
        .into_iter()
        .find(|r| r.id == id)
        .expect("unknown corpus repository");
    let base = std::env::var_os("LORE_CORPUS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.integration-repos"));
    let root = base.join(&id).canonicalize()?;
    let head = Command::new("git")
        .current_dir(&root)
        .args(["rev-parse", "HEAD"])
        .output()?;
    assert!(head.status.success());
    assert_eq!(String::from_utf8_lossy(&head.stdout).trim(), repo.rev);
    for tool in repo.required_indexers {
        assert!(lore::resolve_executable(&tool).is_some(), "Missing {tool}");
    }
    for step in repo.prepare {
        if step.check_file.is_some_and(|p| root.join(p).is_file()) {
            continue;
        }
        let status = Command::new(&step.command)
            .args(step.args)
            .current_dir(root.join(step.cwd.unwrap_or_default()))
            .status()?;
        assert!(status.success(), "Preparation failed: {}", step.command);
    }
    let tmp = tempfile::tempdir()?;
    let mut options = IndexOptions::new(root);
    options.db_path = Some(tmp.path().join("corpus.db"));
    options.languages = repo.index_options.languages;
    options.strict = repo.index_options.strict;
    options.timeout = Duration::from_millis(repo.index_options.timeout_ms);
    let summary = index_codebase(options)?;
    let index = common::invariants(&summary)?;
    let overview = index.overview(Default::default())?;
    if let Some(path) = std::env::var_os("LORE_CORPUS_REPORT") {
        fs::write(
            path,
            serde_json::to_vec_pretty(&serde_json::json!({
                "id":id, "rev":repo.rev, "summary":summary, "coveragePercent":overview.coverage_percent,
                "dbSizeBytes":fs::metadata(&summary.db_path)?.len()
            }))?,
        )?;
    }
    let exp = repo.expectations;
    for eco in exp
        .required_indexed_ecosystems
        .unwrap_or_else(|| vec![repo.ecosystem])
    {
        assert!(
            summary
                .units
                .iter()
                .any(|u| u.ecosystem == eco && u.status == UnitStatus::Indexed),
            "{eco}: {:?}",
            summary.units
        );
    }
    assert!(summary.files >= exp.min_files);
    assert!(overview.coverage_percent >= exp.min_coverage_percent);
    assert!(summary.symbols >= exp.min_symbols);
    assert!(summary.edges >= exp.min_edges);
    assert!(summary.imports >= exp.min_imports);
    let db = rusqlite::Connection::open_with_flags(
        summary.db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    for kind in exp.required_edge_kinds {
        assert!(
            db.prepare("SELECT 1 FROM edges WHERE kind=?")?
                .exists([kind])?,
            "Missing {kind} edges"
        );
    }
    for probe in exp.probes {
        probe.check(&index)?;
    }
    Ok(())
}
