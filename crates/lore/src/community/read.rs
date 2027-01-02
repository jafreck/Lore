use super::*;
use crate::{Error, Snapshot};
use rusqlite::{Connection, OptionalExtension, Row};
use std::collections::HashSet;

pub(crate) const SUBTREE: &str = "WITH RECURSIVE subtree(root, id) AS (
    SELECT value, value FROM json_each(?1)
    UNION SELECT st.root, c.id FROM communities c JOIN subtree st ON c.parent_id = st.id
)";

fn missing(id: &str) -> Error {
    Error::CommunityNotFound(format!("Community not found: {id}"))
}

fn node(row: &Row<'_>) -> Result<CommunityGraphNode> {
    let kind = match row.get::<_, String>("kind")?.as_str() {
        "community" => CommunityNodeKind::Community,
        "file" => CommunityNodeKind::File,
        "symbol_slice" => CommunityNodeKind::SymbolSlice,
        other => return Err(Error::Invalid(format!("Unknown community kind: {other}"))),
    };
    Ok(CommunityGraphNode {
        id: row.get("id")?,
        parent_id: row.get("parent_id")?,
        label: row.get("label")?,
        kind,
        level: row.get("level")?,
        file_count: row.get("file_count")?,
        symbol_count: row.get("symbol_count")?,
        total_lines: row.get("total_lines")?,
        hub_symbols: serde_json::from_str(&row.get::<_, String>("hub_symbols_json")?)?,
        sample_files: serde_json::from_str(&row.get::<_, String>("sample_files_json")?)?,
        can_drill_down: row.get("has_children")?,
    })
}

