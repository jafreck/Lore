use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::PathBuf;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;

use crate::ScipIndexerSpec;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum Error {
    #[error("Invalid source partition: {0:?}")]
    InvalidPartition(Vec<crate::PartitionDiagnostic>),
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    SymbolNotFound(String),
    #[error("{message}")]
    Ambiguous {
        message: String,
        candidates: Vec<SymbolCandidate>,
    },
    #[error("{0}")]
    FileNotFound(String),
    #[error("{0}")]
    CommunityNotFound(String),
    #[error("{0}. Rebuild with `lore index`.")]
    Schema(String),
    #[error("{message}")]
    Indexing {
        message: String,
        failed_units: Vec<UnitRecord>,
    },
    #[cfg_attr(not(feature = "tokio"), error("Indexing cancelled"))]
    #[cfg_attr(feature = "tokio", error("Operation cancelled"))]
    Cancelled,
    #[cfg(feature = "tokio")]
    #[error("Blocking task failed: {0}")]
    Task(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error("Storage error: {0}")]
    Storage(String),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidPartition(_) => "INVALID_PARTITION",
            Self::Invalid(_) => "INVALID_ARGUMENT",
            Self::SymbolNotFound(_) => "SYMBOL_NOT_FOUND",
            Self::Ambiguous { .. } => "AMBIGUOUS_SYMBOL",
            Self::FileNotFound(_) => "FILE_NOT_FOUND",
            Self::CommunityNotFound(_) => "COMMUNITY_NOT_FOUND",
            Self::Schema(_) => "SCHEMA_INCOMPATIBLE",
            Self::Indexing { .. } => "INDEXING_FAILED",
            Self::Cancelled => "CANCELLED",
            #[cfg(feature = "tokio")]
            Self::Task(_) => "TASK_ERROR",
            Self::Io(_) => "IO_ERROR",
            Self::Storage(_) => "STORAGE_ERROR",
            Self::Json(_) => "JSON_ERROR",
        }
    }
}

macro_rules! categories {
    ($name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        pub enum $name {
            $(#[serde(rename = $text)] $variant),+
        }

        impl $name {
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(self.as_str())
            }
        }

        impl std::str::FromStr for $name {
            type Err = Error;
            fn from_str(s: &str) -> Result<Self> {
                match s {
                    $($text => Ok(Self::$variant),)+
                    _ => Err(Error::Invalid(format!("Unknown {}: {s}", stringify!($name)))),
                }
            }
        }
    };
}

categories!(SymbolKind {
    Function => "function", Method => "method", Constructor => "constructor",
    Class => "class", Interface => "interface", Struct => "struct", Enum => "enum",
    EnumMember => "enum_member", TypeAlias => "type_alias", Constant => "constant",
    Property => "property", Variable => "variable", Macro => "macro"
});
categories!(EdgeKind {
    Call => "call", Reference => "reference", TypeRef => "type_ref", Implements => "implements",
    Extends => "extends", Overrides => "overrides", Import => "import"
});
categories!(UnitStatus {
    Indexed => "indexed", Skipped => "skipped", Failed => "failed", Unindexed => "unindexed"
});

#[derive(Clone, Debug, Hash, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SymbolId(pub String);

impl SymbolId {
    pub fn from_scip(symbol: &str) -> Self {
        Self(crate::digest(symbol.as_bytes())[..20].to_owned())
    }
}

