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
    #[error("Indexing cancelled")]
    Cancelled,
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
            Self::Invalid(_) => "INVALID_ARGUMENT",
            Self::SymbolNotFound(_) => "SYMBOL_NOT_FOUND",
            Self::Ambiguous { .. } => "AMBIGUOUS_SYMBOL",
            Self::FileNotFound(_) => "FILE_NOT_FOUND",
            Self::CommunityNotFound(_) => "COMMUNITY_NOT_FOUND",
            Self::Schema(_) => "SCHEMA_INCOMPATIBLE",
            Self::Indexing { .. } => "INDEXING_FAILED",
            Self::Cancelled => "CANCELLED",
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
        kind: Option<String>,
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

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EdgeRecord {
    pub kind: EdgeKind,
    pub source_id: Option<SymbolId>,
    pub source_name: Option<String>,
    pub source_file: String,
    pub target_id: SymbolId,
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

pub type Progress = Arc<dyn Fn(&str) + Send + Sync>;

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
    pub cancel: Arc<AtomicBool>,
    pub on_progress: Option<Progress>,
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
            cancel: Arc::default(),
            on_progress: None,
        }
    }

    pub(crate) fn check_cancelled(&self) -> Result<()> {
        if self.cancel.load(Ordering::Relaxed) {
            Err(Error::Cancelled)
        } else {
            Ok(())
        }
    }

    pub(crate) fn progress(&self, message: &str) {
        if let Some(emit) = &self.on_progress {
            emit(message);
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
