//! Private Serde conversions for the in-process language bindings.

use std::ops::ControlFlow;
use std::time::Duration;

use lore::{
    DependencyOptions, Endpoint, Error, IndexOptions, Partition, Projection, Result, Scope,
    Snapshot, SymbolRef, VertexId,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

pub fn decode<T: DeserializeOwned>(input: Value) -> Result<T> {
    serde_json::from_value(input).map_err(|err| Error::Invalid(err.to_string()))
}

pub fn data(value: impl serde::Serialize) -> Result<String> {
    Ok(serde_json::to_string(&value)?)
}

pub fn error(err: Error) -> String {
    let mut error = json!({ "code": err.code(), "message": err.to_string() });
    match err {
        Error::Ambiguous { candidates, .. } => error["candidates"] = json!(candidates),
        Error::Indexing { failed_units, .. } => error["failedUnits"] = json!(failed_units),
        Error::InvalidPartition(diagnostics) => error["diagnostics"] = json!(diagnostics),
        _ => {}
    }
    error.to_string()
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Selector {
    Group(String),
    Vertex(VertexId),
    Boundary(BoundarySelector),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BoundarySelector {
    #[serde(rename = "type")]
    kind: BoundaryKind,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum BoundaryKind {
    Unassigned,
    OutsideScope,
    External,
}

impl Selector {
    fn endpoint(self) -> Result<Endpoint> {
        match self {
            Self::Group(name) => Endpoint::group(&name),
            Self::Vertex(id) => Ok(Endpoint::Vertex(id)),
            Self::Boundary(b) => Ok(Endpoint::Boundary(match b.kind {
                BoundaryKind::Unassigned => lore::Boundary::Unassigned,
                BoundaryKind::OutsideScope => lore::Boundary::OutsideScope,
                BoundaryKind::External => lore::Boundary::External,
            })),
        }
    }
    fn vertex(self) -> Result<VertexId> {
        match self.endpoint()? {
            Endpoint::Vertex(id) => Ok(id),
            Endpoint::Boundary(_) => Err(Error::Invalid("Expected a graph vertex".into())),
        }
    }
}

// Empty struct variants reject stray options; Serde ignores them on unit variants.
#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum ProjectionRequest {
    Partition { groups: Partition },
    Symbol {},
    TopLevel {},
    File {},
    Directory { depth: usize },
    Unit {},
    Community { parent_id: Option<String> },
}

impl From<ProjectionRequest> for Projection {
    fn from(input: ProjectionRequest) -> Self {
        match input {
            ProjectionRequest::Partition { groups } => Self::Partition { groups },
            ProjectionRequest::Symbol {} => Self::Symbol,
            ProjectionRequest::TopLevel {} => Self::TopLevel,
            ProjectionRequest::File {} => Self::File,
            ProjectionRequest::Directory { depth } => Self::Directory { depth },
            ProjectionRequest::Unit {} => Self::Unit,
            ProjectionRequest::Community { parent_id } => Self::Community { parent_id },
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    projection: ProjectionRequest,
    #[serde(default)]
    kinds: Vec<lore::EdgeKind>,
    scope: Option<Scope>,
    impact: Option<Selector>,
    dependencies_of: Option<Selector>,
}

impl Request {
    fn options(&mut self) -> DependencyOptions {
        let options = DependencyOptions::default().kinds(std::mem::take(&mut self.kinds));
        if let Some(scope) = self.scope.take() {
            options.scope(scope)
        } else {
            options
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair {
    from: Selector,
    to: Selector,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GraphReport {
    #[serde(flatten)]
    graph: lore::DependencyGraph,
    condensation: lore::Condensation,
    cycles: Vec<Vec<VertexId>>,
    impact: Option<Vec<VertexId>>,
    dependencies: Option<Vec<VertexId>>,
}

fn evidence(
    view: &Snapshot,
    input: Value,
    size: usize,
    visit: impl FnMut(Vec<lore::DependencyEvidence>) -> Result<ControlFlow<()>>,
) -> Result<()> {
    let (mut request, pair): (Request, Pair) = decode(input)?;
    let options = request.options();
    view.scan_dependency_evidence(
        &request.projection.into(),
        &options,
        &pair.from.endpoint()?,
        &pair.to.endpoint()?,
        size,
        visit,
    )
}

pub fn scan(
    view: &Snapshot,
    operation: &str,
    input: Value,
    size: usize,
    mut deliver: impl FnMut(String) -> Result<ControlFlow<()>>,
) -> Result<()> {
    match operation {
        "symbols" => view.scan_symbols(decode(input)?, size, |batch| deliver(data(batch)?)),
        "edges" => view.scan_edges(decode(input)?, size, |batch| deliver(data(batch)?)),
        "evidence" => evidence(view, input, size, |batch| deliver(data(batch)?)),
        _ => Err(Error::Invalid(format!("Unknown scan: {operation}"))),
    }
}

// Start from the core's defaults. Reject misspelled options, especially runIndexers.
pub fn options(mut input: Map<String, Value>) -> Result<IndexOptions> {
    let root = input
        .remove("rootDir")
        .ok_or_else(|| Error::Invalid("rootDir is required".into()))?;
    let mut options = IndexOptions::new(decode::<String>(root)?);
    for (key, value) in input {
        match key.as_str() {
            "dbPath" => options.db_path = Some(decode(value)?),
            "scipFiles" => options.scip_files = decode(value)?,
            "runIndexers" => options.run_indexers = decode(value)?,
            "indexers" => options.indexers = decode(value)?,
            "include" => options.include = decode(value)?,
            "exclude" => options.exclude = decode(value)?,
            "languages" => options.languages = decode(value)?,
            "respectGitignore" => options.respect_gitignore = decode(value)?,
            "maxFileBytes" => options.max_file_bytes = decode(value)?,
            "concurrency" => options.concurrency = decode(value)?,
            "timeoutMs" => options.timeout = Duration::from_millis(decode(value)?),
            "strict" => options.strict = decode(value)?,
            _ => return Err(Error::Invalid(format!("Unknown indexing option: {key}"))),
        }
    }
    if options.concurrency == 0 {
        return Err(Error::Invalid("concurrency must be positive".into()));
    }
    Ok(options)
}

pub fn query(view: &Snapshot, operation: &str, args: Value) -> Result<String> {
    match operation {
        "snapshotFingerprint" => data(view.snapshot_fingerprint()?),
        "resolveScope" => data(view.resolve_scope(&decode(args)?)?),
        "resolveCommunities" => data(view.resolve_communities(&decode::<Vec<String>>(args)?)?),
        "declarations" => {
            let (scope, top_level): (Scope, bool) = decode(args)?;
            data(view.declarations(&scope, top_level)?)
        }
        "validatePartition" => data(view.validate_partition(&decode(args)?)?),
        "resolvePartition" => {
            let report = view.resolve_partition(&decode(args)?)?.report()?;
            // JS enumerates integer-like object keys numerically, not in native order.
            let groups: Vec<_> = report.groups.into_iter().collect();
            data(json!({"groups":groups,"coverage":report.coverage}))
        }
        "ownerOf" => {
            let (groups, id): (Partition, _) = decode(args)?;
            data(view.resolve_partition(&groups)?.owner_of(&id)?)
        }
        "ownerAt" => {
            let (groups, path, line): (Partition, String, _) = decode(args)?;
            data(view.resolve_partition(&groups)?.owner_at(&path, line)?)
        }
        "dependencyGraph" => {
            let mut request: Request = decode(args)?;
            let options = request.options();
            let graph = view.dependency_graph(&request.projection.into(), &options)?;
            let condensation = graph.condensation_cancellable(view.cancellation_token())?;
            let cycles = condensation
                .components
                .iter()
                .filter(|c| c.len() > 1)
                .cloned()
                .collect();
            let impact = request
                .impact
                .map(|s| graph.transitive_dependents(&s.vertex()?))
                .transpose()?;
            let dependencies = request
                .dependencies_of
                .map(|s| graph.transitive_dependencies(&s.vertex()?))
                .transpose()?;
            data(GraphReport {
                graph,
                condensation,
                cycles,
                impact,
                dependencies,
            })
        }
        "dependencyEvidence" => {
            let (input, limit): (Value, usize) = decode(args)?;
            if limit == 0 {
                return Err(Error::Invalid("limit must be positive".into()));
            }
            let mut items = Vec::new();
            let mut truncated = false;
            evidence(view, input, limit.min(256), |batch| {
                if batch.len() > limit - items.len() {
                    items.extend(batch.into_iter().take(limit - items.len()));
                    truncated = true;
                    return Ok(ControlFlow::Break(()));
                }
                items.extend(batch);
                Ok(ControlFlow::Continue(()))
            })?;
            data(json!({"items":items,"truncated":truncated}))
        }
        "status" => data(view.status()?),
        "overview" => data(view.overview(decode(args)?)?),
        "listFiles" => data(view.list_files(decode(args)?)?),
        "listFileImports" => data(view.list_file_imports(decode(args)?)?),
        "fileGraph" => data(view.file_graph(decode(args)?)?),
        "search" => data(view.search(decode::<lore::SearchOptions>(args)?)?),
        "inspectFile" => data(view.inspect_file(&decode::<String>(args)?)?),
        "inspectSymbol" => {
            let (selector, options): (SymbolRef, _) = decode(args)?;
            data(view.inspect_symbol(selector, options)?)
        }
        "relations" => data(view.relations(decode(args)?)?),
        "trace" => data(view.trace(decode::<lore::TraceOptions>(args)?)?),
        "source" => data(view.source(decode(args)?)?),
        "communityGraph" => data(view.community_graph(decode(args)?)?),
        "resolveCommunity" => {
            let (id, options): (String, _) = decode(args)?;
            data(view.resolve_community(&id, options)?)
        }
        "file" => data(view.file(&decode::<String>(args)?)?),
        "symbol" => data(view.symbol(&decode(args)?)?),
        "symbolsById" => data(view.symbols_by_id(&decode::<Vec<_>>(args)?)?),
        "resolveSymbol" => data(view.resolve_symbol(decode::<SymbolRef>(args)?)?),
        "callers" => data(view.callers(decode::<SymbolRef>(args)?)?),
        "callees" => data(view.callees(decode::<SymbolRef>(args)?)?),
        "callTree" => data(view.call_tree(decode::<SymbolRef>(args)?)?),
        "shortestPath" => {
            let (from, to): (SymbolRef, SymbolRef) = decode(args)?;
            data(view.shortest_path(from, to)?)
        }
        _ => Err(Error::Invalid(format!("Unknown operation: {operation}"))),
    }
}
