use super::*;
use crate::community::{SUBTREE, local_roots, merge_ranges};
use crate::query::selector::normalize;
use crate::{CommunityLineRange as Span, Snapshot};

pub(super) struct File {
    pub path: String,
    pub line_count: usize,
    pub scip_indexed: bool,
    pub unit_id: Option<String>,
}

pub(super) struct Catalog<'s> {
    pub view: &'s Snapshot,
    pub files: BTreeMap<String, File>,
    pub symbols: BTreeMap<SymbolId, Declaration>,
    pub by_file: BTreeMap<String, Vec<SymbolId>>,
    children: BTreeMap<SymbolId, Vec<SymbolId>>,
}

#[derive(Default, Serialize)]
pub(super) struct Selection {
    pub whole: BTreeSet<String>,
    pub spans: BTreeMap<String, Vec<Span>>,
    pub symbols: BTreeSet<SymbolId>,
}

impl Declaration {
    pub(super) fn range(&self) -> SourceRange {
        SourceRange {
            path: self.path.clone(),
            start: self.start_line,
            end: self.end_line,
        }
    }
}

impl PartitionDiagnostic {
    pub(super) fn new(code: &'static str, selector: &str, groups: &[&str]) -> Self {
        let mut groups: Vec<_> = groups.iter().map(|s| s.to_string()).collect();
        groups.sort();
        Self {
            code,
            groups,
            selector: selector.to_owned(),
            symbol_id: None,
            actual: None,
            expected: None,
        }
    }
    pub(super) fn declaration(mut self, symbol: &Declaration) -> Self {
        self.symbol_id = Some(symbol.id.clone());
        self.expected = Some(symbol.range());
        self
    }
}

pub(super) fn relative(input: &str) -> Option<String> {
    let input = input.trim();
    let path = normalize(input, None);
    if input.is_empty()
        || input.starts_with(['/', '\\'])
        || input.as_bytes().get(1) == Some(&b':')
        || path == ".."
        || path.starts_with("../")
    {
        None
    } else {
        Some(path)
    }
}

