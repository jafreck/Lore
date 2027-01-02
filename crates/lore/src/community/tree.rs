use super::{CommunityNodeKind, compare_text, entities::EntityGraph, merge_ranges};
use crate::{Result, digest};
use rusqlite::{Connection, params};
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

const MAX_COARSEN_LEVELS: usize = 6;
const ROOT_MAX: usize = 24;
const GROUP_TARGET: usize = 8;

fn directory(path: &str) -> &str {
    path.rsplit_once('/').map_or(".", |(dir, _)| dir)
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap()
}

fn stem(path: &str) -> &str {
    let base = basename(path);
    match base.rsplit_once('.') {
        Some((prefix, _)) if !prefix.is_empty() => prefix,
        _ => base,
    }
}

fn short(path: &str) -> &str {
    path.rmatch_indices('/')
        .nth(1)
        .map_or(path, |(i, _)| &path[i + 1..])
}

fn dominant_directory<'a>(files: impl IntoIterator<Item = &'a str>) -> &'a str {
    let mut counts = HashMap::<_, usize>::new();
    for file in files {
        *counts.entry(directory(file)).or_default() += 1;
    }
    counts
        .into_iter()
        .min_by(|(a, x), (b, y)| y.cmp(x).then_with(|| compare_text(a, b)))
        .map_or(".", |(dir, _)| dir)
}

fn label(kind: CommunityNodeKind, files: &[&str], hubs: &[&str]) -> String {
    let first = files[0];
    let hub = hubs.first().filter(|name| !name.is_empty());
    match kind {
        CommunityNodeKind::SymbolSlice => {
            let base = basename(first);
            return hub.map_or_else(|| base.to_owned(), |name| format!("{base}:{name}"));
        }
        CommunityNodeKind::File => return short(first).to_owned(),
        CommunityNodeKind::Community => {}
    }
    if files.len() <= 4 && files.iter().all(|file| stem(file) == stem(first)) {
        return stem(first).to_owned();
    }
    let mut common = directory(first);
    for file in &files[1..] {
        while common != "."
            && !file
                .strip_prefix(common)
                .is_some_and(|rest| rest.starts_with('/'))
        {
            common = directory(common);
        }
    }
    if common != "." {
        return short(common).to_owned();
    }
    let dir = dominant_directory(files.iter().copied());
    match (dir, hub) {
        (".", Some(name)) => (*name).to_owned(),
        (".", None) => short(first).to_owned(),
        (_, Some(name)) => format!("{} ({name})", short(dir)),
        (_, None) => short(dir).to_owned(),
    }
}

fn stable_id(tag: &'static str, mut keys: Vec<&str>) -> Result<String> {
    keys.sort_unstable_by(|a, b| compare_text(a, b));
    keys.insert(0, tag);
    let hash = digest(&serde_json::to_vec(&keys)?);
    Ok(format!("c-{}", &hash[..16]))
}

struct Node {
    id: String,
    level: usize,
    children: Vec<usize>,
    members: Vec<usize>,
    kind: CommunityNodeKind,
    label: String,
    hubs: Vec<String>,
    samples: Vec<String>,
    symbols: usize,
    files: usize,
    lines: usize,
}

impl Node {
    fn order(&self, other: &Self) -> Ordering {
        other
            .lines
            .cmp(&self.lines)
            .then(other.files.cmp(&self.files))
            .then(self.id.cmp(&other.id))
    }
}

struct Tree<'a> {
    graph: &'a EntityGraph,
    nodes: Vec<Node>,
}

