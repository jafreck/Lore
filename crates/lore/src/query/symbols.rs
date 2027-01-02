use std::collections::HashSet;

use rusqlite::{OptionalExtension, params_from_iter};

use super::selector::*;
use super::{
    InspectSymbolOptions, ListFilesOptions, ScoredSymbol, SearchOptions, SearchResult,
    SearchTarget, SymbolCounts, SymbolInspection, SymbolPreview,
};
use crate::{EdgeKind, EdgeRecord, Result, Snapshot, SymbolRef};

fn fts_queries(query: &str) -> Vec<String> {
    let expression = |input: &str, op: &str| {
        input
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|part| !part.is_empty())
            .map(|part| format!("\"{part}\"*"))
            .collect::<Vec<_>>()
            .join(op)
    };
    let tokens = crate::tokens(query);
    let mut queries = Vec::new();
    for expr in [
        expression(query, " AND "),
        expression(&tokens, " AND "),
        expression(&tokens, " OR "),
    ] {
        if !expr.is_empty() && !queries.contains(&expr) {
            queries.push(expr);
        }
    }
    queries
}

impl Snapshot {
    pub fn search(&self, options: SearchOptions) -> Result<SearchResult> {
        let query = options.query.trim();
        let limit = options.limit.unwrap_or(usize::MAX).max(1);
        let mut result = SearchResult::default();
        if options.target != SearchTarget::Files {
            result.symbols = self.search_symbols(&options, query, limit)?;
        }
        if options.target != SearchTarget::Symbols {
            result.files = self.query_files(
                ListFilesOptions {
                    language: options.language,
                    unit: options.unit,
                    path_prefix: options.path_prefix,
                },
                query,
                limit,
            )?;
        }
        Ok(result)
    }

    fn search_symbols(
        &self,
        options: &SearchOptions,
        query: &str,
        limit: usize,
    ) -> Result<Vec<ScoredSymbol>> {
        let mut filter = self.file_filter(
            options.language.as_deref(),
            options.unit.as_deref(),
            options.path_prefix.as_deref(),
            "f",
            "s.file_path",
        )?;
        filter.equals("s.kind", options.kind.as_deref());
        if options.exported_only {
            filter.clauses.push("s.is_exported = 1".to_owned());
        }
        let predicate = filter.predicate();
        let cap = sql_limit(limit);
        let select = "SELECT s.* FROM symbols s JOIN files f ON f.path = s.file_path";
        let params = || filter.params.iter().map(String::as_str);
        if query.is_empty() {
            return self.rows(
                &format!(
                    "{select} WHERE {predicate} ORDER BY s.is_exported DESC, s.qualified_name {cap}"
                ),
                params_from_iter(params()),
                |row| {
                    Ok(ScoredSymbol {
                        symbol: symbol(row)?,
                        score: 1.0,
                    })
                },
            );
        }

        let qualified = query.replace("::", ".");
        let mut results = self.rows(
            &format!(
                "{select} WHERE (s.qualified_name = ?1 OR s.qualified_name = ?2 OR s.name = ?1)
                    AND {predicate}
                 ORDER BY (s.qualified_name = ?1 OR s.qualified_name = ?2) DESC,
                          s.is_exported DESC, s.file_path {cap}"
            ),
            params_from_iter([query, &qualified].into_iter().chain(params())),
            |row| {
                Ok(ScoredSymbol {
                    symbol: symbol(row)?,
                    score: 100.0,
                })
            },
        )?;
        if results.len() == limit {
            return Ok(results);
        }

        // Preserve the order of the first pass that found each symbol; do not
        // resort by rounded score across different MATCH expressions.
        let mut seen: HashSet<_> = results.iter().map(|r| r.id.clone()).collect();
        let mut stmt = self.db.prepare(&format!(
            "SELECT s.*, bm25(symbols_fts, 10.0, 8.0, 5.0, 2.0, 1.0) AS rank
             FROM symbols_fts JOIN symbols s ON s.rowid = symbols_fts.rowid
             JOIN files f ON f.path = s.file_path
             WHERE symbols_fts MATCH ? AND {predicate}
             ORDER BY rank, s.is_exported DESC, s.qualified_name {cap}"
        ))?;
        for expr in fts_queries(query) {
            let mut rows = stmt.query(params_from_iter(
                std::iter::once(expr.as_str()).chain(params()),
            ))?;
            while let Some(row) = rows.next()? {
                let symbol = symbol(row)?;
                if seen.insert(symbol.id.clone()) {
                    let strength = (-row.get::<_, f64>("rank")?).max(0.0);
                    let score = (strength / (1.0 + strength) * 990.0).round() / 10.0;
                    results.push(ScoredSymbol { symbol, score });
                    if results.len() == limit {
                        return Ok(results);
                    }
                }
            }
        }
        Ok(results)
    }

