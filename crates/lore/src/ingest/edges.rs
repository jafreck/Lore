use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
};

use rusqlite::{Connection, Statement, params};
use scip::types::SymbolRole;

use super::{Catalog, Definition, File, Symbol, positions::selection, spans::SpanIndex, symbols};
use crate::Result;

struct Target<'a> {
    id: Cow<'a, str>,
    name: Cow<'a, str>,
    kind: Option<&'static str>,
    external: Option<&'a str>,
    file: Option<&'a str>,
    selection: Option<(usize, usize)>,
}

impl<'a> Target<'a> {
    fn internal(sym: &'a Symbol) -> Self {
        Self {
            id: Cow::Borrowed(&sym.id),
            name: Cow::Borrowed(&sym.name),
            kind: Some(sym.kind),
            external: None,
            file: Some(&sym.file.path),
            selection: Some(sym.location.selection),
        }
    }

    fn resolve(catalog: &'a Catalog, scip: &'a str) -> Self {
        if let Some(sym) = catalog.symbols.get(scip) {
            return Self::internal(sym);
        }
        let info = catalog.infos.get(scip);
        Self {
            id: Cow::Owned(symbols::id(scip)),
            name: Cow::Owned(symbols::name(scip, info)),
            kind: info
                .filter(|s| s.kind.value() != 0)
                .map(|s| symbols::kind(scip, Some(s))),
            external: Some(scip),
            file: None,
            selection: None,
        }
    }
}

struct Writer<'db> {
    edge: Statement<'db>,
    import: Statement<'db>,
    imports: HashSet<(String, Option<String>, String)>,
}

