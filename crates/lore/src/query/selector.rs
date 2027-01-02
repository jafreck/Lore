use std::path::{Component, Path, PathBuf};

use rusqlite::{OptionalExtension, Params, Row, params_from_iter};

use crate::{
    EdgeEndpoint, EdgeKind, EdgeRecord, Error, FileImportRecord, FileRecord, Result, Snapshot,
    SymbolCandidate, SymbolId, SymbolKind, SymbolRecord, SymbolRef,
};

pub(super) const FILE_COLUMNS: &str =
    "path, language, unit_id, hash, size_bytes, line_count, scip_indexed";
pub(super) const IMPORT_COLUMNS: &str =
    "source_file, target_file, raw_specifier, external_package, line";
pub(super) const EDGE_SELECT: &str = "
    SELECT e.kind, e.source_id, src.qualified_name, e.source_file, e.target_id,
           COALESCE(tgt.qualified_name, e.target_name), tgt.file_path, e.target_scip_id,
           tgt.id IS NULL, e.line, e.col, e.roles
    FROM edges e
    LEFT JOIN symbols src ON src.id = e.source_id
    LEFT JOIN symbols tgt ON tgt.id = e.target_id";

pub(super) fn file(row: &Row<'_>) -> rusqlite::Result<FileRecord> {
    Ok(FileRecord {
        path: row.get(0)?,
        language: row.get(1)?,
        unit_id: row.get(2)?,
        hash: row.get(3)?,
        size_bytes: row.get(4)?,
        line_count: row.get(5)?,
        scip_indexed: row.get(6)?,
    })
}

pub(super) fn import(row: &Row<'_>) -> rusqlite::Result<FileImportRecord> {
    Ok(FileImportRecord {
        source_file: row.get(0)?,
        target_file: row.get(1)?,
        raw_specifier: row.get(2)?,
        external_package: row.get(3)?,
        line: row.get(4)?,
    })
}

pub(super) fn symbol(row: &Row<'_>) -> rusqlite::Result<SymbolRecord> {
    Ok(SymbolRecord {
        id: row.get("id")?,
        scip_id: row.get("scip_id")?,
        file_path: row.get("file_path")?,
        name: row.get("name")?,
        qualified_name: row.get("qualified_name")?,
        kind: row.get("kind")?,
        parent_id: row.get("parent_id")?,
        start_line: row.get("start_line")?,
        start_col: row.get("start_col")?,
        end_line: row.get("end_line")?,
        end_col: row.get("end_col")?,
        selection_line: row.get("selection_line")?,
        selection_col: row.get("selection_col")?,
        signature: row.get("signature")?,
        documentation: row.get("documentation")?,
        is_exported: row.get("is_exported")?,
    })
}

pub(super) fn candidate(symbol: &SymbolRecord) -> SymbolCandidate {
    SymbolCandidate {
        id: symbol.id.clone(),
        name: symbol.name.clone(),
        qualified_name: symbol.qualified_name.clone(),
        kind: symbol.kind,
        file_path: symbol.file_path.clone(),
        line: symbol.selection_line,
    }
}

pub(super) fn edge(row: &Row<'_>) -> rusqlite::Result<EdgeRecord> {
    Ok(EdgeRecord {
        kind: row.get(0)?,
        source: row.get::<_, Option<SymbolId>>(1)?.map(EdgeEndpoint::Symbol),
        source_name: row.get(2)?,
        source_file: row.get(3)?,
        target: EdgeEndpoint::Symbol(row.get(4)?),
        target_name: row.get(5)?,
        target_file: row.get(6)?,
        target_scip_id: row.get(7)?,
        target_is_external: row.get(8)?,
        line: row.get(9)?,
        col: row.get(10)?,
        roles: row.get(11)?,
        hop: None,
    })
}

fn lexical_absolute(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for part in path.components() {
        match part {
            Component::ParentDir => {
                result.pop();
            }
            Component::CurDir => {}
            _ => result.push(part),
        }
    }
    result
}

pub(crate) fn normalize(input: &str, root: Option<&str>) -> String {
    let input = input.trim();
    let path = Path::new(input);
    if let Some(root) = root.filter(|r| !r.is_empty() && path.is_absolute()) {
        let root = Path::new(root);
        // The checkout may no longer exist; fall back to lexical paths in that case.
        let (path, root) = match path.canonicalize() {
            Ok(real) => (
                real,
                root.canonicalize()
                    .unwrap_or_else(|_| lexical_absolute(root)),
            ),
            Err(_) => (lexical_absolute(path), lexical_absolute(root)),
        };
        if let Ok(rel) = path.strip_prefix(&root) {
            return rel.to_string_lossy().replace('\\', "/");
        }
    }

    let mut parts = Vec::new();
    let absolute = input.starts_with(['/', '\\']);
    for part in input.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|&p| p != "..") => {
                parts.pop();
            }
            ".." if absolute => {}
            _ => parts.push(part),
        }
    }
    let mut result = parts.join("/");
    if absolute && !result.is_empty() {
        result.insert(0, '/');
    }
    result
}

#[derive(Default, Clone)]
pub(super) struct Filter {
    pub clauses: Vec<String>,
    pub params: Vec<String>,
}

impl Filter {
    pub fn equals(&mut self, column: &str, value: Option<&str>) {
        if let Some(value) = value.filter(|s| !s.is_empty()) {
            self.clauses.push(format!("{column} = ?"));
            self.params.push(value.to_owned());
        }
    }

    pub fn kinds(&mut self, kinds: &[EdgeKind]) {
        self.one_of("e.kind", kinds);
    }

