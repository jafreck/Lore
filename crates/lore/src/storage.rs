use crate::*;
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Row, ToSql,
    types::{Assign, FromSql, FromSqlError, FromSqlResult, ValueRef},
};
use std::path::{Path, PathBuf};

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        #[cfg(feature = "tokio")]
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted) {
            return Self::Cancelled;
        }
        Self::Storage(error.to_string())
    }
}

#[cfg(feature = "tokio")]
pub(crate) fn interrupt_on_cancel(db: &mut Connection, token: CancellationToken) -> Result<()> {
    db.progress_handler(1000, Some(move || token.is_cancelled()))?;
    Ok(())
}

impl ToSql for SymbolId {
    fn to_sql(&self, a: Assign<'_>) -> rusqlite::Result<()> {
        self.0.to_sql(a)
    }
}

impl FromSql for SymbolId {
    fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
        String::column_result(value).map(Self)
    }
}

macro_rules! text_column {
    ($ty:ty) => {
        impl ToSql for $ty {
            fn to_sql(&self, a: Assign<'_>) -> rusqlite::Result<()> {
                self.as_str().to_sql(a)
            }
        }

        impl FromSql for $ty {
            fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
                value
                    .as_str()?
                    .parse()
                    .map_err(|e: Error| FromSqlError::Other(Box::new(e)))
            }
        }
    };
}
text_column!(SymbolKind);
text_column!(EdgeKind);
text_column!(UnitStatus);

pub(crate) fn unit(row: &Row<'_>) -> rusqlite::Result<UnitRecord> {
    Ok(UnitRecord {
        id: row.get("id")?,
        root_path: row.get("root_path")?,
        ecosystem: row.get("ecosystem")?,
        manifest_path: row.get("manifest_path")?,
        manifest_hash: row.get("manifest_hash")?,
        indexer: row.get("indexer")?,
        status: row.get("status")?,
        error: row.get("error")?,
        languages: Vec::new(),
    })
}

/// A shareable read-only handle. Each operation opens the latest published generation.
#[derive(Clone, Debug)]
pub struct Index {
    path: PathBuf,
}

/// A single immutable database generation, for multi-query requests.
#[derive(Debug)]
pub struct Snapshot {
    pub(crate) db: Connection,
    pub(crate) cancel: CancellationToken,
}

macro_rules! queries {
    ($($name:ident($($arg:ident: $ty:ty),*) -> $result:ty;)+) => {
        $(pub fn $name(&self, $($arg: $ty),*) -> Result<$result> {
            self.snapshot()?.$name($($arg),*)
        })+
    };
}

impl Index {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let index = Self {
            path: std::path::absolute(path)?,
        };
        index.snapshot()?;
        Ok(index)
    }

    pub fn snapshot(&self) -> Result<Snapshot> {
        let path = &self.path;
        if !path.is_file() {
            return Err(Error::Schema(format!(
                "Lore database does not exist: {}",
                path.display()
            )));
        }
        // Published databases are closed, self-contained files. No WAL sidecars or
        // locks should be created, even when inspecting a foreign database.
        let mut uri = url::Url::from_file_path(path)
            .map_err(|_| Error::Invalid(format!("Invalid database path: {}", path.display())))?;
        uri.set_query(Some("immutable=1"));
        let db = Connection::open_with_flags(
            uri.as_str(),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )?;
        let snapshot = Snapshot {
            db,
            cancel: CancellationToken::new(),
        };
        snapshot.validate().map_err(|err| {
            Error::Schema(format!(
                "Incompatible Lore database ({}): {err}",
                path.display()
            ))
        })?;
        Ok(snapshot)
    }

    queries! {
        status() -> StatusResult;
        overview(options: OverviewOptions) -> OverviewResult;
        list_files(options: ListFilesOptions) -> Vec<FileRecord>;
        list_file_imports(options: ListFileImportsOptions) -> Vec<FileImportRecord>;
        file_graph(options: FileGraphOptions) -> FileGraphResult;
        search(options: impl Into<SearchOptions>) -> SearchResult;
        symbol(id: &SymbolId) -> Option<SymbolRecord>;
        symbols_by_id(ids: &[SymbolId]) -> Vec<Option<SymbolRecord>>;
        resolve_symbol(selector: impl Into<SymbolRef>) -> SymbolRecord;
        file(path: &str) -> Option<FileRecord>;
        inspect_symbol(symbol: impl Into<SymbolRef>, options: InspectSymbolOptions) -> SymbolInspection;
        inspect_file(path: &str) -> FileInspection;
        relations(options: RelationsOptions) -> RelationsResult;
        callers(symbol: impl Into<SymbolRef>) -> RelationsResult;
        callees(symbol: impl Into<SymbolRef>) -> RelationsResult;
        shortest_path(from: impl Into<SymbolRef>, to: impl Into<SymbolRef>) -> TraceResult;
        call_tree(from: impl Into<SymbolRef>) -> TraceResult;
        trace(options: impl Into<TraceOptions>) -> TraceResult;
        source(options: SourceOptions) -> SourceResult;
        community_graph(options: CommunityGraphOptions) -> CommunityGraphResult;
        resolve_community(id: &str, options: ResolveCommunityOptions) -> CommunityResolution;
    }
}