    pub(super) fn select_edges(
        &self,
        column: &str,
        id: &str,
        kinds: &[EdgeKind],
        include_external: bool,
        limit: usize,
    ) -> Result<Vec<EdgeRecord>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let mut filter = Filter::default();
        filter.clauses.push(format!("{column} = ?"));
        filter.params.push(id.into());
        if !include_external {
            filter.clauses.push("tgt.id IS NOT NULL".into());
        }
        filter.kinds(kinds);
        self.rows(
            &format!(
                "{EDGE_SELECT} WHERE {} ORDER BY e.source_file, e.line, e.col {}",
                filter.predicate(),
                sql_limit(limit)
            ),
            params_from_iter(filter.params),
            edge,
        )
    }

    pub fn inspect_symbol(
        &self,
        selector: SymbolRef,
        options: InspectSymbolOptions,
    ) -> Result<SymbolInspection> {
        let record = self.resolve_symbol(&selector)?;
        let parent = if let Some(id) = &record.parent_id {
            self.db
                .query_row("SELECT * FROM symbols WHERE id = ?", [id], symbol)
                .optional()?
                .as_ref()
                .map(candidate)
        } else {
            None
        };
        let children = self.rows(
            "SELECT * FROM symbols WHERE parent_id = ? ORDER BY selection_line, name",
            [&record.id],
            |r| Ok(candidate(&symbol(r)?)),
        )?;
        let counts = |column: &str| -> rusqlite::Result<(usize, usize, usize, usize)> {
            self.db.query_row(
                &format!(
                    "SELECT COUNT(*) FILTER (WHERE kind = 'call'),
                            COUNT(*) FILTER (WHERE kind = 'reference'),
                            COUNT(*) FILTER (WHERE kind IN ('implements', 'extends', 'overrides')),
                            COUNT(*) FILTER (WHERE kind = 'type_ref')
                     FROM edges WHERE {column} = ?"
                ),
                [&record.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
        };
        let (callers, references, implementations, type_users) = counts("target_id")?;
        let (callees, _, supertypes, type_deps) = counts("source_id")?;
        let counts = SymbolCounts {
            callers,
            callees,
            references,
            implementations,
            supertypes,
            type_users,
            type_deps,
        };
        let preview = |column, kinds: &[EdgeKind]| {
            self.select_edges(column, &record.id, kinds, true, options.max_preview)
        };
        let inheritance = [EdgeKind::Implements, EdgeKind::Extends, EdgeKind::Overrides];
        let preview = SymbolPreview {
            callers: preview("e.target_id", &[EdgeKind::Call])?,
            callees: preview("e.source_id", &[EdgeKind::Call])?,
            implementations: preview("e.target_id", &inheritance)?,
            supertypes: preview("e.source_id", &inheritance)?,
        };
        let source = options
            .include_source
            .then(|| self.read_range(Some(&record), None, None, None, 0))
            .transpose()?;
        Ok(SymbolInspection {
            symbol: record,
            parent,
            children,
            counts,
            preview,
            source,
        })
    }
}
