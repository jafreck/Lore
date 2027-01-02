use std::collections::{HashMap, HashSet};

use rusqlite::{OptionalExtension, params_from_iter};

use super::selector::*;
use super::{
    DirectorySummary, FileGraphEdge, FileGraphOptions, FileGraphResult, FileGraphScope, Hub,
    LanguageSummary, ListFileImportsOptions, ListFilesOptions, OverviewOptions, OverviewResult,
};
use crate::{FileImportRecord, FileRecord, Result, Snapshot};

impl Snapshot {
    pub fn overview(&self, options: OverviewOptions) -> Result<OverviewResult> {
        let language = options.language.as_deref().filter(|s| !s.is_empty());
        let unit = options.unit.as_deref().filter(|s| !s.is_empty());
        let filter = self.file_filter(language, unit, None, "f", "f.path")?;
        let predicate = filter.predicate();
        let params = || params_from_iter(&filter.params);
        let edges = self.db.query_row(
            &format!("SELECT COUNT(*) FROM edges e JOIN files f ON f.path = e.source_file WHERE {predicate}"),
            params(),
            |r| r.get(0),
        )?;
        let hubs = self.rows(
            &format!(
                "SELECT s.id, s.name, s.qualified_name, s.kind, s.file_path, s.selection_line,
                        COUNT(e.id) AS incoming_count
                 FROM symbols s JOIN files f ON f.path = s.file_path JOIN edges e ON e.target_id = s.id
                 WHERE {predicate} GROUP BY s.id ORDER BY incoming_count DESC, s.qualified_name {}",
                sql_limit(options.max_hubs.map(|n| n.max(1)))
            ),
            params(),
            |r| Ok(Hub {
                id: r.get(0)?, name: r.get(1)?, qualified_name: r.get(2)?, kind: r.get(3)?,
                file_path: r.get(4)?, line: r.get(5)?, incoming_count: r.get(6)?,
            }),
        )?;

        let mut langs = HashMap::new();
        let files = self.rows(
            &format!(
                "SELECT f.path, f.language, f.scip_indexed,
                        (SELECT COUNT(*) FROM symbols s WHERE s.file_path = f.path)
                 FROM files f WHERE {predicate}"
            ),
            params(),
            |r| {
                let language: String = r.get(1)?;
                let count = r.get::<_, usize>(3)?;
                let stats = langs.entry(language.clone()).or_insert(LanguageSummary {
                    language,
                    files: 0,
                    scip_indexed_files: 0,
                    symbols: 0,
                });
                stats.files += 1;
                stats.scip_indexed_files += usize::from(r.get::<_, bool>(2)?);
                stats.symbols += count;
                Ok((r.get::<_, String>(0)?, count))
            },
        )?;
        let mut languages: Vec<_> = langs.into_values().collect();
        languages.sort_by(|a, b| b.files.cmp(&a.files).then(a.language.cmp(&b.language)));
        let scip_indexed_files = languages.iter().map(|l| l.scip_indexed_files).sum();
        let symbols = languages.iter().map(|l| l.symbols).sum();
        let coverage_percent = if files.is_empty() {
            0.0
        } else {
            (scip_indexed_files as f64 / files.len() as f64 * 1000.0).round() / 10.0
        };
        let units = self.rows(
            "SELECT u.* FROM units u WHERE (?1 IS NULL OR u.id = ?1)
             AND (?2 IS NULL OR EXISTS (SELECT 1 FROM files f WHERE f.unit_id = u.id AND f.language = ?2))
             ORDER BY u.id",
            [unit, language],
            crate::storage::unit,
        )?;
        Ok(OverviewResult {
            root_dir: self.meta("root_dir")?.unwrap_or_default(),
            indexed_at: self.meta("indexed_at")?.unwrap_or_default(),
            files: files.len(),
            scip_indexed_files,
            coverage_percent,
            symbols,
            edges,
            languages,
            units,
            directories: directories(&files, &options),
            hubs,
        })
    }

    pub fn list_files(&self, options: ListFilesOptions) -> Result<Vec<FileRecord>> {
        self.query_files(options, "", None)
    }

