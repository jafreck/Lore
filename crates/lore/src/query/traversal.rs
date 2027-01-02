use std::collections::{HashMap, HashSet, VecDeque, hash_map::Entry};

use rusqlite::Statement;

use super::selector::*;
use super::{
    CallTree, Direction, RelationsAnchor, RelationsOptions, RelationsResult, ShortestPath,
    TraceMode, TraceOptions, TraceResult, TraceStep,
};
use crate::{EdgeEndpoint, EdgeKind, EdgeRecord, Result, Snapshot, SymbolId, SymbolRef, Target};

#[derive(Default)]
struct Walk {
    edges: Vec<EdgeRecord>,
    truncated: bool,
}

impl Walk {
    fn merge(mut self, mut outgoing: Self, limit: Option<usize>) -> Self {
        // Claim the incoming half first. Only distinct outgoing edges spend the
        // remaining budget; give any slack back to incoming in BFS order.
        let cap = limit.unwrap_or(usize::MAX);
        let extra = self.edges.split_off(cap.div_ceil(2).min(self.edges.len()));
        let mut seen: HashSet<_> = self.edges.iter().map(edge_key).collect();
        let mut keep = |edge: &EdgeRecord| seen.insert(edge_key(edge)) && seen.len() <= cap;
        outgoing.edges.retain(&mut keep);
        self.edges.extend(extra.into_iter().filter(keep));
        self.edges.extend(outgoing.edges);
        self.truncated |= outgoing.truncated || seen.len() > cap;
        self
    }
}

fn edge_key(e: &EdgeRecord) -> impl std::hash::Hash + Eq + use<> {
    (
        e.kind,
        e.source.clone(),
        e.target.clone(),
        e.source_file.clone(),
        e.line,
        e.col,
    )
}

impl Snapshot {
    /// Direct incoming call sites, using the usual relations limit.
    pub fn callers(&self, symbol: impl Into<SymbolRef>) -> Result<RelationsResult> {
        self.relations(RelationsOptions::symbol(symbol).kinds([EdgeKind::Call]))
    }

    /// Direct outgoing calls to indexed symbols, using the usual relations limit.
    pub fn callees(&self, symbol: impl Into<SymbolRef>) -> Result<RelationsResult> {
        self.relations(
            RelationsOptions::symbol(symbol)
                .kinds([EdgeKind::Call])
                .direction(Direction::Outgoing),
        )
    }

    pub fn relations(&self, options: RelationsOptions) -> Result<RelationsResult> {
        super::require_positive("limit", options.limit)?;
        super::require_positive("depth", options.depth)?;
        let anchor = match &options.target {
            Target::Symbol(selector) => RelationsAnchor::Symbol {
                symbol: candidate(&self.resolve_symbol(selector)?),
            },
            Target::File(input) => RelationsAnchor::File {
                path: self.file(input)?.ok_or_else(|| missing_file(input))?.path,
            },
        };
        let walk = |incoming| self.walk(&anchor, &options, incoming);
        let result = match options.direction {
            Direction::Incoming => walk(true)?,
            Direction::Outgoing => walk(false)?,
            // Either direction can overlap the other completely. Walk each
            // only once, up to the overall cap, before dividing the budget.
            Direction::Both => walk(true)?.merge(walk(false)?, options.limit),
        };
        Ok(RelationsResult {
            anchor,
            direction: options.direction,
            depth_used: result.edges.iter().filter_map(|e| e.hop).max().unwrap_or(0),
            edges: result.edges,
            truncated: result.truncated,
        })
    }

