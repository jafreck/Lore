use super::catalog::{Catalog, Selection};
use super::ownership::Owners;
use super::*;
use crate::Snapshot;
use rusqlite::Row;
use std::ops::ControlFlow;

impl CountsByKind {
    fn increment(&mut self, kind: EdgeKind) -> Result<()> {
        self.weight = self
            .weight
            .checked_add(1)
            .ok_or_else(|| Error::Invalid("Occurrence count overflow".into()))?;
        // Each individual kind is bounded by the checked total.
        *self.by_kind.entry(kind).or_default() += 1;
        Ok(())
    }
}

impl DependencyNode {
    fn new(id: VertexId) -> Self {
        Self {
            id,
            internal: Default::default(),
            incoming_boundary: Default::default(),
            outgoing_boundary: Default::default(),
            external: Default::default(),
            dependencies: Vec::new(),
            dependents: Vec::new(),
        }
    }
}

fn node<'a>(
    nodes: &'a mut BTreeMap<VertexId, DependencyNode>,
    id: &VertexId,
) -> &'a mut DependencyNode {
    nodes
        .entry(id.clone())
        .or_insert_with(|| DependencyNode::new(id.clone()))
}

impl Selection {
    fn site(&self, path: &str, line: Option<usize>, source: Option<&Declaration>) -> bool {
        if self.whole.contains(path) {
            return true;
        }
        if let Some(line) = line
            && let Some(spans) = self.spans.get(path)
        {
            let contains = |line| {
                let i = spans.partition_point(|s| s.end < line);
                spans.get(i).is_some_and(|s| s.start <= line)
            };
            if contains(line) {
                return true;
            }
            if source.is_some_and(|d| contains(d.start_line)) {
                return false;
            }
        }
        source.is_some_and(|d| self.symbols.contains(&d.id))
    }
}

struct Analysis<'a> {
    catalog: &'a Catalog<'a>,
    owners: &'a Owners,
    options: &'a DependencyOptions,
    selection: Option<Selection>,
}

struct Occurrence<'r> {
    row: &'r Row<'r>,
    from: Endpoint,
    to: Endpoint,
    kind: EdgeKind,
    source_id: Option<SymbolId>,
    source_file: String,
    line: Option<usize>,
    target_id: SymbolId,
}

fn endpoint(inside: bool, owner: Option<&VertexId>) -> Endpoint {
    if !inside {
        Endpoint::Boundary(Boundary::OutsideScope)
    } else if let Some(owner) = owner {
        Endpoint::Vertex(owner.clone())
    } else {
        Endpoint::Boundary(Boundary::Unassigned)
    }
}

impl<'a> Analysis<'a> {
    fn new(
        catalog: &'a Catalog,
        owners: &'a Owners,
        options: &'a DependencyOptions,
    ) -> Result<Self> {
        let selection = options
            .scope
            .as_ref()
            .map(|scope| catalog.scope(scope))
            .transpose()?
            .filter(|s| s.whole.len() != catalog.files.len());
        Ok(Self {
            catalog,
            owners,
            options,
            selection,
        })
    }

    /// Stream raw facts once. Only evidence requires a stable occurrence sort.
    fn scan(
        &self,
        ordered: bool,
        mut visit: impl FnMut(Occurrence) -> Result<ControlFlow<()>>,
    ) -> Result<()> {
        let view = self.catalog.view;
        let mut sql = "SELECT kind,source_file,source_id,line,target_id,col,roles,target_name,target_scip_id FROM edges".to_owned();
        if !self.options.kinds.is_empty() {
            sql.push_str(" WHERE kind IN (SELECT value FROM json_each(?1))");
        }
        if ordered {
            sql.push_str(" ORDER BY source_file,line,col,source_id,target_id,kind,roles,target_name,target_scip_id");
        }
        let mut stmt = view.db.prepare(&sql)?;
        let mut rows = if self.options.kinds.is_empty() {
            stmt.query([])?
        } else {
            stmt.query([serde_json::to_string(&self.options.kinds)?])?
        };
        while let Some(row) = rows.next()? {
            view.check_cancelled()?;
            let source_file: String = row.get(1)?;
            let source_id: Option<SymbolId> = row.get(2)?;
            let line = row.get(3)?;
            let target_id: SymbolId = row.get(4)?;
            let source = source_id
                .as_ref()
                .and_then(|id| self.catalog.symbols.get(id))
                .filter(|d| d.path == source_file);
            let resolved = self.catalog.symbols.contains_key(&target_id);
            let inside_source = self
                .selection
                .as_ref()
                .is_none_or(|s| s.site(&source_file, line, source));
            let inside_target = resolved
                && self
                    .selection
                    .as_ref()
                    .is_none_or(|s| s.symbols.contains(&target_id));
            if !inside_source && !inside_target {
                continue;
            }
            let from = endpoint(
                inside_source,
                self.owners.site(&source_file, line).or_else(|| {
                    let d = source?;
                    // Only symbolic selections follow the source identity outside
                    // an explicit range. A missing site can use either owner.
                    if line.is_some()
                        && self.owners.site(&source_file, Some(d.start_line)).is_some()
                    {
                        return None;
                    }
                    self.owners.symbols.get(&d.id)
                }),
            );
            let to = if resolved {
                endpoint(inside_target, self.owners.symbols.get(&target_id))
            } else {
                Endpoint::Boundary(Boundary::External)
            };
            if visit(Occurrence {
                row,
                from,
                to,
                kind: row.get(0)?,
                source_id,
                source_file,
                line,
                target_id,
            })?
            .is_break()
            {
                break;
            }
        }
        view.check_cancelled()
    }