impl<'s> Catalog<'s> {
    pub fn load(view: &'s Snapshot) -> Result<Self> {
        view.check_cancelled()?;
        let mut files = BTreeMap::new();
        let mut stmt = view.db.prepare(
            "SELECT f.path,f.line_count,f.scip_indexed,u.id FROM files f
             LEFT JOIN units u ON f.unit_id=u.id ORDER BY f.path",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            view.check_cancelled()?;
            let record = File {
                path: row.get(0)?,
                line_count: row.get(1)?,
                scip_indexed: row.get(2)?,
                unit_id: row.get(3)?,
            };
            files.insert(record.path.clone(), record);
        }
        let mut stmt = view.db.prepare("SELECT id, parent_id, file_path, qualified_name, kind,
            start_line, start_col, end_line, end_col FROM symbols ORDER BY file_path,start_line,start_col,id")?;
        let mut rows = stmt.query([])?;
        let mut decls = Vec::new();
        let mut positions = BTreeMap::new();
        let mut by_file = BTreeMap::<_, Vec<_>>::new();
        while let Some(r) = rows.next()? {
            view.check_cancelled()?;
            let id: SymbolId = r.get(0)?;
            let path: String = r.get(2)?;
            by_file.entry(path.clone()).or_default().push(id.clone());
            positions.insert(id.clone(), decls.len());
            decls.push(Declaration {
                top_level_id: id.clone(),
                id,
                parent_id: r.get(1)?,
                path,
                name: r.get(3)?,
                kind: r.get(4)?,
                start_line: r.get(5)?,
                start_col: r.get(6)?,
                end_line: r.get(7)?,
                end_col: r.get(8)?,
            });
        }
        let mut children = BTreeMap::<_, Vec<_>>::new();
        let mut parents = Vec::with_capacity(decls.len());
        for decl in &decls {
            view.check_cancelled()?;
            let parent = decl
                .parent_id
                .as_ref()
                .and_then(|p| positions.get(p))
                .copied()
                .filter(|&p| decls[p].path == decl.path);
            if let Some(p) = parent {
                children
                    .entry(decls[p].id.clone())
                    .or_default()
                    .push(decl.id.clone());
            }
            parents.push(parent);
        }
        for (i, root) in local_roots(&parents).into_iter().enumerate() {
            decls[i].top_level_id = decls[root].id.clone();
        }
        let symbols = decls.into_iter().map(|d| (d.id.clone(), d)).collect();
        Ok(Self {
            view,
            files,
            symbols,
            by_file,
            children,
        })
    }

    fn descendants(&self, selected: &mut BTreeSet<SymbolId>, id: &SymbolId) -> Result<()> {
        let mut stack = vec![id];
        while let Some(id) = stack.pop() {
            self.view.check_cancelled()?;
            if selected.insert(id.clone())
                && let Some(children) = self.children.get(id)
            {
                stack.extend(children);
            }
        }
        Ok(())
    }

    pub fn communities(&self, ids: &BTreeSet<&str>) -> Result<BTreeMap<String, Selection>> {
        let mut result = BTreeMap::<String, Selection>::new();
        if ids.is_empty() {
            return Ok(result);
        }
        let mut stmt = self.view.db.prepare(&format!(
            "{SUBTREE} SELECT st.root, m.file_path, m.symbol_id, t.total
             FROM subtree st JOIN community_members m ON st.id=m.community_id
             JOIN (SELECT file_path, count(*) total FROM community_members GROUP BY file_path) t
                ON m.file_path=t.file_path ORDER BY st.root,m.file_path,m.symbol_id"
        ))?;
        let mut rows = stmt.query([serde_json::to_string(ids)?])?;
        let mut last = None;
        let mut n = 0;
        while let Some(row) = rows.next()? {
            self.view.check_cancelled()?;
            let key = (row.get::<_, String>(0)?, row.get::<_, String>(1)?);
            if last.as_ref() != Some(&key) {
                n = 0;
            }
            n += 1;
            let selected = result.entry(key.0.clone()).or_default();
            if let Some(id) = row.get::<_, Option<SymbolId>>(2)? {
                self.descendants(&mut selected.symbols, &id)?;
            }
            if n == row.get::<_, usize>(3)? {
                selected.whole.insert(key.1.clone());
            }
            last = Some(key);
        }
        Ok(result)
    }

    pub fn select(
        &self,
        scope: &Scope,
        group: Option<&str>,
        communities: &BTreeMap<String, Selection>,
        problems: &mut Vec<PartitionDiagnostic>,
    ) -> Result<Selection> {
        let mut selected = Selection::default();
        let problem =
            |code, selector: &str| PartitionDiagnostic::new(code, selector, group.as_slice());
        if scope.all {
            selected.whole.extend(self.files.keys().cloned());
        }
        for raw in &scope.files {
            if let Some(path) = relative(raw).filter(|p| self.files.contains_key(p)) {
                selected.whole.insert(path);
            } else {
                problems.push(problem("unknownFile", raw));
            }
        }
        for raw in &scope.directories {
            let Some(mut prefix) = relative(raw) else {
                problems.push(problem("unknownDirectory", raw));
                continue;
            };
            if !prefix.is_empty() {
                prefix.push('/');
            }
            let mut found = false;
            for (path, _) in self
                .files
                .range(prefix.clone()..)
                .take_while(|(p, _)| p.starts_with(&prefix))
            {
                self.view.check_cancelled()?;
                selected.whole.insert(path.clone());
                found = true;
            }
            if !found {
                problems.push(problem("unknownDirectory", raw));
            }
        }
        for id in &scope.communities {
            if let Some(members) = communities.get(id) {
                selected.whole.extend(members.whole.iter().cloned());
                selected.symbols.extend(members.symbols.iter().cloned());
            } else {
                problems.push(problem("unknownCommunity", id));
            }
        }
        for id in &scope.symbols {
            if self.symbols.contains_key(id) {
                self.descendants(&mut selected.symbols, id)?;
            } else {
                let mut d = problem("unknownSymbol", id);
                d.symbol_id = Some(id.clone());
                problems.push(d);
            }
        }
        for range in &scope.ranges {
            let Some(file) = relative(&range.path).and_then(|p| self.files.get(&p)) else {
                problems.push(problem("unknownFile", &range.path));
                continue;
            };
            if range.start == 0 || range.end < range.start || range.end > file.line_count {
                let mut d = problem("invalidRange", &file.path);
                d.actual = Some(range.clone());
                d.expected = Some(SourceRange {
                    path: file.path.clone(),
                    start: 1,
                    end: file.line_count,
                });
                problems.push(d);
            } else if !selected.whole.contains(&file.path) {
                selected
                    .spans
                    .entry(file.path.clone())
                    .or_default()
                    .push(Span {
                        start: range.start,
                        end: range.end,
                    });
            }
        }
        for path in &selected.whole {
            self.view.check_cancelled()?;
            if let Some(ids) = self.by_file.get(path) {
                selected.symbols.extend(ids.iter().cloned());
            }
        }
        for (path, spans) in &mut selected.spans {
            *spans = merge_ranges(std::mem::take(spans), self.files[path].line_count).0;
            let Some(ids) = self.by_file.get(path) else {
                continue;
            };
            for id in ids {
                self.view.check_cancelled()?;
                let decl = &self.symbols[id];
                if decl.id != decl.top_level_id {
                    continue;
                }
                let idx = spans.partition_point(|r| r.end < decl.start_line);
                if let Some(s) = spans.get(idx).filter(|s| s.start <= decl.end_line) {
                    if s.start > decl.start_line || s.end < decl.end_line {
                        let mut d = problem("cutDeclaration", path).declaration(decl);
                        d.actual = Some(SourceRange {
                            path: path.clone(),
                            start: s.start,
                            end: s.end,
                        });
                        problems.push(d);
                    } else {
                        self.descendants(&mut selected.symbols, id)?;
                    }
                }
            }
        }
        if selected.whole.is_empty()
            && selected.spans.is_empty()
            && selected.symbols.is_empty()
            && (group.is_some() || !scope.all)
        {
            problems.push(problem("emptySelection", ""));
        }
        Ok(selected)
    }

    pub fn scope(&self, scope: &Scope) -> Result<Selection> {
        let communities =
            self.communities(&scope.communities.iter().map(String::as_str).collect())?;
        let mut problems = Vec::new();
        let selection = self.select(scope, None, &communities, &mut problems)?;
        if problems.is_empty() {
            Ok(selection)
        } else {
            problems.sort();
            problems.dedup();
            Err(Error::InvalidPartition(problems))
        }
    }

    pub fn membership(&self, selection: &Selection) -> Result<Membership> {
        let mut spans = selection.spans.clone();
        for id in &selection.symbols {
            self.view.check_cancelled()?;
            let d = &self.symbols[id];
            if !selection.whole.contains(&d.path) {
                spans.entry(d.path.clone()).or_default().push(Span {
                    start: d.start_line,
                    end: d.end_line,
                });
            }
        }
        let mut membership = Membership {
            files: selection.whole.iter().cloned().collect(),
            symbols: selection.symbols.iter().cloned().collect(),
            recognized_files: selection.whole.len() + spans.len(),
            ..Default::default()
        };
        for path in selection.whole.iter().chain(spans.keys()) {
            let file = &self.files[path];
            membership.scip_indexed_files += usize::from(file.scip_indexed);
            let lines = if let Some(parts) = spans.get(path) {
                let (ranges, count) = merge_ranges(parts.clone(), file.line_count);
                membership
                    .ranges
                    .extend(ranges.into_iter().map(|s| SourceRange {
                        path: path.clone(),
                        start: s.start,
                        end: s.end,
                    }));
                count
            } else {
                file.line_count
            };
            membership.source_lines = membership
                .source_lines
                .checked_add(lines as u64)
                .ok_or_else(|| Error::Invalid("Line count overflow".into()))?;
        }
        Ok(membership)
    }
}

impl Snapshot {
    pub fn resolve_scope(&self, scope: &Scope) -> Result<Membership> {
        let catalog = Catalog::load(self)?;
        catalog.membership(&catalog.scope(scope)?)
    }

    /// Bulk, uncapped ownership including nested members of each selected root.
    pub fn resolve_communities(&self, ids: &[String]) -> Result<BTreeMap<String, Membership>> {
        let catalog = Catalog::load(self)?;
        let ids = ids.iter().map(String::as_str).collect();
        let selections = catalog.communities(&ids)?;
        ids.into_iter()
            .map(|id| {
                let selected = selections.get(id).ok_or_else(|| {
                    Error::CommunityNotFound(format!("Community not found: {id}"))
                })?;
                Ok((id.to_owned(), catalog.membership(selected)?))
            })
            .collect()
    }

    pub fn declarations(&self, scope: &Scope, top_level_only: bool) -> Result<Vec<Declaration>> {
        let catalog = Catalog::load(self)?;
        let selection = catalog.scope(scope)?;
        let mut decls: Vec<_> = catalog
            .symbols
            .into_values()
            .filter(|d| {
                selection.symbols.contains(&d.id) && (!top_level_only || d.id == d.top_level_id)
            })
            .collect();
        decls.sort_by(|a, b| {
            (&a.path, a.start_line, a.start_col, &a.id).cmp(&(
                &b.path,
                b.start_line,
                b.start_col,
                &b.id,
            ))
        });
        Ok(decls)
    }
}
