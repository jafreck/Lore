//! Deterministic communities of top-level symbols and files. Only leaves own
//! members; a parent's membership is the union of its descendants.

mod entities;
mod louvain;
mod read;
#[cfg(test)]
mod tests;
mod tree;
pub(crate) use entities::local_roots;
pub(crate) use read::SUBTREE;

use crate::{Result, SymbolId, SymbolKind};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

pub(crate) fn rebuild(db: &rusqlite::Connection) -> Result<()> {
    let graph = entities::EntityGraph::load(db)?;
    tree::persist(db, &graph)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommunityNodeKind {
    Community,
    File,
    SymbolSlice,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CommunityGraphOptions {
    /// `None` selects the roots. Otherwise return this node's immediate children.
    pub parent_id: Option<String>,
    /// Defaults to 50; `None` includes every node.
    pub max_nodes: Option<usize>,
    /// Defaults to 200; `None` includes all edges between visible nodes.
    pub max_edges: Option<usize>,
}

impl Default for CommunityGraphOptions {
    fn default() -> Self {
        Self {
            parent_id: None,
            max_nodes: Some(50),
            max_edges: Some(200),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityGraphNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub label: String,
    pub kind: CommunityNodeKind,
    /// Height above leaves, not depth below the roots.
    pub level: usize,
    pub file_count: usize,
    pub symbol_count: usize,
    pub total_lines: usize,
    pub hub_symbols: Vec<String>,
    pub sample_files: Vec<String>,
    pub can_drill_down: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityGraphEdge {
    pub from: String,
    pub to: String,
    pub weight: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityScopeCrumb {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityGraphTotals {
    pub nodes: usize,
    pub edges: usize,
    pub files: usize,
    pub symbols: usize,
    pub lines: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityGraphResult {
    pub parent_id: Option<String>,
    pub level: usize,
    pub scope: Vec<CommunityScopeCrumb>,
    pub nodes: Vec<CommunityGraphNode>,
    pub edges: Vec<CommunityGraphEdge>,
    /// Counts for the full scope, before either cap is applied.
    pub totals: CommunityGraphTotals,
    pub truncated_nodes: bool,
    pub truncated_edges: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ResolveCommunityOptions {
    /// Defaults to true. Omitting symbols never truncates the file ranges.
    pub include_symbols: Option<bool>,
    /// Defaults to 200; `None` includes every symbol.
    pub max_symbols: Option<usize>,
}

impl Default for ResolveCommunityOptions {
    fn default() -> Self {
        Self {
            include_symbols: Some(true),
            max_symbols: Some(200),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedCommunitySymbol {
    pub id: SymbolId,
    pub file_path: String,
    pub name: String,
    pub kind: SymbolKind,
    pub signature: Option<String>,
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedCommunityFile {
    pub file_path: String,
    pub total_lines: usize,
    pub owned_lines: usize,
    pub ranges: Vec<CommunityLineRange>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommunityResolution {
    pub id: String,
    pub parent_id: Option<String>,
    pub label: String,
    pub kind: CommunityNodeKind,
    pub level: usize,
    pub file_count: usize,
    pub symbol_count: usize,
    pub total_lines: usize,
    pub hub_symbols: Vec<String>,
    pub sample_files: Vec<String>,
    pub can_drill_down: bool,
    pub whole_files: Vec<String>,
    pub partial_files: Vec<ResolvedCommunityFile>,
    pub symbols: Vec<ResolvedCommunitySymbol>,
    pub truncated_symbols: bool,
}

// In-memory ties and ID payloads use UTF-16 code units, unlike SQLite's BINARY order.
fn compare_text(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// A 1-based, inclusive interval of source lines.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize)]
pub struct CommunityLineRange {
    pub start: usize,
    pub end: usize,
}

impl CommunityLineRange {
    fn clamped(start: i64, end: i64, lines: usize) -> Self {
        let limit = if lines == 0 { usize::MAX } else { lines };
        let start = (start.max(1) as usize).min(limit);
        let end = (end.max(1) as usize).min(limit).max(start);
        Self { start, end }
    }

    fn distance(self, other: Self) -> usize {
        self.start
            .max(other.start)
            .saturating_sub(self.end.min(other.end))
    }
}

pub(crate) fn merge_ranges(
    mut spans: Vec<CommunityLineRange>,
    lines: usize,
) -> (Vec<CommunityLineRange>, usize) {
    if lines == 0 {
        return (Vec::new(), 0);
    }
    for span in &mut spans {
        span.start = span.start.clamp(1, lines);
        span.end = span.end.clamp(1, lines);
    }
    spans.sort_unstable();
    let mut merged: Vec<CommunityLineRange> = Vec::new();
    for span in spans.into_iter().filter(|s| s.start <= s.end) {
        if let Some(last) = merged.last_mut()
            && span.start <= last.end.saturating_add(1)
        {
            last.end = last.end.max(span.end);
        } else {
            merged.push(span);
        }
    }
    let count = merged.iter().map(|s| s.end - s.start + 1).sum();
    (merged, count)
}