impl Writer<'_> {
    fn insert(
        &mut self,
        kind: &str,
        source: Option<&str>,
        path: &str,
        target: &Target,
        position: (usize, usize),
        roles: i32,
    ) -> Result<()> {
        self.edge.execute(params![
            kind,
            source,
            path,
            target.id.as_ref(),
            target.name.as_ref(),
            target.external,
            position.0,
            position.1,
            roles,
        ])?;
        Ok(())
    }

    fn dependency(
        &mut self,
        from: &str,
        to: Option<&str>,
        specifier: &str,
        package: Option<&str>,
        line: usize,
    ) -> Result<()> {
        if to == Some(from) {
            return Ok(());
        }
        let key = (
            from.to_owned(),
            to.map(str::to_owned),
            package.unwrap_or(specifier).to_owned(),
        );
        if self.imports.insert(key) {
            self.import
                .execute(params![from, to, specifier, package, line])?;
        }
        Ok(())
    }

    fn relationships(&mut self, catalog: &Catalog) -> Result<()> {
        let mut pairs = Vec::new();
        let mut overrides = HashSet::new();
        let mut methods: HashMap<&str, Vec<(&str, &Symbol)>> = HashMap::new();
        for sym in catalog.ordered_symbols() {
            if sym.kind == "method"
                && let Some(i) = sym.scip.rfind('#')
            {
                let (parent, desc) = sym.scip.split_at(i + 1);
                if desc.bytes().any(|b| b.is_ascii_alphanumeric() || b == b'_') {
                    methods.entry(parent).or_default().push((desc, sym));
                }
            }
            let Some(info) = catalog.infos.get(sym.scip) else {
                continue;
            };
            for rel in &info.relationships {
                if !symbols::global(&rel.symbol) || rel.symbol == sym.scip {
                    continue;
                }
                let target = Target::resolve(catalog, &rel.symbol);
                let kind = if rel.is_implementation {
                    if sym.kind == "method" {
                        if !overrides.insert((sym.scip, rel.symbol.as_str())) {
                            continue;
                        }
                        "overrides"
                    } else {
                        pairs.push((sym.scip, rel.symbol.as_str()));
                        if target.kind == Some("class") {
                            "extends"
                        } else {
                            "implements"
                        }
                    }
                } else if rel.is_type_definition {
                    "type_ref"
                } else {
                    continue;
                };
                let position = sym.location.selection;
                self.insert(kind, Some(&sym.id), &sym.file.path, &target, position, 0)?;
                if let Some(to) = target.file {
                    self.dependency(&sym.file.path, Some(to), to, None, position.0)?;
                }
            }
        }
        // Infer virtual dispatch only when both types declare the same method
        // descriptor (including overload disambiguators).
        for (concrete, interface) in pairs {
            let (Some(implementations), Some(declarations)) =
                (methods.get(concrete), methods.get(interface))
            else {
                continue;
            };
            let by_desc: HashMap<_, _> = implementations.iter().copied().collect();
            for &(desc, declaration) in declarations {
                let Some(implementation) = by_desc.get(desc) else {
                    continue;
                };
                if overrides.insert((implementation.scip, declaration.scip)) {
                    self.insert(
                        "overrides",
                        Some(&implementation.id),
                        &implementation.file.path,
                        &Target::internal(declaration),
                        implementation.location.selection,
                        0,
                    )?;
                }
            }
        }
        Ok(())
    }

    fn occurrences(&mut self, catalog: &Catalog, files: &[File]) -> Result<()> {
        let mut by_file = HashMap::<&str, Vec<_>>::new();
        for sym in catalog.symbols.values() {
            by_file.entry(&sym.file.path).or_default().push((
                sym.location.start.0,
                sym.location.end.0,
                sym.id.as_str(),
            ));
        }
        for file in files {
            if file.lines == 0 {
                continue;
            }
            let path = file.path.as_str();
            let spans = SpanIndex::new(by_file.remove(path).unwrap_or_default());
            let mut seen = HashSet::new();
            for occ in &file.occurrences {
                if occ.symbol_roles & SymbolRole::Definition as i32 != 0 {
                    continue;
                }
                let (line, col) = selection(occ);
                let position = (
                    (line.max(0) as usize + 1).min(file.lines),
                    col.max(0) as usize + 1,
                );
                let import = occ.symbol_roles & SymbolRole::Import as i32 != 0;
                let scip = occ.symbol.as_str();
                let target = Target::resolve(catalog, scip);
                let source = if import { None } else { spans.find(position.0) };
                let kind = symbols::edge_kind(scip, occ.syntax_kind.value(), target.kind, import);
                if source == Some(target.id.as_ref()) {
                    // Keep recursion, but not references to a declaration at its own token.
                    let declaration =
                        target.file == Some(path) && target.selection == Some(position);
                    if kind != "call" || declaration {
                        continue;
                    }
                }
                if !seen.insert((kind, source, scip, position)) {
                    continue;
                }
                self.insert(kind, source, path, &target, position, occ.symbol_roles)?;
                if let Some(to) = target.file {
                    self.dependency(path, Some(to), to, None, position.0)?;
                } else if import {
                    if let Some(&to) = catalog.modules.get(scip) {
                        self.dependency(path, Some(to), to, None, position.0)?;
                    } else {
                        let package = symbols::package(scip);
                        self.dependency(
                            path,
                            None,
                            package.unwrap_or(&target.name),
                            package,
                            position.0,
                        )?;
                    }
                }
            }
        }
        Ok(())
    }
}

pub(super) fn write(
    db: &Connection,
    catalog: &Catalog,
    files: &[File],
    forwards: Vec<Definition>,
) -> Result<()> {
    let mut writer = Writer {
        edge: db.prepare(
            "INSERT INTO edges (
                kind, source_id, source_file, target_id, target_name, target_scip_id, line, col, roles
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )?,
        import: db.prepare(
            "INSERT INTO file_imports (source_file, target_file, raw_specifier, external_package, line)
             VALUES (?, ?, ?, ?, ?)"
        )?,
        imports: HashSet::new(),
    };
    writer.relationships(catalog)?;
    for def in forwards {
        if let Some(target) = catalog.symbols.get(def.occ.symbol.as_str()) {
            let (line, col) = selection(def.occ);
            writer.insert(
                "reference",
                None,
                &files[def.file].path,
                &Target::internal(target),
                (line.max(0) as usize + 1, col.max(0) as usize + 1),
                def.occ.symbol_roles,
            )?;
        }
    }
    writer.occurrences(catalog, files)
}