impl fmt::Display for SymbolId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::ops::Deref for SymbolId {
    type Target = str;
    fn deref(&self) -> &str {
        &self.0
    }
}
impl AsRef<str> for SymbolId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}
impl From<String> for SymbolId {
    fn from(id: String) -> Self {
        Self(id)
    }
}
impl From<&str> for SymbolId {
    fn from(id: &str) -> Self {
        Self(id.to_owned())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum SymbolRef {
    Id {
        id: SymbolId,
    },
    Name {
        name: String,
        path: Option<String>,
        kind: Option<SymbolKind>,
    },
}

impl SymbolRef {
    pub fn named(name: impl Into<String>) -> Self {
        Self::Name {
            name: name.into(),
            path: None,
            kind: None,
        }
    }
}

impl From<SymbolId> for SymbolRef {
    fn from(id: SymbolId) -> Self {
        Self::Id { id }
    }
}

impl From<&SymbolId> for SymbolRef {
    fn from(id: &SymbolId) -> Self {
        id.clone().into()
    }
}

impl From<&SymbolRef> for SymbolRef {
    fn from(selector: &SymbolRef) -> Self {
        selector.clone()
    }
}

impl From<&str> for SymbolRef {
    fn from(name: &str) -> Self {
        Self::named(name)
    }
}

impl From<String> for SymbolRef {
    fn from(name: String) -> Self {
        Self::named(name)
    }
}

impl From<&SymbolRecord> for SymbolRef {
    fn from(record: &SymbolRecord) -> Self {
        (&record.id).into()
    }
}

impl From<&SymbolCandidate> for SymbolRef {
    fn from(candidate: &SymbolCandidate) -> Self {
        (&candidate.id).into()
    }
}

/// A symbol name (optionally qualified), symbol ID, or a file, never both.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Target {
    Symbol(SymbolRef),
    File(String),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnitRecord {
    pub id: String,
    pub root_path: String,
    pub ecosystem: String,
    pub manifest_path: Option<String>,
    pub manifest_hash: Option<String>,
    pub indexer: Option<String>,
    pub status: UnitStatus,
    pub error: Option<String>,
    #[serde(skip)]
    pub languages: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileRecord {
    pub path: String,
    pub language: String,
    pub unit_id: Option<String>,
    pub hash: String,
    pub size_bytes: usize,
    pub line_count: usize,
    pub scip_indexed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolRecord {
    pub id: SymbolId,
    pub scip_id: String,
    pub file_path: String,
    pub name: String,
    pub qualified_name: String,
    pub kind: SymbolKind,
    pub parent_id: Option<SymbolId>,
    pub start_line: usize,
    pub start_col: usize,
    pub end_line: usize,
    pub end_col: usize,
    pub selection_line: usize,
    pub selection_col: usize,
    pub signature: Option<String>,
    pub documentation: Option<String>,
    pub is_exported: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolCandidate {
    pub id: SymbolId,
    pub name: String,
    pub qualified_name: String,
    pub kind: SymbolKind,
    pub file_path: String,
    pub line: usize,
}

/// File-import relations use paths and unresolved specifiers rather than symbol IDs.
/// The CLI and MCP protocols represent all three as strings.
#[derive(Clone, Debug, Hash, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum EdgeEndpoint {
    Symbol(SymbolId),
    File(String),
    Specifier(String),
}

impl EdgeEndpoint {
    pub fn symbol_id(&self) -> Option<&SymbolId> {
        match self {
            Self::Symbol(id) => Some(id),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdgeRecord {
    pub kind: EdgeKind,
    #[serde(rename = "sourceId")]
    pub source: Option<EdgeEndpoint>,
    pub source_name: Option<String>,
    pub source_file: String,
    #[serde(rename = "targetId")]
    pub target: EdgeEndpoint,
    pub target_name: String,
    pub target_file: Option<String>,
    pub target_scip_id: Option<String>,
    pub target_is_external: bool,
    pub line: Option<usize>,
    pub col: Option<usize>,
    pub roles: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hop: Option<usize>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileImportRecord {
    pub source_file: String,
    pub target_file: Option<String>,
    pub raw_specifier: String,
    pub external_package: Option<String>,
    pub line: Option<usize>,
}

/// Clone to request cancellation from another thread. Cancellation is permanent.
#[derive(Clone, Debug, Default)]
pub struct CancellationToken(Arc<CancellationState>);

#[derive(Debug, Default)]
struct CancellationState {
    cancelled: AtomicBool,
    #[cfg(feature = "tokio")]
    notify: ::tokio::sync::Notify,
    #[cfg(feature = "tokio")]
    parent: Option<CancellationToken>,
}

impl CancellationToken {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Release);
        #[cfg(feature = "tokio")]
        self.0.notify.notify_waiters();
    }

    pub fn is_cancelled(&self) -> bool {
        #[cfg(feature = "tokio")]
        if let Some(parent) = &self.0.parent
            && parent.is_cancelled()
        {
            return true;
        }
        self.0.cancelled.load(Ordering::Acquire)
    }

    #[cfg(feature = "tokio")]
    pub(crate) fn child(&self) -> Self {
        Self(Arc::new(CancellationState {
            parent: Some(self.clone()),
            ..Default::default()
        }))
    }

    #[cfg(feature = "tokio")]
    pub(crate) async fn cancelled(&self) {
        // Only caller-supplied tokens wait in the queue. Children poll both flags.
        let notified = self.0.notify.notified();
        if !self.is_cancelled() {
            notified.await;
        }
    }
}

/// Milestones emitted synchronously by the indexing thread.
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(
    tag = "stage",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
#[non_exhaustive]
pub enum Progress {
    Discovered {
        files: usize,
        units: usize,
    },
    Loading {
        indexes: usize,
    },
    Running {
        units: usize,
    },
    Ingesting {
        indexes: usize,
    },
    Finalizing {
        symbols: usize,
        edges: usize,
    },
    Indexed {
        files: usize,
        scip_indexed_files: usize,
        symbols: usize,
        duration_ms: u64,
    },
}

impl fmt::Display for Progress {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Discovered { files, units } => {
                write!(f, "Discovered {files} files across {units} units")
            }
            Self::Loading { indexes } => write!(f, "Loading {indexes} precomputed SCIP indexes..."),
            Self::Running { units } => write!(f, "Running SCIP indexers for {units} units..."),
            Self::Ingesting { indexes } => write!(
                f,
                "Collected {indexes} SCIP indexes; ingesting into SQLite..."
            ),
            Self::Finalizing { symbols, edges } => write!(
                f,
                "Finalizing database ({symbols} symbols, {edges} edges)..."
            ),
            Self::Indexed {
                files,
                scip_indexed_files,
                symbols,
                duration_ms,
            } => write!(
                f,
                "Indexed {files} files ({scip_indexed_files} SCIP-indexed, {symbols} symbols) in {duration_ms}ms"
            ),
        }
    }
}

pub type ProgressCallback = Arc<dyn Fn(Progress) + Send + Sync>;

#[derive(Clone)]
pub struct IndexOptions {
    pub root_dir: PathBuf,
    pub db_path: Option<PathBuf>,
    pub scip_files: Vec<PathBuf>,
    pub run_indexers: bool,
    pub indexers: Vec<ScipIndexerSpec>,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub languages: Vec<String>,
    pub respect_gitignore: bool,
    pub max_file_bytes: usize,
    pub concurrency: usize,
    pub timeout: Duration,
    pub strict: bool,
    pub cancel: CancellationToken,
    pub on_progress: Option<ProgressCallback>,
}

impl IndexOptions {
    /// By default runs external tools. Only use live indexing on trusted workspaces.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root_dir: root.into(),
            db_path: None,
            scip_files: vec![],
            run_indexers: true,
            indexers: vec![],
            include: vec![],
            exclude: vec![],
            languages: vec![],
            respect_gitignore: true,
            max_file_bytes: 2 * 1024 * 1024,
            concurrency: 4,
            timeout: Duration::from_secs(120),
            strict: false,
            cancel: CancellationToken::new(),
            on_progress: None,
        }
    }

    pub(crate) fn check_cancelled(&self) -> Result<()> {
        if self.cancel.is_cancelled() {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    }

    pub(crate) fn progress(&self, event: Progress) {
        if let Some(emit) = &self.on_progress {
            emit(event);
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexResult {
    pub db_path: PathBuf,
    pub root_dir: PathBuf,
    pub duration_ms: u64,
    pub files: usize,
    pub scip_indexed_files: usize,
    pub symbols: usize,
    pub edges: usize,
    pub imports: usize,
    pub communities: usize,
    pub units: Vec<UnitRecord>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusResult {
    pub schema_version: usize,
    pub lore_version: String,
    pub root_dir: String,
    pub indexed_at: String,
    pub git_head: Option<String>,
    pub files: usize,
    pub scip_indexed_files: usize,
    pub coverage_percent: f64,
    pub symbols: usize,
    pub edges: usize,
    pub imports: usize,
    pub communities: usize,
    pub units: Vec<UnitRecord>,
}
