//! Merge SCIP documents, select canonical definitions, then emit the graph.
//! The database already holds source snapshots. Keep at most one loaded here
//! while normalizing positions or recovering missing enclosing ranges.

use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet, hash_map::Entry},
    path::Path,
};

use rusqlite::{Connection, params};
use scip::types::{Occurrence, SymbolInformation, SymbolRole};

use crate::{IndexOptions, Result, ScipInput};
use positions::{Location, Source, selection};

macro_rules! re {
    ($pattern:literal) => {{
        static REGEX: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($pattern).unwrap());
        &*REGEX
    }};
}

mod documents;
mod edges;
mod positions;
mod spans;
mod symbols;
#[cfg(test)]
mod tests;

type Infos = HashMap<String, SymbolInformation>;

struct File {
    path: String,
    language: String,
    lines: usize,
    occurrences: Vec<Occurrence>,
}

struct Symbol<'a> {
    scip: &'a str,
    id: String,
    file: &'a File,
    name: String,
    kind: &'static str,
    location: Location,
    signature: Option<String>,
    declaration: String,
    explicit_export: bool,
}

struct Catalog<'a> {
    infos: &'a Infos,
    symbols: HashMap<&'a str, Symbol<'a>>,
    ordered: Vec<&'a str>,
    modules: HashMap<&'a str, &'a str>,
}

// Preserve the reference implementation's string ordering for supplementary code points.
fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

struct Definition<'a> {
    file: usize,
    occ: &'a Occurrence,
}

impl Definition<'_> {
    fn forward(&self) -> bool {
        self.occ.symbol_roles & SymbolRole::ForwardDefinition as i32 != 0
    }

    fn rank(&self, files: &[File]) -> (bool, u8, usize, (i32, i32)) {
        // Files have already been sorted by repository-relative path.
        (
            self.forward(),
            symbols::priority(&files[self.file].path),
            self.file,
            selection(self.occ),
        )
    }
}

fn definitions(files: &[File]) -> (Vec<Vec<&Occurrence>>, Vec<Definition<'_>>) {
    let mut canonical = HashMap::new();
    let mut forwards = vec![];
    for (file, doc) in files.iter().enumerate() {
        for occ in &doc.occurrences {
            if occ.symbol_roles & SymbolRole::Definition as i32 == 0 {
                continue;
            }
            let candidate = Definition { file, occ };
            let discarded = match canonical.entry(occ.symbol.as_str()) {
                Entry::Vacant(entry) => {
                    entry.insert(candidate);
                    continue;
                }
                Entry::Occupied(mut entry) if candidate.rank(files) < entry.get().rank(files) => {
                    entry.insert(candidate)
                }
                Entry::Occupied(_) => candidate,
            };
            if discarded.forward() {
                forwards.push(discarded);
            }
        }
    }
    let mut by_file = vec![vec![]; files.len()];
    for def in canonical.into_values() {
        by_file[def.file].push(def.occ);
    }
    (by_file, forwards)
}

impl<'a> Catalog<'a> {
    fn build(
        db: &Connection,
        files: &'a [File],
        infos: &'a Infos,
        definitions: Vec<Vec<&'a Occurrence>>,
    ) -> Result<Self> {
        let mut symbols = HashMap::new();
        let mut modules = HashMap::new();
        let mut select = db.prepare("SELECT source FROM files WHERE path = ?")?;
        for (file, defs) in files.iter().zip(definitions) {
            let mut defs = defs
                .into_iter()
                .filter_map(|occ| {
                    let scip = occ.symbol.as_str();
                    let info = infos.get(scip);
                    let kind = symbols::kind(scip, info);
                    if kind == "module" {
                        modules.insert(scip, file.path.as_str());
                    } else if kind != "parameter" && file.lines > 0 {
                        return Some((occ, info, kind));
                    }
                    None
                })
                .peekable();
            if defs.peek().is_none() {
                continue;
            }
            let text: String = select.query_row([&file.path], |row| row.get(0))?;
            let src = Source::new(&text);
            let exports = symbols::exports(&file.language, &text);
            for (occ, info, kind) in defs {
                let scip = occ.symbol.as_str();
                let name = symbols::name(scip, info);
                let signature = info
                    .and_then(|i| i.documentation.first())
                    .and_then(|d| symbols::signature(d));
                let location = Location::new(&src, occ, &file.language, kind, file.lines);
                let line = src
                    .line(location.selection.0 - 1)
                    .filter(|line| !line.trim().is_empty())
                    .or_else(|| src.line(location.start.0 - 1))
                    .unwrap_or_default();
                let declaration = format!(
                    "{}\n{}",
                    line.trim(),
                    signature.as_deref().unwrap_or_default()
                );
                let explicit_export = if file.language == "python" && exports.is_empty() {
                    !name.starts_with('_')
                } else {
                    exports.contains(name.as_str())
                };
                symbols.insert(
                    scip,
                    Symbol {
                        scip,
                        id: symbols::id(scip),
                        file,
                        name,
                        kind,
                        location,
                        signature,
                        declaration,
                        explicit_export,
                    },
                );
            }
        }
        let mut ordered: Vec<_> = symbols.keys().copied().collect();
        ordered.sort_unstable_by(|a, b| utf16_cmp(a, b));
        Ok(Self {
            infos,
            symbols,
            ordered,
            modules,
        })
    }

