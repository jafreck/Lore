//! Read-only operations on a single index generation.

mod files;
mod scan;
pub(crate) mod selector;
mod source;
mod symbols;
mod traversal;

use std::collections::BTreeMap;
use std::ops::Deref;

pub use scan::{EdgeFilter, SymbolFilter};
use serde::{Deserialize, Serialize};

use crate::{
    EdgeKind, EdgeRecord, FileImportRecord, FileRecord, SymbolCandidate, SymbolId, SymbolKind,
    SymbolRecord, SymbolRef, Target, UnitRecord,
};

fn require_positive(name: &str, value: Option<usize>) -> crate::Result<()> {
    if value == Some(0) {
        return Err(crate::Error::Invalid(format!("{name} must be positive")));
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OverviewOptions {
    pub language: Option<String>,
    pub unit: Option<String>,
    pub max_hubs: Option<usize>,
    pub max_directories: Option<usize>,
    /// Omit to descend two levels when a single root directory has nested files.
    pub directory_depth: Option<usize>,
}

impl Default for OverviewOptions {
    fn default() -> Self {
        Self {
            language: None,
            unit: None,
            max_hubs: Some(15),
            max_directories: Some(20),
            directory_depth: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverviewResult {
    pub root_dir: String,
    pub indexed_at: String,
    pub files: usize,
    pub scip_indexed_files: usize,
    pub coverage_percent: f64,
    pub symbols: usize,
    pub edges: usize,
    pub languages: Vec<LanguageSummary>,
    pub units: Vec<UnitRecord>,
    pub directories: Vec<DirectorySummary>,
    pub hubs: Vec<Hub>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanguageSummary {
    pub language: String,
    pub files: usize,
    pub scip_indexed_files: usize,
    pub symbols: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectorySummary {
    pub directory: String,
    pub files: usize,
    pub symbols: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hub {
    pub id: SymbolId,
    pub name: String,
    pub qualified_name: String,
    pub kind: SymbolKind,
    pub file_path: String,
    pub line: usize,
    pub incoming_count: usize,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct ListFilesOptions {
    pub language: Option<String>,
    pub unit: Option<String>,
    pub path_prefix: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ListFileImportsOptions {
    pub language: Option<String>,
    pub unit: Option<String>,
    pub path_prefix: Option<String>,
    pub include_external: bool,
}

impl Default for ListFileImportsOptions {
    fn default() -> Self {
        Self {
            language: None,
            unit: None,
            path_prefix: None,
            include_external: true,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum FileGraphScope {
    #[default]
    Outgoing,
    Internal,
    Touching,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct FileGraphOptions {
    pub language: Option<String>,
    pub unit: Option<String>,
    pub path_prefix: Option<String>,
    pub scope: FileGraphScope,
    pub kinds: Vec<EdgeKind>,
    pub include_same_file: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileGraphEdge {
    pub source_file: String,
    pub target_file: String,
    pub weight: usize,
    pub kinds: BTreeMap<EdgeKind, usize>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileGraphResult {
    pub edges: Vec<FileGraphEdge>,
    pub external_edge_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SearchTarget {
    #[default]
    Symbols,
    Files,
    Both,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchOptions {
    pub query: String,
    pub target: SearchTarget,
    pub kind: Option<SymbolKind>,
    pub language: Option<String>,
    pub unit: Option<String>,
    pub path_prefix: Option<String>,
    pub exported_only: bool,
    /// Positive maximum per category. `None` requests all matches.
    pub limit: Option<usize>,
}

impl SearchOptions {
    pub fn new(query: impl Into<String>) -> Self {
        Self {
            query: query.into(),
            ..Self::default()
        }
    }

    pub fn target(mut self, target: SearchTarget) -> Self {
        self.target = target;
        self
    }

    pub fn kind(mut self, kind: SymbolKind) -> Self {
        self.kind = Some(kind);
        self
    }

    pub fn language(mut self, language: impl Into<String>) -> Self {
        self.language = Some(language.into());
        self
    }

    pub fn unit(mut self, unit: impl Into<String>) -> Self {
        self.unit = Some(unit.into());
        self
    }

    pub fn path_prefix(mut self, path: impl Into<String>) -> Self {
        self.path_prefix = Some(path.into());
        self
    }

    pub fn exported_only(mut self, exported_only: bool) -> Self {
        self.exported_only = exported_only;
        self
    }

    pub fn limit(mut self, limit: impl Into<Option<usize>>) -> Self {
        self.limit = limit.into();
        self
    }
}

impl From<&str> for SearchOptions {
    fn from(query: &str) -> Self {
        Self::new(query)
    }
}

impl From<String> for SearchOptions {
    fn from(query: String) -> Self {
        Self::new(query)
    }
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            query: String::new(),
            target: SearchTarget::Symbols,
            kind: None,
            language: None,
            unit: None,
            path_prefix: None,
            exported_only: false,
            limit: Some(20),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ScoredSymbol {
    #[serde(flatten)]
    pub symbol: SymbolRecord,
    pub score: f64,
}

impl Deref for ScoredSymbol {
    type Target = SymbolRecord;

    fn deref(&self) -> &Self::Target {
        &self.symbol
    }
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct SearchResult {
    pub symbols: Vec<ScoredSymbol>,
    pub files: Vec<FileRecord>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct InspectSymbolOptions {
    pub include_source: bool,
    pub max_preview: Option<usize>,
}

impl Default for InspectSymbolOptions {
    fn default() -> Self {
        Self {
            include_source: false,
            max_preview: Some(10),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct SymbolInspection {
    pub symbol: SymbolRecord,
    pub parent: Option<SymbolCandidate>,
    pub children: Vec<SymbolCandidate>,
    pub counts: SymbolCounts,
    pub preview: SymbolPreview,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<SourceResult>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolCounts {
    pub callers: usize,
    pub callees: usize,
    pub references: usize,
    pub implementations: usize,
    pub supertypes: usize,
    pub type_users: usize,
    pub type_deps: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct SymbolPreview {
    pub callers: Vec<EdgeRecord>,
    pub callees: Vec<EdgeRecord>,
    pub implementations: Vec<EdgeRecord>,
    pub supertypes: Vec<EdgeRecord>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileInspection {
    pub file: FileRecord,
    pub imports: Vec<FileImportRecord>,
    pub importers: Vec<FileImportRecord>,
    pub symbols: Vec<SymbolRecord>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    #[default]
    Incoming,
    Outgoing,
    Both,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationsOptions {
    pub target: Target,
    #[serde(default)]
    pub direction: Direction,
    #[serde(default)]
    pub kinds: Vec<EdgeKind>,
    /// Positive hop count, or `None` for unlimited depth.
    #[serde(default = "relation_depth")]
    pub depth: Option<usize>,
    #[serde(default)]
    pub include_external: bool,
    /// Positive maximum edges. `None` requests all reachable edges within `depth`.
    #[serde(default = "relation_limit")]
    pub limit: Option<usize>,
}

fn relation_depth() -> Option<usize> {
    Some(1)
}

fn relation_limit() -> Option<usize> {
    Some(200)
}

impl RelationsOptions {
    pub fn new(target: Target) -> Self {
        Self {
            target,
            direction: Direction::Incoming,
            kinds: Vec::new(),
            depth: relation_depth(),
            include_external: false,
            limit: relation_limit(),
        }
    }

    pub fn symbol(symbol: impl Into<SymbolRef>) -> Self {
        Self::new(Target::Symbol(symbol.into()))
    }

    pub fn file(path: impl Into<String>) -> Self {
        Self::new(Target::File(path.into()))
    }

    pub fn direction(mut self, direction: Direction) -> Self {
        self.direction = direction;
        self
    }

    pub fn kinds(mut self, kinds: impl IntoIterator<Item = EdgeKind>) -> Self {
        self.kinds = kinds.into_iter().collect();
        self
    }

    pub fn depth(mut self, depth: impl Into<Option<usize>>) -> Self {
        self.depth = depth.into();
        self
    }

    pub fn include_external(mut self, include_external: bool) -> Self {
        self.include_external = include_external;
        self
    }

    pub fn limit(mut self, limit: impl Into<Option<usize>>) -> Self {
        self.limit = limit.into();
        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RelationsAnchor {
    Symbol { symbol: SymbolCandidate },
    File { path: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationsResult {
    pub anchor: RelationsAnchor,
    pub direction: Direction,
    pub depth_used: usize,
    pub edges: Vec<EdgeRecord>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceOptions {
    pub from: SymbolRef,
    pub to: Option<SymbolRef>,
    #[serde(default = "trace_depth")]
    pub max_depth: Option<usize>,
    #[serde(default = "trace_nodes")]
    pub max_nodes: Option<usize>,
    #[serde(default)]
    pub include_source: bool,
    #[serde(default = "trace_lines")]
    pub max_source_lines: Option<usize>,
}

fn trace_depth() -> Option<usize> {
    Some(5)
}
fn trace_nodes() -> Option<usize> {
    Some(50)
}
fn trace_lines() -> Option<usize> {
    Some(40)
}

impl TraceOptions {
    pub fn new(from: impl Into<SymbolRef>) -> Self {
        Self {
            from: from.into(),
            to: None,
            max_depth: trace_depth(),
            max_nodes: trace_nodes(),
            include_source: false,
            max_source_lines: trace_lines(),
        }
    }
}

/// A point-to-point trace. Pass to [`crate::Snapshot::trace`] or [`crate::Index::trace`].
#[derive(Debug, Clone)]
pub struct ShortestPath(TraceOptions);

impl ShortestPath {
    pub fn new(from: impl Into<SymbolRef>, to: impl Into<SymbolRef>) -> Self {
        Self(TraceOptions {
            to: Some(to.into()),
            ..TraceOptions::new(from)
        })
    }
}

/// A forward call tree. Unlike a shortest path, this can be capped by node count.
#[derive(Debug, Clone)]
pub struct CallTree(TraceOptions);

impl CallTree {
    pub fn new(from: impl Into<SymbolRef>) -> Self {
        Self(TraceOptions::new(from))
    }

    /// Limit the tree to a positive number of nodes (`None` for all).
    pub fn max_nodes(mut self, limit: impl Into<Option<usize>>) -> Self {
        self.0.max_nodes = limit.into();
        self
    }
}

macro_rules! trace_builder {
    ($builder:ident) => {
        impl $builder {
            /// Limit traversal to a positive number of hops (`None` for unlimited).
            pub fn max_depth(mut self, depth: impl Into<Option<usize>>) -> Self {
                self.0.max_depth = depth.into();
                self
            }

            /// Include up to `lines` source lines per step (positive or `None` for all).
            pub fn with_source(mut self, lines: impl Into<Option<usize>>) -> Self {
                self.0.include_source = true;
                self.0.max_source_lines = lines.into();
                self
            }
        }

        impl From<$builder> for TraceOptions {
            fn from(value: $builder) -> Self {
                value.0
            }
        }
    };
}

trace_builder!(ShortestPath);
trace_builder!(CallTree);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TraceMode {
    ShortestPath,
    CallTree,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceStep {
    pub depth: usize,
    pub symbol: SymbolCandidate,
    pub call_line: Option<usize>,
    pub call_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TraceResult {
    pub mode: TraceMode,
    pub found: bool,
    pub from: SymbolCandidate,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<SymbolCandidate>,
    pub steps: Vec<TraceStep>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceOptions {
    pub target: Target,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
    #[serde(default)]
    pub context_lines: usize,
}

impl SourceOptions {
    pub fn new(target: Target) -> Self {
        Self {
            target,
            start_line: None,
            end_line: None,
            context_lines: 0,
        }
    }

    pub fn symbol(symbol: impl Into<SymbolRef>) -> Self {
        Self::new(Target::Symbol(symbol.into()))
    }

    pub fn file(path: impl Into<String>) -> Self {
        Self::new(Target::File(path.into()))
    }

    pub fn lines(mut self, range: std::ops::RangeInclusive<usize>) -> Self {
        let (start, end) = range.into_inner();
        self.start_line = Some(start);
        self.end_line = Some(end);
        self
    }

    pub fn context_lines(mut self, lines: usize) -> Self {
        self.context_lines = lines;
        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceResult {
    pub path: String,
    pub language: String,
    pub start_line: usize,
    pub end_line: usize,
    pub total_lines: usize,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<SymbolCandidate>,
}
