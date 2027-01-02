use super::catalog::{Catalog, Selection, relative};
use super::*;
use crate::{CommunityLineRange as Span, Snapshot, community::merge_ranges};

#[derive(Debug, Serialize)]
#[non_exhaustive]
pub struct PartitionReport {
    pub groups: BTreeMap<GroupId, Membership>,
    pub coverage: Coverage,
}

/// Validated ownership indexes tied to the snapshot that supplied their facts.
pub struct ResolvedPartition<'s> {
    pub(super) catalog: Catalog<'s>,
    pub(super) owners: Owners,
    groups: BTreeMap<GroupId, Selection>,
}

#[derive(Default, Serialize)]
pub(super) struct Owners {
    pub ids: BTreeSet<VertexId>,
    pub files: BTreeMap<String, VertexId>,
    pub spans: BTreeMap<String, Vec<(Span, VertexId)>>,
    pub symbols: BTreeMap<SymbolId, VertexId>,
}

impl Owners {
    pub fn site(&self, path: &str, line: Option<usize>) -> Option<&VertexId> {
        if let Some(owner) = self.files.get(path) {
            return Some(owner);
        }
        let line = line?;
        let spans = self.spans.get(path)?;
        let i = spans.partition_point(|(span, _)| span.end < line);
        spans
            .get(i)
            .filter(|(span, _)| span.start <= line)
            .map(|(_, owner)| owner)
    }

    pub fn coverage(&self, catalog: &Catalog) -> Result<Coverage> {
        let mut coverage = Coverage::default();
        for (path, file) in &catalog.files {
            catalog.view.check_cancelled()?;
            if !file.scip_indexed {
                coverage.unindexed_files.push(path.clone());
            }
            if self.files.contains_key(path) {
                continue;
            }
            let mut spans: Vec<_> = self
                .spans
                .get(path)
                .into_iter()
                .flatten()
                .map(|(s, _)| *s)
                .collect();
            for id in catalog.by_file.get(path).into_iter().flatten() {
                if self.symbols.contains_key(id) {
                    let d = &catalog.symbols[id];
                    spans.push(Span {
                        start: d.start_line,
                        end: d.end_line,
                    });
                }
            }
            if spans.is_empty() {
                coverage.unassigned_files.push(path.clone());
            }
            let mut start = 1;
            let mut gap = |start, end| {
                if start <= end {
                    coverage.uncovered.push(SourceRange {
                        path: path.clone(),
                        start,
                        end,
                    });
                }
            };
            for span in merge_ranges(spans, file.line_count).0 {
                gap(start, span.start - 1);
                start = span.end + 1;
            }
            gap(start, file.line_count);
        }
        coverage.unassigned_symbols = catalog
            .symbols
            .keys()
            .filter(|id| !self.symbols.contains_key(*id))
            .cloned()
            .collect();
        Ok(coverage)
    }

    fn assign(
        &mut self,
        owner: VertexId,
        selection: &Selection,
        catalog: &Catalog,
        problems: &mut Vec<PartitionDiagnostic>,
    ) -> Result<()> {
        self.ids.insert(owner.clone());
        for path in &selection.whole {
            if let Some(other) = self.files.insert(path.clone(), owner.clone()) {
                problems.push(conflict("overlap", path, &other, &owner));
            }
        }
        for (path, spans) in &selection.spans {
            self.spans
                .entry(path.clone())
                .or_default()
                .extend(spans.iter().map(|&s| (s, owner.clone())));
        }
        for id in &selection.symbols {
            catalog.view.check_cancelled()?;
            if let Some(other) = self.symbols.insert(id.clone(), owner.clone()) {
                let decl = &catalog.symbols[id];
                problems.push(
                    conflict("duplicateDeclaration", &decl.path, &other, &owner).declaration(decl),
                );
            }
        }
        Ok(())
    }