    fn walk(
        &self,
        anchor: &RelationsAnchor,
        options: &RelationsOptions,
        incoming: bool,
    ) -> Result<Walk> {
        let limit = options.limit;
        let (seed, by_file) = match anchor {
            RelationsAnchor::File { path } => (path.clone(), true),
            RelationsAnchor::Symbol { symbol } => (symbol.id.to_string(), false),
        };
        let imports = by_file && options.kinds.iter().all(|&kind| kind == EdgeKind::Import);
        let column = match (by_file, incoming) {
            (true, true) => "tgt.file_path",
            (true, false) => "e.source_file",
            (false, true) => "e.target_id",
            (false, false) => "e.source_id",
        };
        let mut visited = HashSet::from([seed.clone()]);
        let mut queue = VecDeque::from([(seed, 1)]);
        let mut seen = HashSet::new();
        let mut result = Walk::default();
        while let Some((id, hop)) = queue.pop_front() {
            let remaining = limit.map(|n| n - result.edges.len());
            // Even at the cap, probe one edge: a queued vertex may be a leaf.
            let fetch = remaining.map(|n| n.saturating_add(1));
            let edges = if imports {
                self.import_edges(&id, incoming, options.include_external, fetch)?
            } else {
                self.select_edges(column, &id, &options.kinds, options.include_external, fetch)?
            };
            for mut edge in edges {
                if !seen.insert(edge_key(&edge)) {
                    continue;
                }
                if Some(result.edges.len()) == limit {
                    result.truncated = true;
                    return Ok(result);
                }
                let next: Option<&str> = match (by_file, incoming) {
                    (true, true) => Some(&edge.source_file),
                    (true, false) => edge.target_file.as_deref(),
                    (false, true) => edge
                        .source
                        .as_ref()
                        .and_then(EdgeEndpoint::symbol_id)
                        .map(AsRef::as_ref),
                    (false, false) if !edge.target_is_external => {
                        edge.target.symbol_id().map(AsRef::as_ref)
                    }
                    (false, false) => None,
                };
                if options.depth.is_none_or(|depth| hop < depth)
                    && let Some(next) = next.filter(|s| !s.is_empty())
                    && visited.insert(next.to_owned())
                {
                    queue.push_back((next.to_owned(), hop + 1));
                }
                edge.hop = Some(hop);
                result.edges.push(edge);
            }
        }
        Ok(result)
    }

    fn import_edges(
        &self,
        path: &str,
        incoming: bool,
        include_external: bool,
        limit: Option<usize>,
    ) -> Result<Vec<EdgeRecord>> {
        let clause = if incoming {
            "target_file = ? ORDER BY source_file"
        } else if include_external {
            "source_file = ? ORDER BY target_file, raw_specifier"
        } else {
            "source_file = ? AND target_file IS NOT NULL ORDER BY target_file, raw_specifier"
        };
        self.rows(
            &format!(
                "SELECT {IMPORT_COLUMNS} FROM file_imports WHERE {clause} {}",
                sql_limit(limit)
            ),
            [path],
            |row| {
                let item = import(row)?;
                Ok(EdgeRecord {
                    kind: EdgeKind::Import,
                    source: Some(EdgeEndpoint::File(item.source_file.clone())),
                    source_name: Some(item.source_file.clone()),
                    source_file: item.source_file,
                    target: match &item.target_file {
                        Some(path) => EdgeEndpoint::File(path.clone()),
                        None => EdgeEndpoint::Specifier(item.raw_specifier.clone()),
                    },
                    target_name: item
                        .target_file
                        .clone()
                        .or(item.external_package)
                        .unwrap_or(item.raw_specifier),
                    target_is_external: item.target_file.is_none(),
                    target_file: item.target_file,
                    target_scip_id: None,
                    line: item.line,
                    col: None,
                    roles: 0,
                    hop: None,
                })
            },
        )
    }

    pub fn shortest_path(
        &self,
        from: impl Into<SymbolRef>,
        to: impl Into<SymbolRef>,
    ) -> Result<TraceResult> {
        self.trace(ShortestPath::new(from, to))
    }

    pub fn call_tree(&self, from: impl Into<SymbolRef>) -> Result<TraceResult> {
        self.trace(CallTree::new(from))
    }

