//! Snapshot-local source ownership and explainable, directed dependencies.
//! Groups are arbitrary names. A dependency points from user to dependency;
//! internal and boundary occurrences are counted separately from graph edges.
//! Identifiers and paths use binary UTF-8 order, kinds use [`EdgeKind`] order.
//!
//! ```no_run
//! use lore::{DependencyOptions, EdgeKind, Endpoint, Partition, Scope};
//! use std::ops::ControlFlow;
//! # fn inspect(view: &lore::Snapshot) -> lore::Result<()> {
//! let groups = Partition::new()
//!     .group("app", Scope::new().file("src/main.ts"))
//!     .group("auth", Scope::new().lines("src/auth.ts", 1..=11))
//!     .group("format", Scope::new().lines("src/auth.ts", 13..=15));
//! let resolved = view.resolve_partition(&groups)?;
//! let calls = DependencyOptions::default().kinds([EdgeKind::Call]);
//! let graph = resolved.dependency_graph(&calls)?;
//! println!("{:?}", graph.dependency_order());
//! resolved.scan_dependency_evidence(&calls, &Endpoint::group("auth")?,
//!     &Endpoint::group("format")?, 128, |batch| {
//!         for site in batch { println!("{}:{:?}", site.source_file, site.line); }
//!         Ok(ControlFlow::Continue(()))
//!     })?;
//! # Ok(()) }
//! ```

mod algorithms;
mod catalog;
mod fingerprint;
mod graph;
mod ownership;
pub use ownership::{PartitionReport, ResolvedPartition};

use crate::{EdgeKind, Error, Result, SymbolId, SymbolKind};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::RangeInclusive;

/// An opaque, case-sensitive, nonblank caller-supplied name.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "String")]
pub struct GroupId(String);

impl TryFrom<String> for GroupId {
    type Error = Error;
    fn try_from(id: String) -> Result<Self> {
        if id.trim().is_empty() {
            return Err(Error::Invalid("Blank group ID".into()));
        }
        Ok(Self(id))
    }
}

impl TryFrom<&str> for GroupId {
    type Error = Error;
    fn try_from(id: &str) -> Result<Self> {
        id.to_owned().try_into()
    }
}

impl AsRef<str> for GroupId {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for GroupId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Inclusive, one-based file-local lines.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceRange {
    pub path: String,
    pub start: usize,
    pub end: usize,
}

/// Union of selections. An empty explicit scope never selects everything.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Scope {
    all: bool,
    files: Vec<String>,
    directories: Vec<String>,
    ranges: Vec<SourceRange>,
    symbols: Vec<SymbolId>,
    communities: Vec<String>,
}