    fn ordered_symbols(&self) -> impl Iterator<Item = &Symbol<'a>> {
        self.ordered.iter().map(|key| &self.symbols[key])
    }

    fn parent(&self, scip: &str) -> Option<&Symbol<'a>> {
        if let Some(info) = self.infos.get(scip)
            && info.enclosing_symbol != scip
            && let Some(direct) = self.symbols.get(info.enclosing_symbol.as_str())
        {
            return Some(direct);
        }
        let mut ancestor = scip;
        while let Some(next) = symbols::parent(ancestor) {
            if let Some(hit) = self.symbols.get(next) {
                return Some(hit);
            }
            ancestor = next;
        }
        None
    }

    fn write_symbols(&self, db: &Connection) -> Result<()> {
        let mut insert = db.prepare(
            "INSERT OR REPLACE INTO symbols (
                id, scip_id, file_path, name, qualified_name, tokens, kind, parent_id,
                start_line, start_col, end_line, end_col, selection_line, selection_col,
                signature, documentation, is_exported
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )?;
        let parents: HashMap<_, _> = self
            .ordered_symbols()
            .filter_map(|sym| Some((sym.scip, self.parent(sym.scip)?)))
            .collect();
        for sym in self.ordered_symbols() {
            let parent = parents.get(sym.scip);
            let mut parts = vec![sym.name.as_str()];
            let mut seen = HashSet::from([sym.scip]);
            let mut next = parent;
            while let Some(ancestor) = next {
                if !seen.insert(ancestor.scip) {
                    break;
                }
                parts.push(&ancestor.name);
                next = parents.get(ancestor.scip);
            }
            parts.reverse();
            let qualified = parts.join(".");
            let tokens = crate::tokens(&format!("{} {}", sym.name, qualified));
            let documentation = self
                .infos
                .get(sym.scip)
                .and_then(|s| s.documentation.get(1..))
                .map(|docs| docs.join("\n").trim().to_owned())
                .filter(|s| !s.is_empty());
            let exported = symbols::exported(
                &sym.file.language,
                &sym.file.path,
                &sym.name,
                sym.kind,
                parent.is_some(),
                &sym.declaration,
                sym.explicit_export,
            );
            let loc = &sym.location;
            insert.execute(params![
                sym.id,
                sym.scip,
                sym.file.path,
                sym.name,
                qualified,
                tokens,
                sym.kind,
                parent.map(|p| &p.id),
                loc.start.0,
                loc.start.1,
                loc.end.0,
                loc.end.1,
                loc.selection.0,
                loc.selection.1,
                sym.signature,
                documentation,
                exported,
            ])?;
        }
        Ok(())
    }
}

pub(crate) fn ingest(
    db: &Connection,
    root: &Path,
    indexes: Vec<ScipInput>,
    options: &IndexOptions,
) -> Result<()> {
    if indexes.is_empty() {
        return Ok(());
    }
    let mut infos = Infos::new();
    let files = documents::prepare(db, root, indexes, options, &mut infos)?;
    let (defs, forwards) = definitions(&files);
    options.check_cancelled()?;
    let catalog = Catalog::build(db, &files, &infos, defs)?;
    options.check_cancelled()?;
    catalog.write_symbols(db)?;
    options.check_cancelled()?;
    edges::write(db, &catalog, &files, forwards)
}
