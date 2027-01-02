//! Read-only operations on a single index generation.

mod files;
mod selector;
mod source;
mod symbols;
mod traversal;

use std::collections::BTreeMap;
use std::ops::Deref;

use serde::{Deserialize, Serialize};

use crate::{
    EdgeKind, EdgeRecord, FileImportRecord, FileRecord, SymbolCandidate, SymbolId, SymbolKind,
    SymbolRecord, SymbolRef, UnitRecord,
};

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct OverviewOptions {
    pub language: Option<String>,
    pub unit: Option<String>,
    pub max_hubs: usize,
    pub max_directories: usize,
    /// Omit to descend two levels when a single root directory has nested files.
    pub directory_depth: Option<usize>,
}

impl Default for OverviewOptions {
    fn default() -> Self {
        Self {
            language: None,
            unit: None,
            max_hubs: 15,
            max_directories: 20,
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
    pub kind: Option<String>,
    pub language: Option<String>,
    pub unit: Option<String>,
    pub path_prefix: Option<String>,
    pub exported_only: bool,
    /// Maximum per category. `None` requests all matches.
    pub limit: Option<usize>,
}

impl SearchOptions {
    pub fn new(query: impl Into<String>) -> Self {
        Self {
            query: query.into(),
            ..Self::default()
        }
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
    pub max_preview: usize,
}

impl Default for InspectSymbolOptions {
    fn default() -> Self {
        Self {
            include_source: false,
            max_preview: 10,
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
#[serde(default, rename_all = "camelCase")]
pub struct RelationsOptions {
    pub symbol: Option<SymbolRef>,
    pub file: Option<String>,
    pub direction: Direction,
    pub kinds: Vec<EdgeKind>,
    pub depth: usize,
    pub include_external: bool,
    /// Maximum edges. `None` requests all reachable edges within `depth`.
    pub limit: Option<usize>,
}

impl Default for RelationsOptions {
    fn default() -> Self {
        Self {
            symbol: None,
            file: None,
            direction: Direction::Incoming,
            kinds: Vec::new(),
            depth: 1,
            include_external: false,
            limit: Some(200),
        }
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
    pub max_depth: usize,
    #[serde(default = "trace_nodes")]
    pub max_nodes: usize,
    #[serde(default)]
    pub include_source: bool,
    #[serde(default = "trace_lines")]
    pub max_source_lines: usize,
}

fn trace_depth() -> usize {
    5
}
fn trace_nodes() -> usize {
    50
}
fn trace_lines() -> usize {
    40
}

impl TraceOptions {
    pub fn new(from: SymbolRef) -> Self {
        Self {
            from,
            to: None,
            max_depth: trace_depth(),
            max_nodes: trace_nodes(),
            include_source: false,
            max_source_lines: trace_lines(),
        }
    }
}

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

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct SourceOptions {
    pub symbol: Option<SymbolRef>,
    pub symbol_id: Option<SymbolId>,
    pub path: Option<String>,
    pub start_line: Option<usize>,
    pub end_line: Option<usize>,
    pub context_lines: usize,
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