    pub(super) fn query_files(
        &self,
        options: ListFilesOptions,
        query: &str,
        limit: Option<usize>,
    ) -> Result<Vec<FileRecord>> {
        let mut filter = self.file_filter(
            options.language.as_deref(),
            options.unit.as_deref(),
            options.path_prefix.as_deref(),
            "f",
            "f.path",
        )?;
        if !query.is_empty() {
            let term = query
                .replace('\\', "/")
                .replace('%', "\\%")
                .replace('_', "\\_");
            filter.clauses.push("f.path LIKE ? ESCAPE '\\'".to_owned());
            filter.params.push(format!("%{term}%"));
        }
        self.rows(
            &format!(
                "SELECT {FILE_COLUMNS} FROM files f WHERE {} ORDER BY f.path {}",
                filter.predicate(),
                sql_limit(limit)
            ),
            params_from_iter(filter.params),
            file,
        )
    }

    pub fn list_file_imports(
        &self,
        options: ListFileImportsOptions,
    ) -> Result<Vec<FileImportRecord>> {
        let join_files = options.language.is_some() || options.unit.is_some();
        let mut filter = self.file_filter(
            options.language.as_deref(),
            options.unit.as_deref(),
            options.path_prefix.as_deref(),
            "f",
            if join_files {
                "f.path"
            } else {
                "fi.source_file"
            },
        )?;
        if !options.include_external {
            filter.clauses.push("fi.target_file IS NOT NULL".into());
        }
        let join = if join_files {
            "JOIN files f ON f.path = fi.source_file"
        } else {
            ""
        };
        self.rows(
            &format!(
                "SELECT {IMPORT_COLUMNS} FROM file_imports fi {join}
                 WHERE {} ORDER BY source_file, target_file, raw_specifier, line, external_package",
                filter.predicate()
            ),
            params_from_iter(filter.params),
            import,
        )
    }

    /// Read only file metadata, normalizing paths as for [`Self::inspect_file`].
    pub fn file(&self, input: &str) -> Result<Option<FileRecord>> {
        Ok(self
            .db
            .query_row(
                &format!("SELECT {FILE_COLUMNS} FROM files WHERE path = ?"),
                [self.query_path(input)?],
                file,
            )
            .optional()?)
    }

    pub fn inspect_file(&self, input: &str) -> Result<super::FileInspection> {
        let file = self.file(input)?.ok_or_else(|| missing_file(input))?;
        let imports = self.rows(
            &format!("SELECT {IMPORT_COLUMNS} FROM file_imports WHERE source_file = ? ORDER BY line, raw_specifier"),
            [&file.path], import,
        )?;
        let importers = self.rows(
            &format!("SELECT {IMPORT_COLUMNS} FROM file_imports WHERE target_file = ? ORDER BY source_file, line"),
            [&file.path], import,
        )?;
        let symbols = self.rows(
            "SELECT * FROM symbols WHERE file_path = ? ORDER BY selection_line, selection_col",
            [&file.path],
            symbol,
        )?;
        Ok(super::FileInspection {
            file,
            imports,
            importers,
            symbols,
        })
    }