    fn check_intervals(
        &mut self,
        catalog: &Catalog,
        problems: &mut Vec<PartitionDiagnostic>,
    ) -> Result<()> {
        for (path, spans) in &mut self.spans {
            spans.sort();
            let mut previous = self.files.get(path).map(|owner| {
                (
                    Span {
                        start: 1,
                        end: catalog.files[path].line_count,
                    },
                    owner,
                )
            });
            for (span, owner) in spans.iter() {
                catalog.view.check_cancelled()?;
                if let Some((prev, other)) = previous
                    && prev.end >= span.start
                {
                    let mut d = conflict("overlap", path, other, owner);
                    let range = |s: Span| SourceRange {
                        path: path.clone(),
                        start: s.start,
                        end: s.end,
                    };
                    d.actual = Some(range(*span));
                    d.expected = Some(range(prev));
                    problems.push(d);
                    if prev.end >= span.end {
                        continue;
                    }
                }
                previous = Some((*span, owner));
            }
        }
        Ok(())
    }

    pub fn builtin(catalog: &Catalog, projection: &Projection) -> Result<Self> {
        let mut owners = Self::default();
        match projection {
            Projection::Partition { .. } => {
                unreachable!("custom projections are resolved separately")
            }
            Projection::Community { parent_id } => {
                let mut stmt = catalog
                    .view
                    .db
                    .prepare("SELECT id FROM communities WHERE parent_id IS ? ORDER BY id")?;
                let ids = stmt
                    .query_map([parent_id], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                if ids.is_empty()
                    && let Some(id) = parent_id
                {
                    return Err(Error::Invalid(format!("No community children for {id}")));
                }
                let mut problems = Vec::new();
                for (id, selection) in
                    catalog.communities(&ids.iter().map(String::as_str).collect())?
                {
                    owners.assign(VertexId::Community(id), &selection, catalog, &mut problems)?;
                }
                if !problems.is_empty() {
                    return Err(Error::InvalidPartition(problems));
                }
                return Ok(owners);
            }
            Projection::File | Projection::Directory { .. } | Projection::Unit => {
                for (path, file) in &catalog.files {
                    catalog.view.check_cancelled()?;
                    let owner = match projection {
                        Projection::File => VertexId::File(path.clone()),
                        Projection::Directory { depth } => {
                            let dir = path.rsplit_once('/').map_or("", |(d, _)| d);
                            let prefix = dir.split('/').take(*depth).collect::<Vec<_>>().join("/");
                            VertexId::Directory(if prefix.is_empty() {
                                ".".into()
                            } else {
                                prefix
                            })
                        }
                        _ => {
                            let Some(unit) = &file.unit_id else { continue };
                            VertexId::Unit(unit.clone())
                        }
                    };
                    owners.ids.insert(owner.clone());
                    owners.files.insert(path.clone(), owner);
                }
            }
            Projection::Symbol | Projection::TopLevel => {}
        }
        for (id, decl) in &catalog.symbols {
            catalog.view.check_cancelled()?;
            let owner = match projection {
                Projection::Symbol => VertexId::Symbol(id.clone()),
                Projection::TopLevel => VertexId::TopLevel(decl.top_level_id.clone()),
                _ => {
                    let Some(owner) = owners.files.get(&decl.path) else {
                        continue;
                    };
                    owner.clone()
                }
            };
            owners.ids.insert(owner.clone());
            owners.symbols.insert(id.clone(), owner);
        }
        Ok(owners)
    }
}

fn name(owner: &VertexId) -> &str {
    match owner {
        VertexId::Group(id) => id.as_ref(),
        VertexId::Community(id) => id,
        _ => unreachable!("only partitions and community cuts combine selections"),
    }
}

fn conflict(code: &'static str, path: &str, a: &VertexId, b: &VertexId) -> PartitionDiagnostic {
    PartitionDiagnostic::new(code, path, &[name(a), name(b)])
}

impl Snapshot {
    pub fn validate_partition(&self, partition: &Partition) -> Result<Vec<PartitionDiagnostic>> {
        match self.resolve_partition(partition) {
            Ok(_) => Ok(Vec::new()),
            Err(Error::InvalidPartition(problems)) => Ok(problems),
            Err(e) => Err(e),
        }
    }