    fn vertices(&self) -> Result<BTreeSet<VertexId>> {
        let Some(scope) = &self.selection else {
            return Ok(self.owners.ids.clone());
        };
        let mut ids = BTreeSet::new();
        for id in &scope.symbols {
            self.catalog.view.check_cancelled()?;
            if let Some(owner) = self.owners.symbols.get(id) {
                ids.insert(owner.clone());
            }
        }
        for path in scope.whole.iter().chain(scope.spans.keys()) {
            self.catalog.view.check_cancelled()?;
            if let Some(owner) = self.owners.files.get(path) {
                ids.insert(owner.clone());
            }
            if let Some(spans) = self.owners.spans.get(path) {
                for (span, owner) in spans {
                    if scope.spans.get(path).is_none_or(|ranges| {
                        let i = ranges.partition_point(|s| s.end < span.start);
                        ranges.get(i).is_some_and(|s| s.start <= span.end)
                    }) {
                        ids.insert(owner.clone());
                    }
                }
            }
        }
        Ok(ids)
    }

    fn graph(&self, projection: Option<&Projection>) -> Result<DependencyGraph> {
        let mut nodes: BTreeMap<_, _> = self
            .vertices()?
            .into_iter()
            .map(|id| (id.clone(), DependencyNode::new(id)))
            .collect();
        let mut pairs = BTreeMap::<_, CountsByKind>::new();
        let mut boundaries = BTreeMap::<_, CountsByKind>::new();
        let mut total = CountsByKind::default();
        let mut external = CountsByKind::default();
        self.scan(false, |e| {
            total.increment(e.kind)?;
            let is_external = e.to == Endpoint::Boundary(Boundary::External);
            if is_external {
                external.increment(e.kind)?;
            }
            match (&e.from, &e.to) {
                (Endpoint::Vertex(a), Endpoint::Vertex(b)) if a == b => {
                    node(&mut nodes, a).internal.increment(e.kind)?;
                }
                (Endpoint::Vertex(a), Endpoint::Vertex(b)) => {
                    pairs
                        .entry((a.clone(), b.clone()))
                        .or_default()
                        .increment(e.kind)?;
                }
                _ => {
                    if let Endpoint::Vertex(id) = &e.from {
                        let node = node(&mut nodes, id);
                        node.outgoing_boundary.increment(e.kind)?;
                        if is_external {
                            node.external.increment(e.kind)?;
                        }
                    }
                    if let Endpoint::Vertex(id) = &e.to {
                        node(&mut nodes, id).incoming_boundary.increment(e.kind)?;
                    }
                    boundaries
                        .entry((e.from, e.to))
                        .or_default()
                        .increment(e.kind)?;
                }
            }
            Ok(ControlFlow::Continue(()))
        })?;
        let mut edges = Vec::with_capacity(pairs.len());
        for ((from, to), counts) in pairs {
            self.catalog.view.check_cancelled()?;
            node(&mut nodes, &from).dependencies.push(to.clone());
            node(&mut nodes, &to).dependents.push(from.clone());
            edges.push(DependencyEdge { from, to, counts });
        }
        let mut graph = DependencyGraph {
            nodes: nodes.into_values().collect(),
            edges,
            boundaries: boundaries
                .into_iter()
                .map(|((from, to), counts)| BoundaryEdge { from, to, counts })
                .collect(),
            total,
            external,
            coverage: self.owners.coverage(self.catalog)?,
            analysis_fingerprint: String::new(),
        };
        graph.analysis_fingerprint = fingerprint::analysis(
            projection,
            self.owners,
            &self.selection,
            &self.options.kinds,
            &graph,
        )?;
        self.catalog.view.check_cancelled()?;
        Ok(graph)
    }