impl Tree<'_> {
    fn build(&mut self) -> Result<Vec<usize>> {
        let (leaves, mut graph) = self.graph.leaves();
        let mut roots = Vec::with_capacity(leaves.len());
        for members in leaves {
            roots.push(self.add(members, Vec::new())?);
        }
        for _ in 0..MAX_COARSEN_LEVELS {
            if roots.len() < 4 {
                break;
            }
            let partition = graph.cluster(1.0);
            if partition.count <= 1 || partition.count >= roots.len() {
                break;
            }
            let mut groups = vec![Vec::new(); partition.count];
            for (root, &id) in roots.into_iter().zip(&partition.ids) {
                groups[id].push(root);
            }
            roots = groups
                .into_iter()
                .map(|group| self.join(group))
                .collect::<Result<_>>()?;
            graph = graph.aggregate(&partition, false);
        }
        let mut step = 0;
        while roots.len() > ROOT_MAX {
            roots = self.group_disconnected(roots, step)?;
            step += 1;
        }
        roots.sort_unstable_by(|&a, &b| self.nodes[a].order(&self.nodes[b]));
        Ok(roots)
    }

    fn join(&mut self, mut children: Vec<usize>) -> Result<usize> {
        if children.len() == 1 {
            return Ok(children[0]);
        }
        children.sort_unstable_by(|&a, &b| self.nodes[a].order(&self.nodes[b]));
        let members = children
            .iter()
            .flat_map(|&i| self.nodes[i].members.iter().copied())
            .collect();
        self.add(members, children)
    }

    fn add(&mut self, members: Vec<usize>, children: Vec<usize>) -> Result<usize> {
        let graph = self.graph;
        let leaf = children.is_empty();
        let id = if leaf {
            stable_id(
                "leaf",
                members
                    .iter()
                    .map(|&i| graph.entities[i].key.as_str())
                    .collect(),
            )?
        } else {
            stable_id(
                "node",
                children
                    .iter()
                    .map(|&i| self.nodes[i].id.as_str())
                    .collect(),
            )?
        };
        let level = children
            .iter()
            .map(|&i| self.nodes[i].level + 1)
            .max()
            .unwrap_or(0);
        let mut lines = children.iter().map(|&i| self.nodes[i].lines).sum();
        let mut by_file = HashMap::<_, Vec<_>>::new();
        let mut symbols = Vec::new();
        for &i in &members {
            let entity = &graph.entities[i];
            let spans = by_file.entry(entity.file).or_default();
            if !entity.synthetic {
                spans.push(entity.span);
                symbols.push(entity);
            }
        }
        let mut kind = CommunityNodeKind::Community;
        let mut stats = Vec::with_capacity(by_file.len());
        let single_file = leaf && by_file.len() == 1;
        for (file, spans) in by_file {
            let file = &graph.files[file];
            let count = spans.len();
            let whole = count == 0 || count == file.members.len();
            if single_file {
                kind = if whole {
                    CommunityNodeKind::File
                } else {
                    CommunityNodeKind::SymbolSlice
                };
            }
            let owned = if whole {
                file.lines
            } else {
                merge_ranges(spans, file.lines).1
            };
            // Internal totals are additive even when two children split a file.
            if leaf {
                lines += owned;
            }
            stats.push((file.path.as_str(), count, owned));
        }
        stats.sort_unstable_by(|a, b| {
            b.1.cmp(&a.1)
                .then(b.2.cmp(&a.2))
                .then_with(|| compare_text(a.0, b.0))
        });
        symbols.sort_unstable_by(|a, b| {
            b.incoming
                .cmp(&a.incoming)
                .then(b.outgoing.cmp(&a.outgoing))
                .then(b.exported.cmp(&a.exported))
                .then_with(|| compare_text(&a.name, &b.name))
                .then_with(|| compare_text(&a.key, &b.key))
        });
        let files: Vec<_> = stats.iter().map(|s| s.0).collect();
        let hubs: Vec<_> = symbols.iter().take(5).map(|s| s.name.as_str()).collect();
        let index = self.nodes.len();
        self.nodes.push(Node {
            id,
            level,
            children,
            members,
            kind,
            label: label(kind, &files, &hubs),
            hubs: hubs.into_iter().map(str::to_owned).collect(),
            files: files.len(),
            samples: files.into_iter().take(5).map(str::to_owned).collect(),
            symbols: symbols.len(),
            lines,
        });
        Ok(index)
    }

    // Only after exhausting graph-based coarsening, walk up the directory
    // hierarchy until disconnected roots fit in a bounded set of buckets.
    fn group_disconnected(&mut self, roots: Vec<usize>, step: usize) -> Result<Vec<usize>> {
        let mut buckets = HashMap::<_, Vec<_>>::new();
        for &root in &roots {
            let files: HashSet<_> = self.nodes[root]
                .members
                .iter()
                .map(|&i| self.graph.files[self.graph.entities[i].file].path.as_str())
                .collect();
            let first = files
                .iter()
                .copied()
                .min_by(|a, b| compare_text(a, b))
                .unwrap();
            let dir = dominant_directory(files);
            let mut key = dir;
            for _ in 0..step {
                key = directory(key);
            }
            buckets.entry(key).or_default().push((root, dir, first));
        }
        if buckets.len() == roots.len() {
            return Ok(roots);
        }
        let mut buckets: Vec<_> = buckets.into_iter().collect();
        buckets.sort_unstable_by(|a, b| compare_text(a.0, b.0));
        let mut next = Vec::new();
        for (_, mut group) in buckets {
            if group.len() > GROUP_TARGET {
                group.sort_by(|a, b| compare_text(a.1, b.1).then_with(|| compare_text(a.2, b.2)));
            }
            let size = group.len().div_ceil(group.len().div_ceil(GROUP_TARGET));
            for chunk in group.chunks(size) {
                next.push(self.join(chunk.iter().map(|entry| entry.0).collect())?);
            }
        }
        Ok(next)
    }
}