    pub fn trace(&self, options: impl Into<TraceOptions>) -> Result<TraceResult> {
        let options = options.into();
        super::require_positive("max_depth", options.max_depth)?;
        super::require_positive("max_nodes", options.max_nodes)?;
        super::require_positive("max_source_lines", options.max_source_lines)?;
        let from = candidate(&self.resolve_symbol(options.from)?);
        let to = options
            .to
            .map(|s| self.resolve_symbol(s).map(|sym| candidate(&sym)))
            .transpose()?;
        let mut stmt = self.db.prepare(
            "SELECT e.target_id, MIN(e.line) AS call_line, e.source_file
             FROM edges e JOIN symbols tgt ON tgt.id = e.target_id
             WHERE e.source_id = ? AND e.kind = 'call'
             GROUP BY e.target_id ORDER BY call_line, e.target_id",
        )?;
        let root = Node {
            id: from.id.clone(),
            depth: 0,
            call_file: None,
            call_line: None,
        };
        let depth = options.max_depth;
        let (mode, nodes, truncated) = if let Some(target) = &to {
            let path = shortest(&mut stmt, root, &target.id, depth)?;
            (TraceMode::ShortestPath, path, false)
        } else {
            let (nodes, truncated) = tree(&mut stmt, root, depth, options.max_nodes)?;
            (TraceMode::CallTree, nodes, truncated)
        };
        let mut cache = HashMap::new();
        let mut stmt = self.db.prepare("SELECT * FROM symbols WHERE id = ?")?;
        let mut steps = Vec::with_capacity(nodes.len());
        for node in nodes {
            let record = stmt.query_row([node.id], symbol)?;
            let source = if options.include_source {
                let file = match cache.entry(record.file_path.clone()) {
                    Entry::Occupied(entry) => entry.into_mut(),
                    Entry::Vacant(entry) => entry.insert(self.file_source(&record.file_path)?),
                };
                Some(file.snippet(&record, options.max_source_lines))
            } else {
                None
            };
            steps.push(TraceStep {
                depth: node.depth,
                symbol: candidate(&record),
                call_line: node.call_line,
                call_file: node.call_file,
                source,
            });
        }
        Ok(TraceResult {
            mode,
            found: !steps.is_empty(),
            from,
            to,
            steps,
            truncated,
        })
    }
}

#[derive(Clone)]
struct Node {
    id: SymbolId,
    depth: usize,
    call_line: Option<usize>,
    call_file: Option<String>,
}

fn callees(stmt: &mut Statement<'_>, node: &Node) -> Result<Vec<Node>> {
    Ok(stmt
        .query_map([&node.id], |r| {
            Ok(Node {
                id: r.get(0)?,
                depth: node.depth + 1,
                call_line: r.get(1)?,
                call_file: r.get(2)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

fn shortest(
    stmt: &mut Statement<'_>,
    root: Node,
    target: &SymbolId,
    max_depth: Option<usize>,
) -> Result<Vec<Node>> {
    // The append-only BFS queue doubles as a predecessor table.
    let mut seen = HashSet::from([root.id.clone()]);
    let mut queue = vec![(root, None)];
    let mut cursor = 0;
    while cursor < queue.len() {
        let (node, _) = &queue[cursor];
        if &node.id == target {
            let mut path = Vec::new();
            let mut ancestor = Some(cursor);
            while let Some(index) = ancestor {
                path.push(queue[index].0.clone());
                ancestor = queue[index].1;
            }
            path.reverse();
            return Ok(path);
        }
        if max_depth.is_none_or(|depth| node.depth < depth) {
            for next in callees(stmt, node)? {
                if seen.insert(next.id.clone()) {
                    queue.push((next, Some(cursor)));
                }
            }
        }
        cursor += 1;
    }
    Ok(Vec::new())
}

fn tree(
    stmt: &mut Statement<'_>,
    root: Node,
    max_depth: Option<usize>,
    max_nodes: Option<usize>,
) -> Result<(Vec<Node>, bool)> {
    let mut stack = vec![root];
    let mut seen = HashSet::new();
    let mut nodes = Vec::new();
    while let Some(node) = stack.pop() {
        if !seen.insert(node.id.clone()) {
            continue;
        }
        if Some(nodes.len()) == max_nodes {
            return Ok((nodes, true));
        }
        if max_depth.is_none_or(|depth| node.depth < depth) {
            stack.extend(callees(stmt, &node)?.into_iter().rev());
        }
        nodes.push(node);
    }
    Ok((nodes, false))
}