    fn evidence(
        &self,
        from: &Endpoint,
        to: &Endpoint,
        batch_size: usize,
        mut visit: impl FnMut(Vec<DependencyEvidence>) -> Result<ControlFlow<()>>,
    ) -> Result<()> {
        if batch_size == 0 {
            return Err(Error::Invalid("batch_size must be positive".into()));
        }
        for endpoint in [from, to] {
            if let Endpoint::Vertex(id) = endpoint
                && !self.owners.ids.contains(id)
            {
                return Err(Error::Invalid(format!("Unknown vertex: {id:?}")));
            }
        }
        let mut batch = Vec::new();
        self.scan(true, |e| {
            if &e.from != from || &e.to != to {
                return Ok(ControlFlow::Continue(()));
            }
            batch.push(DependencyEvidence {
                from: e.from,
                to: e.to,
                source_id: e.source_id,
                source_file: e.source_file,
                line: e.line,
                col: e.row.get(5)?,
                roles: e.row.get(6)?,
                kind: e.kind,
                target_name: e.row.get(7)?,
                target_scip_id: e.row.get(8)?,
                target: self.catalog.symbols.get(&e.target_id).cloned(),
                target_id: e.target_id,
            });
            if batch.len() == batch_size {
                visit(std::mem::take(&mut batch))
            } else {
                Ok(ControlFlow::Continue(()))
            }
        })?;
        if !batch.is_empty() {
            let _ = visit(batch)?;
        }
        self.catalog.view.check_cancelled()
    }
}

impl Snapshot {
    fn project<T>(
        &self,
        projection: &Projection,
        options: &DependencyOptions,
        work: impl FnOnce(Analysis) -> Result<T>,
    ) -> Result<T> {
        if let Projection::Partition { groups } = projection {
            let resolved = self.resolve_partition(groups)?;
            return work(Analysis::new(&resolved.catalog, &resolved.owners, options)?);
        }
        let catalog = Catalog::load(self)?;
        let owners = Owners::builtin(&catalog, projection)?;
        work(Analysis::new(&catalog, &owners, options)?)
    }

    pub fn dependency_graph(
        &self,
        projection: &Projection,
        options: &DependencyOptions,
    ) -> Result<DependencyGraph> {
        self.project(projection, options, |a| {
            a.graph(if matches!(projection, Projection::Partition { .. }) {
                None
            } else {
                Some(projection)
            })
        })
    }

    pub fn scan_dependency_evidence(
        &self,
        projection: &Projection,
        options: &DependencyOptions,
        from: &Endpoint,
        to: &Endpoint,
        batch_size: usize,
        visit: impl FnMut(Vec<DependencyEvidence>) -> Result<ControlFlow<()>>,
    ) -> Result<()> {
        self.project(projection, options, |a| {
            a.evidence(from, to, batch_size, visit)
        })
    }
}

impl ResolvedPartition<'_> {
    pub fn dependency_graph(&self, options: &DependencyOptions) -> Result<DependencyGraph> {
        Analysis::new(&self.catalog, &self.owners, options)?.graph(None)
    }

    /// A second pass on this exact generation, including internal and boundary pairs.
    pub fn scan_dependency_evidence(
        &self,
        options: &DependencyOptions,
        from: &Endpoint,
        to: &Endpoint,
        batch_size: usize,
        visit: impl FnMut(Vec<DependencyEvidence>) -> Result<ControlFlow<()>>,
    ) -> Result<()> {
        Analysis::new(&self.catalog, &self.owners, options)?.evidence(from, to, batch_size, visit)
    }
}

impl DependencyGraph {
    pub fn nodes(&self) -> &[DependencyNode] {
        &self.nodes
    }
    pub fn edges(&self) -> &[DependencyEdge] {
        &self.edges
    }
    pub fn boundaries(&self) -> &[BoundaryEdge] {
        &self.boundaries
    }
    pub fn total(&self) -> &CountsByKind {
        &self.total
    }
    pub fn external(&self) -> &CountsByKind {
        &self.external
    }
    pub fn coverage(&self) -> &Coverage {
        &self.coverage
    }
    pub fn analysis_fingerprint(&self) -> &str {
        &self.analysis_fingerprint
    }
}
