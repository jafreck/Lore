//! Project SCIP relationships onto same-file top-level symbols. Keep raw
//! multiplicities for the public graph separate from the clustering weights.

use super::{CommunityLineRange, louvain::Graph};
use crate::{EdgeKind, Result};
use rusqlite::Connection;
use std::collections::{HashMap, HashSet};

pub(super) struct File {
    pub path: String,
    pub lines: usize,
    pub members: Vec<usize>,
    anchor: usize,
    connected: bool,
}

pub(super) struct Entity {
    pub key: String,
    pub file: usize,
    pub name: String,
    pub span: CommunityLineRange,
    pub exported: bool,
    pub incoming: usize,
    pub outgoing: usize,
    pub synthetic: bool,
    connected: bool,
}

pub(super) struct Link {
    pub from: usize,
    pub to: usize,
    pub count: usize,
    score: f64,
}

#[derive(Default)]
pub(super) struct EntityGraph {
    pub files: Vec<File>,
    pub entities: Vec<Entity>,
    pub links: Vec<Link>,
}

#[derive(Default)]
struct Links {
    // Preserve first insertion order when summing floating-point weights.
    positions: HashMap<(usize, usize), usize>,
    links: Vec<Link>,
}

impl Links {
    fn add(&mut self, from: usize, to: usize, kind: EdgeKind, count: usize) {
        if from == to {
            return;
        }
        let weight = match kind {
            EdgeKind::Call | EdgeKind::Implements | EdgeKind::Extends | EdgeKind::Overrides => 3.0,
            EdgeKind::TypeRef => 1.5,
            EdgeKind::Reference => 1.0,
            EdgeKind::Import => 0.5,
        };
        let index = *self.positions.entry((from, to)).or_insert_with(|| {
            self.links.push(Link {
                from,
                to,
                count: 0,
                score: 0.0,
            });
            self.links.len() - 1
        });
        let link = &mut self.links[index];
        link.count += count;
        link.score += weight * (1.0 + 0.25 * (count as f64).log2());
    }

    fn symbol(
        &mut self,
        entities: &mut [Entity],
        from: usize,
        to: usize,
        kind: EdgeKind,
        count: usize,
    ) {
        if from != to {
            entities[from].outgoing += count;
            entities[to].incoming += count;
            entities[from].connected = true;
            entities[to].connected = true;
            self.add(from, to, kind, count);
        }
    }
}

struct Symbol {
    id: String,
    file: usize,
    parent: Option<String>,
    name: String,
    span: CommunityLineRange,
    exported: bool,
}

/// Parent indices have already been restricted to the declaration's own file.
pub(crate) fn local_roots(parents: &[Option<usize>]) -> Vec<usize> {
    let mut roots = vec![usize::MAX; parents.len()];
    let mut seen = HashSet::new();
    for i in 0..parents.len() {
        if roots[i] != usize::MAX {
            continue;
        }
        let mut root = i;
        seen.clear();
        seen.insert(i);
        while let Some(parent) = parents[root] {
            if !seen.insert(parent) {
                break;
            }
            if roots[parent] != usize::MAX {
                root = roots[parent];
                break;
            }
            root = parent;
        }
        for &index in &seen {
            roots[index] = root;
        }
    }
    roots
}

