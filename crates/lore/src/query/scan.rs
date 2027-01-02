use std::ops::ControlFlow;

use rusqlite::{Row, params_from_iter};
use serde::Deserialize;

use super::selector::{EDGE_SELECT, edge, symbol};
use crate::{EdgeKind, EdgeRecord, Error, Result, Snapshot, SymbolId, SymbolKind, SymbolRecord};

/// Definition filters. Empty `kinds` selects every kind.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SymbolFilter {
    pub language: Option<String>,
    pub unit: Option<String>,
    pub path_prefix: Option<String>,
    pub kinds: Vec<SymbolKind>,
    pub exported_only: bool,
}

/// Stored SCIP edge filters. File filters apply to the source. By default,
/// include every kind and both resolved and unresolved targets.
#[derive(Clone, Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct EdgeFilter {
    pub language: Option<String>,
    pub unit: Option<String>,
    pub path_prefix: Option<String>,
    pub kinds: Vec<EdgeKind>,
    pub source: Option<SymbolId>,
    pub target: Option<SymbolId>,
    pub include_external: bool,
}

impl Default for EdgeFilter {
    fn default() -> Self {
        Self {
            language: None,
            unit: None,
            path_prefix: None,
            kinds: Vec::new(),
            source: None,
            target: None,
            include_external: true,
        }
    }
}

impl Snapshot {
    /// One slot per input ID, including duplicates. Missing definitions yield `None`.
    pub fn symbols_by_id(&self, ids: &[SymbolId]) -> Result<Vec<Option<SymbolRecord>>> {
        // A single array parameter avoids SQLite's bind limit. The left join keeps
        // every position, including missing entries, without cloning full records.
        let mut statement = self.db.prepare(
            "SELECT s.* FROM json_each(?1) ids LEFT JOIN symbols s ON s.id = ids.value
             ORDER BY ids.key",
        )?;
        let mut records = Vec::with_capacity(ids.len());
        for chunk in ids.chunks(1024) {
            let mut rows = statement.query([serde_json::to_string(chunk)?])?;
            while let Some(row) = rows.next()? {
                records.push(
                    if matches!(row.get_ref("id")?, rusqlite::types::ValueRef::Null) {
                        None
                    } else {
                        Some(symbol(row)?)
                    },
                );
            }
        }
        Ok(records)
    }

    /// Stream owned batches in file, selection position, then symbol ID order.
    /// Return `Ok(ControlFlow::Break(()))` to stop early or `Err` to abort.
    pub fn scan_symbols(
        &self,
        options: SymbolFilter,
        batch_size: usize,
        visit: impl FnMut(Vec<SymbolRecord>) -> Result<ControlFlow<()>>,
    ) -> Result<()> {
        let mut filter = self.file_filter(
            options.language.as_deref(),
            options.unit.as_deref(),
            options.path_prefix.as_deref(),
            "f",
            "s.file_path",
        )?;
        filter.one_of("s.kind", &options.kinds);
        if options.exported_only {
            filter.clauses.push("s.is_exported = 1".into());
        }
        self.scan(
            &format!(
                "SELECT s.* FROM symbols s JOIN files f ON f.path = s.file_path WHERE {}
                 ORDER BY s.file_path, s.selection_line, s.selection_col, s.id",
                filter.predicate()
            ),
            filter.params,
            symbol,
            batch_size,
            visit,
        )
    }

    /// Stream persisted `edges` in source file, line, column, then edge ID
    /// order. File imports are separate; see [`Self::list_file_imports`].
    pub fn scan_edges(
        &self,
        options: EdgeFilter,
        batch_size: usize,
        visit: impl FnMut(Vec<EdgeRecord>) -> Result<ControlFlow<()>>,
    ) -> Result<()> {
        let mut filter = self.file_filter(
            options.language.as_deref(),
            options.unit.as_deref(),
            options.path_prefix.as_deref(),
            "f",
            "e.source_file",
        )?;
        filter.kinds(&options.kinds);
        filter.one_of("e.source_id", options.source.as_slice());
        filter.one_of("e.target_id", options.target.as_slice());
        if !options.include_external {
            filter.clauses.push("tgt.id IS NOT NULL".into());
        }
        self.scan(
            &format!(
                "{EDGE_SELECT} JOIN files f ON f.path = e.source_file WHERE {}
                 ORDER BY e.source_file, e.line, e.col, e.id",
                filter.predicate()
            ),
            filter.params,
            edge,
            batch_size,
            visit,
        )
    }

    fn scan<T>(
        &self,
        sql: &str,
        params: Vec<String>,
        decode: fn(&Row<'_>) -> rusqlite::Result<T>,
        batch_size: usize,
        mut visit: impl FnMut(Vec<T>) -> Result<ControlFlow<()>>,
    ) -> Result<()> {
        if batch_size == 0 {
            return Err(Error::Invalid("batch_size must be positive".into()));
        }
        self.check_cancelled()?;
        let mut statement = self.db.prepare(sql)?;
        let mut rows = statement.query(params_from_iter(params))?;
        let mut batch = Vec::new();
        while let Some(row) = rows.next()? {
            batch.push(decode(row)?);
            if batch.len() == batch_size {
                self.check_cancelled()?;
                let flow = visit(std::mem::take(&mut batch))?;
                self.check_cancelled()?;
                if flow.is_break() {
                    return Ok(());
                }
            }
        }
        if !batch.is_empty() {
            self.check_cancelled()?;
            let _ = visit(batch)?;
        }
        self.check_cancelled()
    }
}