    pub fn resolve_partition(&self, partition: &Partition) -> Result<ResolvedPartition<'_>> {
        let catalog = Catalog::load(self)?;
        let ids = partition
            .0
            .iter()
            .flat_map(|g| &g.scope.communities)
            .map(String::as_str)
            .collect();
        let communities = catalog.communities(&ids)?;
        let mut problems = Vec::new();
        let mut groups = BTreeMap::new();
        let mut names = BTreeSet::new();
        let mut duplicates = BTreeSet::new();
        for g in &partition.0 {
            if !names.insert(&g.id) {
                duplicates.insert(&g.id);
                problems.push(PartitionDiagnostic::new("duplicateGroup", &g.id, &[&g.id]));
            }
        }
        for g in &partition.0 {
            self.check_cancelled()?;
            let selection = catalog.select(&g.scope, Some(&g.id), &communities, &mut problems)?;
            if let Ok(id) = GroupId::try_from(g.id.as_str()) {
                if !duplicates.contains(&g.id) {
                    groups.insert(id, selection);
                }
            } else {
                problems.push(PartitionDiagnostic::new("blankGroup", &g.id, &[&g.id]));
            }
        }
        let mut owners = Owners::default();
        for (id, selection) in &groups {
            owners.assign(
                VertexId::Group(id.clone()),
                selection,
                &catalog,
                &mut problems,
            )?;
        }
        owners.check_intervals(&catalog, &mut problems)?;
        if !problems.is_empty() {
            problems.sort();
            problems.dedup();
            return Err(Error::InvalidPartition(problems));
        }
        Ok(ResolvedPartition {
            catalog,
            owners,
            groups,
        })
    }
}

fn group_id(owner: &VertexId) -> Option<&GroupId> {
    if let VertexId::Group(id) = owner {
        Some(id)
    } else {
        None
    }
}

impl ResolvedPartition<'_> {
    pub fn members(&self, group: &str) -> Result<Membership> {
        let selection = self
            .groups
            .get(&GroupId::try_from(group)?)
            .ok_or_else(|| Error::Invalid(format!("Unknown group: {group}")))?;
        self.catalog.membership(selection)
    }

    pub fn owner_of(&self, id: &SymbolId) -> Result<Option<&GroupId>> {
        if !self.catalog.symbols.contains_key(id) {
            return Err(Error::SymbolNotFound(format!("Unknown symbol: {id}")));
        }
        Ok(self.owners.symbols.get(id).and_then(group_id))
    }

    /// Line-only queries cannot disambiguate unrelated symbolic owners.
    pub fn owner_at(&self, input: &str, line: usize) -> Result<Option<&GroupId>> {
        let file = relative(input)
            .and_then(|p| self.catalog.files.get(&p))
            .ok_or_else(|| Error::FileNotFound(input.to_owned()))?;
        if !(1..=file.line_count).contains(&line) {
            return Err(Error::Invalid(format!("Line outside {input}: {line}")));
        }
        if let Some(owner) = self.owners.site(&file.path, Some(line)) {
            return Ok(group_id(owner));
        }
        let mut owners = BTreeSet::new();
        for id in self.catalog.by_file.get(&file.path).into_iter().flatten() {
            let decl = &self.catalog.symbols[id];
            if decl.start_line > line {
                break;
            }
            if line <= decl.end_line
                && let Some(owner) = self.owners.symbols.get(id)
            {
                owners.insert(owner);
            }
        }
        if owners.len() > 1 {
            let names = owners.iter().map(|v| name(v)).collect::<Vec<_>>();
            let mut d = PartitionDiagnostic::new("ambiguousSite", &file.path, &names);
            d.actual = Some(SourceRange {
                path: file.path.clone(),
                start: line,
                end: line,
            });
            return Err(Error::InvalidPartition(vec![d]));
        }
        Ok(owners.first().and_then(|v| group_id(v)))
    }

    pub fn coverage(&self) -> Result<Coverage> {
        self.owners.coverage(&self.catalog)
    }

    pub fn report(&self) -> Result<PartitionReport> {
        let groups = self
            .groups
            .iter()
            .map(|(id, s)| Ok((id.clone(), self.catalog.membership(s)?)))
            .collect::<Result<_>>()?;
        Ok(PartitionReport {
            groups,
            coverage: self.coverage()?,
        })
    }
}