impl EntityGraph {
    pub fn load(db: &Connection) -> Result<Self> {
        let mut graph = Self::default();
        let mut paths = HashMap::new();
        let mut stmt = db.prepare("SELECT path, line_count FROM files ORDER BY path")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let path: String = row.get(0)?;
            paths.insert(path.clone(), graph.files.len());
            graph.files.push(File {
                path,
                lines: row.get(1)?,
                members: Vec::new(),
                anchor: 0,
                connected: false,
            });
        }
        let mut links = Links::default();
        let owners = graph.load_symbols(db, &paths, &mut links)?;
        graph.load_edges(db, &paths, &owners, &mut links)?;
        graph.links = links.links;
        Ok(graph)
    }

    fn load_symbols(
        &mut self,
        db: &Connection,
        paths: &HashMap<String, usize>,
        links: &mut Links,
    ) -> Result<HashMap<String, usize>> {
        let mut symbols = Vec::new();
        let mut stmt = db.prepare(
            "SELECT id, file_path, name, parent_id, start_line, end_line, is_exported
             FROM symbols ORDER BY file_path, start_line, id",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let path: String = row.get(1)?;
            let file = paths[&path];
            symbols.push(Symbol {
                id: row.get(0)?,
                file,
                name: row.get(2)?,
                parent: row.get(3)?,
                span: CommunityLineRange::clamped(row.get(4)?, row.get(5)?, self.files[file].lines),
                exported: row.get(6)?,
            });
        }
        // Stop at a file boundary: an out-of-line method owns source lines in
        // its own file, and contributes a link to the parent type's community.
        let indices: HashMap<_, _> = symbols
            .iter()
            .enumerate()
            .map(|(i, symbol)| (symbol.id.as_str(), i))
            .collect();
        let parents: Vec<_> = symbols
            .iter()
            .map(|s| {
                s.parent
                    .as_deref()
                    .and_then(|p| indices.get(p))
                    .copied()
                    .filter(|&p| symbols[p].file == s.file)
            })
            .collect();
        let roots = local_roots(&parents);
        let mut top = vec![None; symbols.len()];
        let mut cross_file = Vec::new();
        for (i, symbol) in symbols.iter().enumerate() {
            if roots[i] != i {
                continue;
            }
            let idx = self.entities.len();
            top[i] = Some(idx);
            self.files[symbol.file].members.push(idx);
            if let Some(&parent) = symbol.parent.as_deref().and_then(|p| indices.get(p))
                && symbols[parent].file != symbol.file
            {
                cross_file.push((idx, parent));
            }
            self.entities.push(Entity {
                key: symbol.id.clone(),
                file: symbol.file,
                name: symbol.name.clone(),
                span: symbol.span,
                exported: symbol.exported,
                incoming: 0,
                outgoing: 0,
                synthetic: false,
                connected: false,
            });
        }
        for (from, parent) in cross_file {
            if let Some(to) = top[roots[parent]] {
                links.symbol(&mut self.entities, from, to, EdgeKind::Implements, 1);
            }
        }
        for (file, f) in self.files.iter_mut().enumerate() {
            if f.members.is_empty() {
                f.members.push(self.entities.len());
                self.entities.push(Entity {
                    key: format!("file:{}", f.path),
                    file,
                    name: String::new(),
                    span: CommunityLineRange {
                        start: 1,
                        end: f.lines.max(1),
                    },
                    exported: false,
                    incoming: 0,
                    outgoing: 0,
                    synthetic: true,
                    connected: false,
                });
            }
        }
        Ok(symbols
            .into_iter()
            .zip(roots)
            .filter_map(|(symbol, root)| Some((symbol.id, top[root]?)))
            .collect())
    }

    fn load_edges(
        &mut self,
        db: &Connection,
        paths: &HashMap<String, usize>,
        owners: &HashMap<String, usize>,
        links: &mut Links,
    ) -> Result<()> {
        let mut module_edges = Vec::new();
        let mut stmt = db.prepare(
            "SELECT e.source_id, e.source_file, e.target_id, e.kind, count(*)
             FROM edges e JOIN symbols tgt ON tgt.id = e.target_id
             GROUP BY e.source_id, e.source_file, e.target_id, e.kind
             ORDER BY e.source_id, e.source_file, e.target_id, e.kind",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let Some(&to) = owners.get(&row.get::<_, String>(2)?) else {
                continue;
            };
            let kind = row
                .get::<_, String>(3)?
                .parse()
                .unwrap_or(EdgeKind::Reference);
            let count = row.get(4)?;
            if let Some(id) = row.get::<_, Option<String>>(0)? {
                if let Some(&from) = owners.get(&id) {
                    links.symbol(&mut self.entities, from, to, kind, count);
                }
            } else if let Some(&source) = paths.get(&row.get::<_, String>(1)?)
                && source != self.entities[to].file
            {
                module_edges.push((source, to, kind, count));
            }
        }

        // Freeze anchors before module edges: imports must not turn an
        // unrelated top-of-file constant into a one-line community.
        for file in &mut self.files {
            file.anchor = *file
                .members
                .iter()
                .min_by_key(|&&i| {
                    let e = &self.entities[i];
                    std::cmp::Reverse(e.incoming + e.outgoing)
                })
                .unwrap();
            file.connected = self.entities[file.anchor].connected;
        }
        for (source, mut to, kind, count) in module_edges {
            let source = &self.files[source];
            let target = &self.files[self.entities[to].file];
            if kind == EdgeKind::Import {
                if source.connected {
                    continue;
                }
                if target.connected && !self.entities[to].connected {
                    to = target.anchor;
                }
            } else {
                self.entities[source.anchor].outgoing += count;
                self.entities[to].incoming += count;
                self.entities[to].connected |= target.connected;
            }
            links.add(source.anchor, to, kind, count);
        }
        let mut stmt = db.prepare(
            "SELECT DISTINCT source_file, target_file FROM file_imports
             WHERE target_file IS NOT NULL ORDER BY source_file, target_file",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let Some(&from) = paths.get(&row.get::<_, String>(0)?) else {
                continue;
            };
            let Some(&to) = paths.get(&row.get::<_, String>(1)?) else {
                continue;
            };
            let (from, to) = (&self.files[from], &self.files[to]);
            if !from.connected || !to.connected {
                links.add(from.anchor, to.anchor, EdgeKind::Import, 1);
            }
        }
        Ok(())
    }

    /// Files without symbol links are indivisible. Otherwise cluster only
    /// connected symbols, then attach the rest to the nearest fixed anchor.
    pub fn leaves(&self) -> (Vec<Vec<usize>>, Graph) {
        let mut atom = vec![None; self.entities.len()];
        let mut count = 0;
        for file in &self.files {
            for &i in &file.members {
                if !file.connected || self.entities[i].connected {
                    atom[i] = Some(count);
                    if file.connected {
                        count += 1;
                    }
                }
            }
            if !file.connected {
                count += 1;
            }
        }
        let mut sources = vec![0usize; self.entities.len()];
        for link in &self.links {
            sources[link.to] += 1;
        }
        let graph = Graph::new(
            count,
            self.links.iter().filter_map(|link| {
                let (a, b) = (atom[link.from]?, atom[link.to]?);
                let hub_factor = 1.0 / (sources[link.to].saturating_sub(2).max(1) as f64).sqrt();
                (a != b).then_some((a, b, link.score * hub_factor))
            }),
        );
        let partition = graph.cluster(1.5);
        let mut leaves = vec![Vec::new(); partition.count];
        for file in &self.files {
            for &i in &file.members {
                if let Some(a) = atom[i] {
                    leaves[partition.ids[a]].push(i);
                }
            }
        }
        for file in &self.files {
            if file.members.iter().all(|&i| atom[i].is_some()) {
                continue;
            }
            let anchors: Vec<_> = file
                .members
                .iter()
                .filter_map(|&i| Some((self.entities[i].span, partition.ids[atom[i]?])))
                .collect();
            let first = anchors[0].1;
            let split = anchors.iter().any(|&(_, leaf)| leaf != first);
            for &i in file.members.iter().filter(|&&i| atom[i].is_none()) {
                let leaf = if split {
                    let span = self.entities[i].span;
                    anchors
                        .iter()
                        .map(|&(other, leaf)| (span.distance(other), leaf))
                        .min()
                        .unwrap()
                        .1
                } else {
                    first
                };
                leaves[leaf].push(i);
            }
        }
        (leaves, graph.aggregate(&partition, false))
    }
}