impl Scope {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn all() -> Self {
        Self {
            all: true,
            ..Self::new()
        }
    }
    pub fn file(mut self, path: impl Into<String>) -> Self {
        self.files.push(path.into());
        self
    }
    pub fn directory(mut self, path: impl Into<String>) -> Self {
        self.directories.push(path.into());
        self
    }
    pub fn lines(mut self, path: impl Into<String>, range: RangeInclusive<usize>) -> Self {
        let (start, end) = range.into_inner();
        self.ranges.push(SourceRange {
            path: path.into(),
            start,
            end,
        });
        self
    }
    pub fn symbol(mut self, id: impl Into<SymbolId>) -> Self {
        self.symbols.push(id.into());
        self
    }
    pub fn community(mut self, id: impl Into<String>) -> Self {
        self.communities.push(id.into());
        self
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Group {
    id: String,
    scope: Scope,
}

/// Keep the original sequence until validation so duplicates cannot overwrite.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(transparent)]
pub struct Partition(Vec<Group>);

impl Partition {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn group(mut self, id: impl Into<String>, scope: Scope) -> Self {
        self.0.push(Group {
            id: id.into(),
            scope,
        });
        self
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Projection {
    Partition { groups: Partition },
    Symbol,
    TopLevel,
    File,
    Directory { depth: usize },
    Unit,
    Community { parent_id: Option<String> },
}

/// Empty kinds means all. Scope selects touching occurrences, not the catalog.
#[derive(Clone, Debug, Default)]
pub struct DependencyOptions {
    kinds: BTreeSet<EdgeKind>,
    scope: Option<Scope>,
}

impl DependencyOptions {
    pub fn kinds(mut self, kinds: impl IntoIterator<Item = EdgeKind>) -> Self {
        self.kinds = kinds.into_iter().collect();
        self
    }
    pub fn scope(mut self, scope: Scope) -> Self {
        self.scope = Some(scope);
        self
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(
    tag = "type",
    content = "id",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum VertexId {
    Group(GroupId),
    Symbol(SymbolId),
    TopLevel(SymbolId),
    File(String),
    Directory(String),
    Unit(String),
    Community(String),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Boundary {
    Unassigned,
    OutsideScope,
    External,
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Endpoint {
    Vertex(VertexId),
    Boundary(Boundary),
}

impl Endpoint {
    pub fn group(name: &str) -> Result<Self> {
        Ok(Self::Vertex(VertexId::Group(name.try_into()?)))
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Declaration {
    pub id: SymbolId,
    pub parent_id: Option<SymbolId>,
    pub top_level_id: SymbolId,
    pub path: String,
    pub name: String,
    pub kind: SymbolKind,
    pub start_line: usize,
    pub start_col: usize,
    pub end_line: usize,
    pub end_col: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct PartitionDiagnostic {
    pub code: &'static str,
    pub groups: Vec<String>,
    pub selector: String,
    pub symbol_id: Option<SymbolId>,
    pub actual: Option<SourceRange>,
    pub expected: Option<SourceRange>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Membership {
    pub files: Vec<String>,
    pub ranges: Vec<SourceRange>,
    pub symbols: Vec<SymbolId>,
    pub recognized_files: usize,
    pub scip_indexed_files: usize,
    pub source_lines: u64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Coverage {
    pub unassigned_files: Vec<String>,
    pub unassigned_symbols: Vec<SymbolId>,
    pub uncovered: Vec<SourceRange>,
    pub unindexed_files: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct CountsByKind {
    pub weight: u64,
    pub by_kind: BTreeMap<EdgeKind, u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DependencyNode {
    pub id: VertexId,
    pub internal: CountsByKind,
    pub incoming_boundary: CountsByKind,
    pub outgoing_boundary: CountsByKind,
    pub external: CountsByKind,
    pub dependencies: Vec<VertexId>,
    pub dependents: Vec<VertexId>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DependencyEdge {
    pub from: VertexId,
    pub to: VertexId,
    #[serde(flatten)]
    pub counts: CountsByKind,
}

#[derive(Clone, Debug, Serialize)]
#[non_exhaustive]
pub struct BoundaryEdge {
    pub from: Endpoint,
    pub to: Endpoint,
    #[serde(flatten)]
    pub counts: CountsByKind,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DependencyEvidence {
    pub from: Endpoint,
    pub to: Endpoint,
    pub source_id: Option<SymbolId>,
    pub source_file: String,
    pub line: Option<usize>,
    pub col: Option<usize>,
    pub kind: EdgeKind,
    pub roles: i32,
    pub target_id: SymbolId,
    pub target_name: String,
    pub target_scip_id: Option<String>,
    pub target: Option<Declaration>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DependencyGraph {
    nodes: Vec<DependencyNode>,
    edges: Vec<DependencyEdge>,
    boundaries: Vec<BoundaryEdge>,
    total: CountsByKind,
    external: CountsByKind,
    coverage: Coverage,
    analysis_fingerprint: String,
}

/// Components are sorted by their smallest member. Arcs and dependency-first
/// order use zero-based indices into `components`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Condensation {
    pub components: Vec<Vec<VertexId>>,
    pub edges: Vec<(usize, usize)>,
    pub dependency_order: Vec<usize>,
}