    pub fn file_graph(&self, options: FileGraphOptions) -> Result<FileGraphResult> {
        let join_files = options.language.is_some() || options.unit.is_some();
        let endpoint = |alias: &str, path: &str| {
            self.file_filter(
                options.language.as_deref(),
                options.unit.as_deref(),
                options.path_prefix.as_deref(),
                alias,
                path,
            )
        };
        let source = endpoint(
            "sf",
            if join_files {
                "sf.path"
            } else {
                "e.source_file"
            },
        )?;
        let mut filter = source.clone();
        filter.kinds(&options.kinds);
        if !options.include_same_file {
            filter
                .clauses
                .push("(tgt.id IS NULL OR e.source_file != tgt.file_path)".into());
        }
        let mut joins = "LEFT JOIN symbols tgt ON tgt.id = e.target_id".to_owned();
        if join_files {
            joins.push_str(" JOIN files sf ON sf.path = e.source_file");
        }
        let mut incoming = None;
        if !source.clauses.is_empty() && options.scope != FileGraphScope::Outgoing {
            let mut target = endpoint(
                "tf",
                if join_files {
                    "tf.path"
                } else {
                    "tgt.file_path"
                },
            )?;
            match options.scope {
                FileGraphScope::Internal => {
                    if join_files {
                        joins.push_str(" LEFT JOIN files tf ON tf.path = tgt.file_path");
                    }
                    filter
                        .clauses
                        .push(format!("(tgt.id IS NULL OR ({}))", target.predicate()));
                    filter.params.extend(target.params);
                }
                FileGraphScope::Touching => {
                    // Separate indexed ranges, disjoint even when the source unit is NULL.
                    target
                        .clauses
                        .push(format!("COALESCE(({}), 0) = 0", source.predicate()));
                    target.params.extend(source.params);
                    target.kinds(&options.kinds);
                    incoming = Some(target);
                }
                FileGraphScope::Outgoing => unreachable!(),
            }
        }
        let aggregate = |joins: &str, filter: &Filter| {
            format!(
                "SELECT e.source_file, tgt.file_path, e.kind, COUNT(*) FROM edges e {joins}
             WHERE {} GROUP BY e.source_file, tgt.file_path, e.kind",
                filter.predicate()
            )
        };
        let mut sql = aggregate(&joins, &filter);
        if let Some(incoming) = incoming {
            let mut joins = "JOIN symbols tgt ON tgt.id = e.target_id".to_owned();
            if join_files {
                joins.push_str(" JOIN files sf ON sf.path = e.source_file JOIN files tf ON tf.path = tgt.file_path");
            }
            sql.push_str(" UNION ALL ");
            sql.push_str(&aggregate(&joins, &incoming));
            filter.params.extend(incoming.params);
        }
        sql.push_str(" ORDER BY 1, 2, 3");
        let mut result = FileGraphResult::default();
        let mut stmt = self.db.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(filter.params))?;
        while let Some(row) = rows.next()? {
            let count: usize = row.get(3)?;
            let Some(target_file) = row.get::<_, Option<String>>(1)? else {
                result.external_edge_count += count;
                continue;
            };
            let source_file = row.get::<_, String>(0)?;
            let kind = row.get(2)?;
            if let Some(current) = result.edges.last_mut()
                && current.source_file == source_file
                && current.target_file == target_file
            {
                current.weight += count;
                current.kinds.insert(kind, count);
            } else {
                result.edges.push(FileGraphEdge {
                    source_file,
                    target_file,
                    weight: count,
                    kinds: [(kind, count)].into(),
                });
            }
        }
        Ok(result)
    }
}

fn directories(files: &[(String, usize)], options: &OverviewOptions) -> Vec<DirectorySummary> {
    let depth = options
        .directory_depth
        .unwrap_or_else(|| {
            let mut roots = HashSet::new();
            let mut nested = false;
            for (path, _) in files {
                if let Some((root, rest)) = path.split_once('/') {
                    roots.insert(root);
                    nested |= rest.contains('/');
                }
            }
            if roots.len() == 1 && nested { 2 } else { 1 }
        })
        .max(1);
    let mut counts = HashMap::new();
    for (path, symbols) in files {
        let directory = path.rsplit_once('/').map_or(".", |(dir, _)| {
            dir.match_indices('/')
                .nth(depth - 1)
                .map_or(dir, |(i, _)| &dir[..i])
        });
        let entry = counts.entry(directory).or_insert_with(|| DirectorySummary {
            directory: directory.into(),
            files: 0,
            symbols: 0,
        });
        entry.files += 1;
        entry.symbols += symbols;
    }
    let mut directories: Vec<_> = counts.into_values().collect();
    directories.sort_by(|a, b| {
        b.symbols
            .cmp(&a.symbols)
            .then(b.files.cmp(&a.files))
            .then_with(|| crate::path_order(&a.directory, &b.directory))
    });
    if let Some(n) = options.max_directories {
        directories.truncate(n.max(1));
    }
    directories
}
