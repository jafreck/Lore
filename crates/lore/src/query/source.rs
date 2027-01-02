use rusqlite::OptionalExtension;

use super::selector::{candidate, missing_file};
use super::{SourceOptions, SourceResult};
use crate::{Result, Snapshot, SymbolRecord, Target};

pub(super) struct FileSource {
    path: String,
    language: String,
    lines: Vec<String>,
    total_lines: usize,
}

impl FileSource {
    fn bounds(&self, start: Option<usize>, end: Option<usize>, context: usize) -> (usize, usize) {
        if self.total_lines == 0 {
            return (1, 0);
        }
        let start = start.unwrap_or(1).clamp(1, self.total_lines);
        let end = end
            .unwrap_or_else(|| start.saturating_add(99))
            .clamp(start, self.total_lines);
        (
            start.saturating_sub(context).max(1),
            end.saturating_add(context).min(self.total_lines),
        )
    }

    fn content(&self, start: usize, end: usize) -> String {
        self.lines[(start - 1).min(self.lines.len())..end.min(self.lines.len())].join("\n")
    }

    pub fn snippet(&self, symbol: &SymbolRecord, max_lines: Option<usize>) -> String {
        let end = max_lines.map_or(symbol.end_line, |n| {
            symbol.end_line.min(symbol.start_line.saturating_add(n - 1))
        });
        let (start, end) = self.bounds(Some(symbol.start_line), Some(end), 0);
        self.content(start, end)
    }
}

impl Snapshot {
    pub(super) fn file_source(&self, path: &str) -> Result<FileSource> {
        self.db
            .query_row(
                "SELECT path, language, source, line_count FROM files WHERE path = ?",
                [self.query_path(path)?],
                |row| {
                    let source: String = row.get(2)?;
                    let lines: Vec<_> = source.lines().map(str::to_owned).collect();
                    let count: usize = row.get(3)?;
                    let total_lines = if count == 0 || source.is_empty() {
                        lines.len()
                    } else {
                        count
                    };
                    Ok(FileSource {
                        path: row.get(0)?,
                        language: row.get(1)?,
                        lines,
                        total_lines,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| missing_file(path))
    }

    /// Read a persisted, inclusive, 1-based line range. With no end line, file
    /// requests return up to 100 lines and symbol requests end at the definition.
    pub fn source(&self, options: SourceOptions) -> Result<SourceResult> {
        let range = |path: &str, symbol: Option<&SymbolRecord>| {
            self.read_range(
                path,
                symbol,
                options.start_line,
                options.end_line,
                options.context_lines,
            )
        };
        match options.target {
            Target::Symbol(selector) => {
                let record = self.resolve_symbol(selector)?;
                range(&record.file_path, Some(&record))
            }
            Target::File(path) => range(&path, None),
        }
    }

    pub(super) fn read_range(
        &self,
        path: &str,
        symbol: Option<&SymbolRecord>,
        start: Option<usize>,
        end: Option<usize>,
        context: usize,
    ) -> Result<SourceResult> {
        let file = self.file_source(path)?;
        let (start_line, end_line) = file.bounds(
            start.or_else(|| symbol.map(|s| s.start_line)),
            end.or_else(|| symbol.map(|s| s.end_line)),
            context,
        );
        Ok(SourceResult {
            content: file.content(start_line, end_line),
            path: file.path,
            language: file.language,
            start_line,
            end_line,
            total_lines: file.total_lines,
            symbol: symbol.map(candidate),
        })
    }
}
