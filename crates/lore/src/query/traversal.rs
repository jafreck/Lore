use std::collections::{HashMap, HashSet, VecDeque, hash_map::Entry};

use rusqlite::{OptionalExtension, Statement};

use super::selector::*;
use super::{
    Direction, RelationsAnchor, RelationsOptions, RelationsResult, TraceMode, TraceOptions,
    TraceResult, TraceStep,
};
use crate::{EdgeKind, EdgeRecord, Error, Result, Snapshot, SymbolId};

#[derive(Default)]
struct Walk {
    edges: Vec<EdgeRecord>,
    depth_used: usize,
    truncated: bool,
}

fn edge_key(e: &EdgeRecord) -> impl std::hash::Hash + Eq + use<> {
    (
        e.kind,
        e.source_id.clone(),
        e.target_id.clone(),
        e.source_file.clone(),
        e.line,
        e.col,
    )
}

impl Snapshot {
    pub fn relations(&self, options: RelationsOptions) -> Result<RelationsResult> {
        let anchor = if let Some(selector) = &options.symbol {
            RelationsAnchor::Symbol {
                symbol: candidate(&self.resolve_symbol(selector)?),
            }
        } else if let Some(input) = options.file.as_deref().filter(|s| !s.is_empty()) {
            let path = self
                .db
                .query_row(
                    "SELECT path FROM files WHERE path = ?",
                    [self.query_path(input)?],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or_else(|| missing_file(input))?;
            RelationsAnchor::File { path }
        } else {
            return Err(Error::SymbolNotFound(
                "Either `symbol` or `file` must be provided to relations()".into(),
            ));
        };
        let limit = options.limit.unwrap_or(usize::MAX).max(1);
        let walk = |incoming, budget| self.walk(&anchor, &options, incoming, budget);
        let result = match options.direction {
            Direction::Incoming => walk(true, limit)?,
            Direction::Outgoing => walk(false, limit)?,
            Direction::Both => {
                // Reserve half for each direction, then let either side use the other's slack.
                let mut incoming = walk(true, limit.div_ceil(2))?;
                let outgoing = walk(false, limit - incoming.edges.len())?;
                if incoming.truncated && incoming.edges.len() + outgoing.edges.len() < limit {
                    incoming = walk(true, limit - outgoing.edges.len())?;
                }
                let mut seen: HashSet<_> = incoming.edges.iter().map(edge_key).collect();
                incoming.edges.extend(
                    outgoing
                        .edges
                        .into_iter()
                        .filter(|e| seen.insert(edge_key(e))),
                );
                incoming.depth_used = incoming.depth_used.max(outgoing.depth_used);
                incoming.truncated |= outgoing.truncated;
                incoming
            }
        };
        Ok(RelationsResult {
            anchor,
            direction: options.direction,
            depth_used: result.depth_used,
            edges: result.edges,
            truncated: result.truncated,
        })
    }

    fn walk(
        &self,
        anchor: &RelationsAnchor,
        options: &RelationsOptions,
        incoming: bool,
        limit: usize,
    ) -> Result<Walk> {
        let (seed, by_file) = match anchor {
            RelationsAnchor::File { path } => (path.clone(), true),
            RelationsAnchor::Symbol { symbol } => (symbol.id.to_string(), false),
        };
        let imports = by_file && (options.kinds.is_empty() || options.kinds == [EdgeKind::Import]);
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
            let remaining = limit - result.edges.len();
            if remaining == 0 {
                result.truncated = true;
                break;
            }
            let fetch = remaining.saturating_add(1);
            let edges = if imports {
                self.import_edges(&id, incoming, options.include_external, fetch)?
            } else {
                self.select_edges(column, &id, &options.kinds, options.include_external, fetch)?
            };
            for mut edge in edges {
                if !seen.insert(edge_key(&edge)) {
                    continue;
                }
                if result.edges.len() == limit {
                    result.truncated = true;
                    return Ok(result);
                }
                let next: Option<&str> = match (by_file, incoming) {
                    (true, true) => Some(&edge.source_file),
                    (true, false) => edge.target_file.as_deref(),
                    (false, true) => edge.source_id.as_deref(),
                    (false, false) => (!edge.target_is_external).then_some(&edge.target_id),
                };
                if hop < options.depth
                    && let Some(next) = next.filter(|s| !s.is_empty())
                    && visited.insert(next.to_owned())
                {
                    queue.push_back((next.to_owned(), hop + 1));
                }
                edge.hop = Some(hop);
                result.depth_used = hop;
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
        limit: usize,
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
                    source_id: Some(item.source_file.as_str().into()),
                    source_name: Some(item.source_file.clone()),
                    source_file: item.source_file,
                    target_id: item
                        .target_file
                        .as_deref()
                        .unwrap_or(&item.raw_specifier)
                        .into(),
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

    pub fn trace(&self, options: TraceOptions) -> Result<TraceResult> {
        let from = candidate(&self.resolve_symbol(&options.from)?);
        let to = options
            .to
            .as_ref()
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
        let depth = options.max_depth.max(1);
        let (mode, nodes, truncated) = if let Some(target) = &to {
            let path = shortest(&mut stmt, root, &target.id, depth)?;
            (TraceMode::ShortestPath, path, false)
        } else {
            let (nodes, truncated) = tree(&mut stmt, root, depth, options.max_nodes.max(1))?;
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
    max_depth: usize,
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
        if node.depth < max_depth {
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
    max_depth: usize,
    max_nodes: usize,
) -> Result<(Vec<Node>, bool)> {
    let mut stack = vec![root];
    let mut seen = HashSet::new();
    let mut nodes = Vec::new();
    while let Some(node) = stack.pop() {
        if !seen.insert(node.id.clone()) {
            continue;
        }
        if nodes.len() == max_nodes {
            return Ok((nodes, true));
        }
        if node.depth < max_depth {
            stack.extend(callees(stmt, &node)?.into_iter().rev());
        }
        nodes.push(node);
    }
    Ok((nodes, false))
}