    pub fn one_of(&mut self, column: &str, values: &[impl ToString]) {
        if !values.is_empty() {
            let placeholders = vec!["?"; values.len()].join(",");
            self.clauses.push(format!("{column} IN ({placeholders})"));
            self.params.extend(values.iter().map(ToString::to_string));
        }
    }

    pub fn predicate(&self) -> String {
        if self.clauses.is_empty() {
            "1".to_owned()
        } else {
            self.clauses.join(" AND ")
        }
    }
}

pub(super) fn sql_limit(limit: Option<usize>) -> String {
    match limit.and_then(|n| i64::try_from(n).ok()) {
        Some(n) => format!("LIMIT {n}"),
        None => String::new(),
    }
}

pub(super) fn missing_file(input: &str) -> Error {
    Error::FileNotFound(format!("File not found in index: \"{input}\""))
}

fn missing_symbol(name: &str, path: Option<&str>, kind: Option<&str>) -> Error {
    let path_hint = path.map(|p| format!(" in \"{p}\"")).unwrap_or_default();
    let kind_hint = kind.map(|k| format!(" (kind: {k})")).unwrap_or_default();
    Error::SymbolNotFound(format!(
        "No symbol found matching \"{name}\"{path_hint}{kind_hint}"
    ))
}

impl SymbolRef {
    /// Convert a free-form name filter to a typed selector. An unknown kind
    /// cannot match a definition; an empty kind imposes no restriction.
    pub fn from_name_filter(
        name: String,
        path: Option<String>,
        kind: Option<&str>,
    ) -> Result<Self> {
        let kind = kind.filter(|s| !s.is_empty());
        let kind = kind.map(str::parse).transpose().map_err(|_| {
            missing_symbol(name.trim(), path.as_deref().filter(|s| !s.is_empty()), kind)
        })?;
        Ok(Self::Name { name, path, kind })
    }
}

impl Snapshot {
    pub(super) fn rows<T>(
        &self,
        sql: &str,
        params: impl Params,
        map: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
    ) -> Result<Vec<T>> {
        Ok(self
            .db
            .prepare(sql)?
            .query_map(params, map)?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub(super) fn query_path(&self, input: &str) -> Result<String> {
        let root = if Path::new(input.trim()).is_absolute() {
            self.meta("root_dir")?
        } else {
            None
        };
        Ok(normalize(input, root.as_deref()))
    }

    pub(super) fn file_filter(
        &self,
        language: Option<&str>,
        unit: Option<&str>,
        path_prefix: Option<&str>,
        alias: &str,
        column: &str,
    ) -> Result<Filter> {
        let mut filter = Filter::default();
        filter.equals(&format!("{alias}.language"), language);
        filter.equals(&format!("{alias}.unit_id"), unit);
        if let Some(input) = path_prefix {
            let prefix = self.query_path(input)?;
            if !prefix.is_empty() {
                // '/' and '0' are adjacent in binary order: use an indexed, case-sensitive
                // directory range even when the prefix contains LIKE metacharacters.
                let range = format!("({column} >= ? AND {column} < ?)");
                if input.trim().ends_with(['/', '\\']) {
                    filter.clauses.push(range);
                } else {
                    filter.clauses.push(format!("({column} = ? OR {range})"));
                    filter.params.push(prefix.clone());
                }
                filter
                    .params
                    .extend([format!("{prefix}/"), format!("{prefix}0")]);
            }
        }
        Ok(filter)
    }

    /// Fetch one definition without loading its relationships.
    pub fn symbol(&self, id: &SymbolId) -> Result<Option<SymbolRecord>> {
        Ok(self
            .db
            .query_row("SELECT * FROM symbols WHERE id = ?", [id], symbol)
            .optional()?)
    }

    /// Resolve an ID or exact name, preserving ambiguous candidates in [`Error::Ambiguous`].
    pub fn resolve_symbol(&self, selector: impl Into<SymbolRef>) -> Result<SymbolRecord> {
        let selector = selector.into();
        let (name, path, kind) = match &selector {
            SymbolRef::Id { id } => {
                return self.symbol(id)?.ok_or_else(|| {
                    Error::SymbolNotFound(format!("No symbol found with id \"{id}\""))
                });
            }
            SymbolRef::Name { name, path, kind } => (
                name.trim(),
                path.as_deref().filter(|s| !s.is_empty()),
                kind.map(SymbolKind::as_str),
            ),
        };
        if name.is_empty() {
            return Err(Error::SymbolNotFound(
                "Symbol name must not be empty".into(),
            ));
        }
        let mut filter = Filter::default();
        if let Some(path) = path {
            filter.equals("file_path", Some(&self.query_path(path)?));
        }
        filter.equals("kind", kind);
        let find = |predicate: &str, names: &[&str]| {
            self.rows(
                &format!(
                    "SELECT * FROM symbols WHERE {predicate} AND {} ORDER BY file_path, selection_line",
                    filter.predicate()
                ),
                params_from_iter(names.iter().copied().chain(filter.params.iter().map(String::as_str))),
                symbol,
            )
        };
        let mut matches = Vec::new();
        if name.contains('.') || name.contains("::") {
            matches = find(
                "qualified_name IN (?, ?)",
                &[name, &name.replace("::", ".")],
            )?;
        }
        if matches.is_empty() {
            matches = find("name = ?", &[name])?;
        }
        match matches.len() {
            0 => Err(missing_symbol(name, path, kind)),
            1 => Ok(matches.remove(0)),
            count => Err(Error::Ambiguous {
                message: format!(
                    "Ambiguous symbol \"{name}\" ({count} matches). Disambiguate with `id`, `path`, or `kind`."
                ),
                candidates: matches.iter().take(20).map(candidate).collect(),
            }),
        }
    }
}