impl Snapshot {
    pub fn cancellation_token(&self) -> &CancellationToken {
        &self.cancel
    }

    /// Cooperatively cancel one analysis without invalidating this pinned reader.
    pub fn with_cancellation<T>(
        &mut self,
        token: CancellationToken,
        work: impl FnOnce(&Self) -> Result<T>,
    ) -> Result<T> {
        let previous = std::mem::replace(&mut self.cancel, token);
        let result = self.check_cancelled().and_then(|()| work(self));
        let status = self.check_cancelled();
        self.cancel = previous;
        status.and(result)
    }

    pub(crate) fn check_cancelled(&self) -> Result<()> {
        if self.cancel.is_cancelled() {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    }

    fn validate(&self) -> Result<()> {
        let mut check = self
            .db
            .prepare("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?)")?;
        for table in [
            "meta",
            "units",
            "files",
            "symbols",
            "edges",
            "file_imports",
            "symbols_fts",
            "communities",
            "community_members",
            "community_edges",
        ] {
            if !check.query_row([table], |r| r.get::<_, bool>(0))? {
                return Err(Error::Invalid(format!(
                    "missing required table \"{table}\""
                )));
            }
        }
        let version: i64 = self.db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version != 2
            || self.meta("schema_version")?.as_deref() != Some("2")
            || self.meta("schema_format")?.as_deref() != Some("lore-scip-v2")
        {
            return Err(Error::Invalid("expected lore-scip-v2 v2".into()));
        }
        Ok(())
    }

    pub(crate) fn meta(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .db
            .query_row("SELECT value FROM meta WHERE key=?", [key], |r| r.get(0))
            .optional()?)
    }

    pub fn status(&self) -> Result<StatusResult> {
        let counts = counts(&self.db)?;
        let units = self
            .db
            .prepare("SELECT * FROM units ORDER BY id")?
            .query_map([], unit)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(StatusResult {
            schema_version: 2,
            lore_version: self
                .meta("lore_version")?
                .unwrap_or_else(|| "unknown".into()),
            root_dir: self.meta("root_dir")?.unwrap_or_default(),
            indexed_at: self.meta("indexed_at")?.unwrap_or_default(),
            git_head: self.meta("git_head")?,
            files: counts.files,
            scip_indexed_files: counts.covered,
            coverage_percent: if counts.files == 0 {
                0.0
            } else {
                (counts.covered as f64 / counts.files as f64 * 1000.0).round() / 10.0
            },
            symbols: counts.symbols,
            edges: counts.edges,
            imports: counts.imports,
            communities: counts.communities,
            units,
        })
    }
}

pub(crate) struct Counts {
    pub files: usize,
    pub covered: usize,
    pub symbols: usize,
    pub edges: usize,
    pub imports: usize,
    pub communities: usize,
}

pub(crate) fn counts(db: &Connection) -> Result<Counts> {
    Ok(db.query_row(
        "SELECT (SELECT count(*) FROM files), (SELECT count(*) FROM files WHERE scip_indexed=1),
                (SELECT count(*) FROM symbols), (SELECT count(*) FROM edges),
                (SELECT count(*) FROM file_imports), (SELECT count(*) FROM communities)",
        [],
        |r| {
            Ok(Counts {
                files: r.get(0)?,
                covered: r.get(1)?,
                symbols: r.get(2)?,
                edges: r.get(3)?,
                imports: r.get(4)?,
                communities: r.get(5)?,
            })
        },
    )?)
}

/// The temporary path guard outlives the connection, including on early returns.
pub(crate) struct Staging {
    pub db: Connection,
    path: tempfile::TempPath,
}

impl Staging {
    pub fn new(target: &Path, _cancel: &CancellationToken) -> Result<Self> {
        let dir = target
            .parent()
            .ok_or_else(|| Error::Invalid("Missing database directory".into()))?;
        std::fs::create_dir_all(dir)?;
        let path = tempfile::Builder::new()
            .prefix(".lore-staging-")
            .suffix(".db")
            .tempfile_in(dir)?
            .into_temp_path();
        let mut stage = Self {
            db: Connection::open(&path)?,
            path,
        };
        let db = &mut stage.db;
        #[cfg(feature = "tokio")]
        interrupt_on_cancel(db, _cancel.clone())?;
        db.execute_batch(
            "PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;
                          PRAGMA journal_mode=DELETE; PRAGMA cache_size=-64000; BEGIN",
        )?;
        db.execute_batch(include_str!("schema.sql"))?;
        db.execute_batch(
            "PRAGMA user_version=2;
            INSERT INTO meta VALUES ('schema_version','2'), ('schema_format','lore-scip-v2')",
        )?;
        Ok(stage)
    }

    pub fn publish(self, target: &Path, options: &IndexOptions) -> Result<()> {
        self.db.execute_batch("ANALYZE; COMMIT")?;
        self.db.close().map_err(|(_, e)| e)?;
        options.check_cancelled()?;
        self.path.persist(target).map_err(|e| e.error)?;
        Ok(())
    }
}