/// Record one path per leaf. An entity link belongs exactly once, between
/// the first distinct siblings below the endpoints' lowest common ancestor.
#[derive(Default)]
struct Paths {
    order: Vec<(usize, Option<usize>)>,
    leaves: Vec<Vec<usize>>,
    entity_leaf: Vec<usize>,
}

impl Paths {
    fn walk(&mut self, nodes: &[Node], i: usize, path: &mut Vec<usize>) {
        let node = &nodes[i];
        self.order.push((i, path.last().copied()));
        path.push(i);
        if node.children.is_empty() {
            for &member in &node.members {
                self.entity_leaf[member] = self.leaves.len();
            }
            self.leaves.push(path.clone());
        }
        for &child in &node.children {
            self.walk(nodes, child, path);
        }
        path.pop();
    }

    fn siblings(&self, from: usize, to: usize) -> Option<(Option<usize>, usize, usize)> {
        let a = &self.leaves[self.entity_leaf[from]];
        let b = &self.leaves[self.entity_leaf[to]];
        let mut parent = None;
        for (&u, &v) in a.iter().zip(b) {
            if u != v {
                return Some((parent, u, v));
            }
            parent = Some(u);
        }
        None
    }
}

pub(super) fn persist(db: &Connection, graph: &EntityGraph) -> Result<()> {
    let mut tree = Tree {
        graph,
        nodes: Vec::new(),
    };
    let roots = tree.build()?;
    let nodes = tree.nodes;
    let mut paths = Paths {
        entity_leaf: vec![0; graph.entities.len()],
        ..Default::default()
    };
    for root in roots {
        paths.walk(&nodes, root, &mut Vec::new());
    }
    let id = |i: usize| nodes[i].id.as_str();
    let mut edges = BTreeMap::<_, usize>::new();
    for link in &graph.links {
        if let Some((parent, from, to)) = paths.siblings(link.from, link.to) {
            *edges.entry((parent.map(id), id(from), id(to))).or_default() += link.count;
        }
    }
    db.execute_batch(
        "DELETE FROM community_edges; DELETE FROM community_members; DELETE FROM communities;",
    )?;
    let mut insert_node = db.prepare(
        "INSERT INTO communities (id, parent_id, level, label, kind, hub_symbols_json,
         sample_files_json, symbol_count, file_count, total_lines, has_children)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )?;
    let mut insert_member = db.prepare(
        "INSERT INTO community_members (community_id, symbol_id, file_path) VALUES (?, ?, ?)",
    )?;
    for (i, parent) in paths.order {
        let node = &nodes[i];
        let kind = match node.kind {
            CommunityNodeKind::Community => "community",
            CommunityNodeKind::File => "file",
            CommunityNodeKind::SymbolSlice => "symbol_slice",
        };
        insert_node.execute(params![
            node.id,
            parent.map(id),
            node.level,
            node.label,
            kind,
            serde_json::to_string(&node.hubs)?,
            serde_json::to_string(&node.samples)?,
            node.symbols,
            node.files,
            node.lines,
            !node.children.is_empty(),
        ])?;
        if node.children.is_empty() {
            for &member in &node.members {
                let entity = &graph.entities[member];
                let symbol = (!entity.synthetic).then_some(&entity.key);
                insert_member.execute(params![node.id, symbol, graph.files[entity.file].path])?;
            }
        }
    }
    let mut insert_edge = db.prepare(
        "INSERT INTO community_edges (parent_id, from_id, to_id, weight) VALUES (?, ?, ?, ?)",
    )?;
    for ((parent, from, to), weight) in edges {
        insert_edge.execute(params![parent, from, to, weight])?;
    }
    Ok(())
}