fn scope(db: &Connection, parent: &str) -> Result<Vec<CommunityScopeCrumb>> {
    let mut stmt = db.prepare("SELECT parent_id, label FROM communities WHERE id = ?")?;
    let mut seen = HashSet::new();
    let mut current = Some(parent.to_owned());
    let mut crumbs = Vec::new();
    while let Some(id) = current {
        if !seen.insert(id.clone()) {
            break;
        }
        let Some((next, label)) = stmt
            .query_row([&id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?
        else {
            break;
        };
        crumbs.push(CommunityScopeCrumb { id, label });
        current = next;
    }
    crumbs.reverse();
    Ok(crumbs)
}

impl Snapshot {
    /// Return one level of the persisted hierarchy, including directed edges between siblings.
    pub fn community_graph(&self, options: CommunityGraphOptions) -> Result<CommunityGraphResult> {
        let parent_id = options.parent_id;
        let max_nodes = options.max_nodes.map(|n| n.max(1));
        let mut totals = CommunityGraphTotals::default();
        let mut level = 0;
        let mut crumbs = Vec::new();
        if let Some(id) = &parent_id {
            let mut stmt = self.db.prepare(
                "SELECT level, file_count, symbol_count, total_lines FROM communities WHERE id = ?",
            )?;
            let mut rows = stmt.query([id])?;
            let row = rows.next()?.ok_or_else(|| missing(id))?;
            level = row.get::<_, usize>(0)?.saturating_sub(1);
            totals.files = row.get(1)?;
            totals.symbols = row.get(2)?;
            totals.lines = row.get(3)?;
            crumbs = scope(&self.db, id)?;
        } else {
            // A split file can appear in several roots.
            totals.files = self
                .db
                .query_row("SELECT count(*) FROM files", [], |r| r.get(0))?;
        }

        let mut nodes = Vec::new();
        let mut stmt = self.db.prepare(
            "SELECT * FROM communities WHERE parent_id IS ?
             ORDER BY total_lines DESC, file_count DESC, id",
        )?;
        let mut rows = stmt.query([&parent_id])?;
        while let Some(row) = rows.next()? {
            totals.nodes += 1;
            if parent_id.is_none() {
                level = level.max(row.get("level")?);
                totals.symbols += row.get::<_, usize>("symbol_count")?;
                totals.lines += row.get::<_, usize>("total_lines")?;
            }
            if Some(nodes.len()) != max_nodes {
                nodes.push(node(row)?);
            }
        }

        let visible: HashSet<_> = nodes.iter().map(|n| n.id.as_str()).collect();
        let mut edges = Vec::new();
        let mut truncated_edges = false;
        let mut stmt = self.db.prepare(
            "SELECT from_id, to_id, weight FROM community_edges WHERE parent_id IS ?
             ORDER BY weight DESC, from_id, to_id",
        )?;
        let mut rows = stmt.query([&parent_id])?;
        while let Some(row) = rows.next()? {
            totals.edges += 1;
            let from: String = row.get(0)?;
            let to: String = row.get(1)?;
            if visible.contains(from.as_str()) && visible.contains(to.as_str()) {
                if Some(edges.len()) != options.max_edges {
                    edges.push(CommunityGraphEdge {
                        from,
                        to,
                        weight: row.get(2)?,
                    });
                } else {
                    truncated_edges = true;
                }
            }
        }
        Ok(CommunityGraphResult {
            parent_id,
            level,
            scope: crumbs,
            nodes,
            edges,
            truncated_nodes: max_nodes.is_some_and(|n| totals.nodes > n),
            truncated_edges,
            totals,
        })
    }

    /// Resolve all descendant members. File ownership is independent of the symbol limit.
    pub fn resolve_community(
        &self,
        id: &str,
        options: ResolveCommunityOptions,
    ) -> Result<CommunityResolution> {
        let mut stmt = self.db.prepare("SELECT * FROM communities WHERE id = ?")?;
        let head = node(stmt.query([id])?.next()?.ok_or_else(|| missing(id))?)?;
        let include = options.include_symbols.unwrap_or(true);
        let limit = options.max_symbols;
        let details = if include && limit != Some(0) {
            "s.name, s.kind, s.signature"
        } else {
            "NULL, NULL, NULL"
        };
        let mut stmt = self.db.prepare(&format!(
            "{SUBTREE}, members AS (
                SELECT cm.symbol_id, cm.file_path FROM community_members cm
                JOIN subtree st ON st.id = cm.community_id
             ), totals AS (
                SELECT file_path, count(symbol_id) AS total FROM community_members
                WHERE file_path IN (SELECT file_path FROM members) GROUP BY file_path
             )
             SELECT m.file_path, f.line_count, t.total, m.symbol_id, s.start_line, s.end_line, {details}
             FROM members m JOIN files f ON f.path = m.file_path
             JOIN totals t ON t.file_path = m.file_path
             LEFT JOIN symbols s ON s.id = m.symbol_id
             ORDER BY m.file_path, s.start_line, m.symbol_id"
        ))?;
        let mut rows = stmt.query([serde_json::to_string(&[id])?])?;
        let mut files: Vec<FileOwnership> = Vec::new();
        let mut symbols = Vec::new();
        let mut truncated_symbols = false;
        while let Some(row) = rows.next()? {
            let path: String = row.get(0)?;
            if files.last().is_none_or(|f| f.path != path) {
                files.push(FileOwnership {
                    path,
                    lines: row.get(1)?,
                    total: row.get(2)?,
                    spans: Vec::new(),
                });
            }
            let file = files.last_mut().unwrap();
            let (Some(symbol_id), Some(start), Some(end)) = (row.get(3)?, row.get(4)?, row.get(5)?)
            else {
                continue;
            };
            let span = CommunityLineRange::clamped(start, end, file.lines);
            file.spans.push(span);
            if !include {
                continue;
            }
            if Some(symbols.len()) == limit {
                truncated_symbols = true;
            } else {
                symbols.push(ResolvedCommunitySymbol {
                    id: symbol_id,
                    file_path: file.path.clone(),
                    name: row.get(6)?,
                    kind: row.get(7)?,
                    signature: row.get(8)?,
                    start_line: span.start,
                    end_line: span.end,
                });
            }
        }
        files.sort_unstable_by(|a, b| compare_text(&a.path, &b.path));
        let mut whole_files = Vec::new();
        let mut partial_files = Vec::new();
        for file in files {
            if file.spans.len() >= file.total {
                whole_files.push(file.path);
            } else {
                let (ranges, owned_lines) = merge_ranges(file.spans, file.lines);
                partial_files.push(ResolvedCommunityFile {
                    file_path: file.path,
                    total_lines: file.lines,
                    owned_lines,
                    ranges,
                });
            }
        }
        Ok(CommunityResolution {
            id: head.id,
            parent_id: head.parent_id,
            label: head.label,
            kind: head.kind,
            level: head.level,
            file_count: head.file_count,
            symbol_count: head.symbol_count,
            total_lines: head.total_lines,
            hub_symbols: head.hub_symbols,
            sample_files: head.sample_files,
            can_drill_down: head.can_drill_down,
            whole_files,
            partial_files,
            symbols,
            truncated_symbols,
        })
    }
}

struct FileOwnership {
    path: String,
    lines: usize,
    total: usize,
    spans: Vec<CommunityLineRange>,
}
