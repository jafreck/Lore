use crate::{
    Error, IndexOptions, IndexResult, Result, UnitRecord, UnitStatus, community, discovery, ingest,
    runner, storage,
};
use protobuf::Message;
use rusqlite::{Connection, params};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Instant,
};

pub(crate) struct ScipInput {
    pub index: scip::types::Index,
    pub root: PathBuf,
    pub unit_id: Option<String>,
}

pub(crate) fn read_scip(path: &Path, root: &Path) -> Result<ScipInput> {
    let file = fs::File::open(path)
        .map_err(|e| Error::Invalid(format!("Cannot open {}: {e}", path.display())))?;
    let index = scip::types::Index::parse_from_reader(&mut std::io::BufReader::new(file))
        .map_err(|e| Error::Invalid(format!("Invalid SCIP index {}: {e}", path.display())))?;
    Ok(ScipInput {
        index,
        root: root.to_path_buf(),
        unit_id: None,
    })
}

/// Build a new generation beside the destination, publishing only on success.
pub fn index_codebase(mut options: IndexOptions) -> Result<IndexResult> {
    let started = Instant::now();
    options.check_cancelled()?;
    let root = options.root_dir.canonicalize()?;
    let target = match &options.db_path {
        Some(path) => std::path::absolute(path)?,
        None => root.join(".lore/lore.db"),
    };
    options.languages = options
        .languages
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let discovery::Workspace { mut units, files } = discovery::discover(&root, &options)?;
    options.progress(&format!(
        "Discovered {} files across {} units",
        files.len(),
        units.len()
    ));
    if !options.scip_files.is_empty() {
        options.progress(&format!(
            "Loading {} precomputed SCIP indexes...",
            options.scip_files.len()
        ));
    }
    if options.run_indexers && !units.is_empty() {
        options.progress(&format!(
            "Running SCIP indexers for {} units...",
            units.len()
        ));
    }
    let inputs = runner::collect(&root, &mut units, &options)?;
    options.check_cancelled()?;
    if options.strict && options.scip_files.is_empty() {
        require_coverage(&units)?;
    }
    options.progress(&format!(
        "Collected {} SCIP indexes; ingesting into SQLite...",
        inputs.len()
    ));
    let stage = storage::Staging::new(&target)?;
    let db = &stage.db;
    for unit in &units {
        db.prepare_cached("INSERT INTO units(id,root_path,ecosystem,manifest_path,manifest_hash,indexer,status,error)
                           VALUES(?,?,?,?,?,?,?,?)")?
            .execute(params![unit.id,unit.root_path,unit.ecosystem,unit.manifest_path,unit.manifest_hash,unit.indexer,unit.status,unit.error])?;
    }
    for file in files {
        options.check_cancelled()?;
        file.snapshot(db, &root, &options)?;
    }
    ingest::ingest(db, &root, inputs, &options)?;
    options.check_cancelled()?;
    reconcile(db, &mut units)?;
    if options.strict {
        require_coverage(&units)?;
    }
    db.execute("INSERT INTO symbols_fts(symbols_fts) VALUES('rebuild')", [])?;
    db.execute_batch(include_str!("fts.sql"))?;
    community::rebuild(db)?;
    db.execute(
        "INSERT INTO meta VALUES ('lore_version',?), ('root_dir',?),
                ('indexed_at',strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
        params![env!("CARGO_PKG_VERSION"), root.to_string_lossy()],
    )?;
    if let Some(head) = git_head(&root) {
        db.execute("INSERT INTO meta VALUES ('git_head',?)", [head])?;
    }
    let counts = storage::counts(db)?;
    options.progress(&format!(
        "Finalizing database ({} symbols, {} edges)...",
        counts.symbols, counts.edges
    ));
    stage.publish(&target, &options)?;
    let duration_ms = started.elapsed().as_millis() as u64;
    options.progress(&format!(
        "Indexed {} files ({} SCIP-indexed, {} symbols) in {duration_ms}ms",
        counts.files, counts.covered, counts.symbols
    ));
    Ok(IndexResult {
        db_path: target,
        root_dir: root,
        duration_ms,
        files: counts.files,
        scip_indexed_files: counts.covered,
        symbols: counts.symbols,
        edges: counts.edges,
        imports: counts.imports,
        communities: counts.communities,
        units,
    })
}

fn reconcile(db: &Connection, units: &mut [UnitRecord]) -> Result<()> {
    let mut covered =
        db.prepare("SELECT EXISTS(SELECT 1 FROM files WHERE unit_id=? AND scip_indexed=1)")?;
    let mut update = db.prepare("UPDATE units SET status=?,indexer=? WHERE id=?")?;
    for unit in units {
        if unit.indexer.as_deref() == Some("precomputed") && unit.status == UnitStatus::Unindexed {
            if covered.query_row([&unit.id], |r| r.get::<_, bool>(0))? {
                unit.status = UnitStatus::Indexed;
            } else {
                unit.indexer = None;
            }
            update.execute(params![unit.status, unit.indexer, unit.id])?;
        }
    }
    Ok(())
}

fn require_coverage(units: &[UnitRecord]) -> Result<()> {
    let failed_units: Vec<_> = units
        .iter()
        .filter(|u| u.status != UnitStatus::Indexed)
        .cloned()
        .collect();
    if failed_units.is_empty() {
        return Ok(());
    }
    let details = failed_units
        .iter()
        .map(|u| {
            let reason = u
                .error
                .as_ref()
                .map(|s| format!(": {s}"))
                .unwrap_or_default();
            format!("{} ({}{reason})", u.id, u.status)
        })
        .collect::<Vec<_>>()
        .join("; ");
    let count = failed_units.len();
    let plural = if count == 1 { "" } else { "s" };
    Err(Error::Indexing {
        message: format!("Strict indexing failed for {count} unit{plural}: {details}"),
        failed_units,
    })
}

// Git metadata is optional. Never execute git, including in precomputed-only mode.
fn git_head(root: &Path) -> Option<String> {
    let dir = root
        .ancestors()
        .map(|p| p.join(".git"))
        .find(|p| p.exists())?;
    let dir = if dir.is_file() {
        dir.parent()?.join(
            fs::read_to_string(&dir)
                .ok()?
                .trim()
                .strip_prefix("gitdir: ")?,
        )
    } else {
        dir
    };
    let head = fs::read_to_string(dir.join("HEAD")).ok()?;
    let value = if let Some(reference) = head.trim().strip_prefix("ref: ") {
        if !reference.starts_with("refs/") || reference.contains("..") {
            return None;
        }
        let common = fs::read_to_string(dir.join("commondir"))
            .map(|s| dir.join(s.trim()))
            .unwrap_or(dir);
        fs::read_to_string(common.join(reference))
            .ok()
            .or_else(|| {
                let packed = fs::read_to_string(common.join("packed-refs")).ok()?;
                packed
                    .lines()
                    .filter_map(|s| s.split_once(' '))
                    .find(|(_, name)| *name == reference)
                    .map(|(hash, _)| hash.to_owned())
            })?
    } else {
        head
    };
    let hash = value.trim();
    (matches!(hash.len(), 40 | 64) && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| hash.to_owned())
}
