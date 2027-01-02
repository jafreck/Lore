use std::{
    collections::{HashMap, hash_map::Entry},
    path::{Component, Path, PathBuf},
};

use rusqlite::{Connection, OptionalExtension};
use scip::types::{Document, Occurrence, SymbolInformation};
use url::Url;

use super::{File, Infos, positions, symbols, utf16_cmp};
use crate::{IndexOptions, Result, ScipInput};

fn canonical(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| {
        // Embedded documents need not exist in this checkout.
        let mut resolved = PathBuf::new();
        for part in path.components() {
            match part {
                Component::CurDir => {}
                Component::ParentDir => {
                    resolved.pop();
                }
                _ => resolved.push(part),
            }
        }
        resolved
    })
}

fn project_root(root: &Path, fallback: &Path, metadata: &str) -> PathBuf {
    let mut fallback = canonical(fallback);
    if !fallback.starts_with(root) {
        fallback = root.to_owned();
    }
    if metadata.trim().is_empty() {
        return fallback;
    }
    let path = if metadata.starts_with("file://") {
        let Ok(mut url) = Url::parse(metadata) else {
            return fallback;
        };
        // Decode even a foreign host's path for basename-based relocation.
        let _ = url.set_host(None);
        url.to_file_path()
            .unwrap_or_else(|_| PathBuf::from(url.path()))
    } else {
        PathBuf::from(metadata.replace('\\', "/"))
    };
    let decoded = path.to_string_lossy();
    let windows_absolute = decoded.as_bytes().get(1..3) == Some(b":/");
    if !windows_absolute || cfg!(windows) {
        let local = canonical(&fallback.join(&path));
        if local.starts_with(root) {
            return local;
        }
    }
    // A precomputed index may have been produced on another OS or another checkout.
    let parts: Vec<_> = decoded
        .split(['/', '\\'])
        .filter(|s| !s.is_empty())
        .collect();
    if let Some(name) = root.file_name()
        && let Some(i) = parts.iter().rposition(|part| name == *part)
    {
        let candidate = canonical(&root.join(parts[i + 1..].join("/")));
        if candidate.starts_with(root) {
            return candidate;
        }
    }
    if let Some(leaf) = parts.last() {
        let child = root.join(leaf);
        if child.exists() {
            let candidate = canonical(&child);
            if candidate.starts_with(root) {
                return candidate;
            }
        }
    }
    fallback
}

fn relative(root: &Path, project: &Path, path: &str) -> Option<String> {
    let portable = path.replace('\\', "/");
    let portable = portable.trim_start_matches("./");
    if portable.is_empty()
        || portable.starts_with('/')
        || portable.ends_with('/')
        || portable.as_bytes().get(1..3) == Some(b":/")
        || portable.split('/').any(|part| matches!(part, "." | ".."))
    {
        return None;
    }
    let absolute = project.join(portable);
    if !absolute.starts_with(project) {
        return None;
    }
    let canonical = canonical(&absolute);
    let rel = canonical.strip_prefix(root).ok()?.to_str()?;
    (!rel.is_empty()).then(|| rel.replace('\\', "/"))
}

fn record_info(infos: &mut Infos, info: SymbolInformation) {
    if !symbols::global(&info.symbol) {
        return;
    }
    let prev = match infos.entry(info.symbol.clone()) {
        Entry::Vacant(entry) => {
            entry.insert(info);
            return;
        }
        Entry::Occupied(entry) => entry.into_mut(),
    };
    if prev.display_name.is_empty() {
        prev.display_name = info.display_name;
    }
    if prev.kind.value() == 0 {
        prev.kind = info.kind;
    }
    if prev.enclosing_symbol.is_empty() {
        prev.enclosing_symbol = info.enclosing_symbol;
    }
    if info.documentation.len() > prev.documentation.len() {
        prev.documentation = info.documentation;
    }
    let mut by_target = HashMap::new();
    for rel in std::mem::take(&mut prev.relationships)
        .into_iter()
        .chain(info.relationships)
    {
        if rel.symbol.is_empty() {
            continue;
        }
        match by_target.entry(rel.symbol.clone()) {
            Entry::Vacant(entry) => {
                entry.insert(prev.relationships.len());
                prev.relationships.push(rel);
            }
            Entry::Occupied(entry) => {
                let old = &mut prev.relationships[*entry.get()];
                old.is_implementation |= rel.is_implementation;
                old.is_type_definition |= rel.is_type_definition;
                old.is_reference |= rel.is_reference;
                old.is_definition |= rel.is_definition;
            }
        }
    }
}

#[derive(Default)]
struct Group {
    docs: Vec<Document>,
    unit_id: Option<String>,
}

fn union(docs: Vec<Document>) -> Document {
    let mut iter = docs.into_iter();
    let mut doc = iter.next().unwrap();
    if iter.len() == 0 {
        return doc;
    }
    let mut seen = HashMap::new();
    let mut merged = Vec::<Occurrence>::new();
    for other in iter {
        if doc.language.is_empty() {
            doc.language = other.language;
        }
        if doc.text.is_empty() {
            doc.text = other.text;
        }
        doc.symbols.extend(other.symbols);
        doc.occurrences.extend(other.occurrences);
    }
    for occ in doc.occurrences {
        let key = (occ.symbol.clone(), occ.range.clone(), occ.symbol_roles);
        match seen.entry(key) {
            Entry::Vacant(entry) => {
                entry.insert(merged.len());
                merged.push(occ);
            }
            Entry::Occupied(entry) => {
                let old = &mut merged[*entry.get()];
                if occ.enclosing_range.len() > old.enclosing_range.len() {
                    *old = occ;
                }
            }
        }
    }
    doc.occurrences = merged;
    doc
}

pub(super) fn prepare(
    db: &Connection,
    root: &Path,
    indexes: Vec<ScipInput>,
    options: &IndexOptions,
    infos: &mut Infos,
) -> Result<Vec<File>> {
    let mut groups = HashMap::<String, Group>::new();
    for input in indexes {
        let index = input.index;
        for info in index.external_symbols {
            record_info(infos, info);
        }
        let project = project_root(root, &input.root, &index.metadata.project_root);
        for mut doc in index.documents {
            options.check_cancelled()?;
            let Some(path) = relative(root, &project, &doc.relative_path) else {
                continue;
            };
            doc.occurrences.retain_mut(|occ| {
                positions::resolve_typed(occ);
                symbols::global(&occ.symbol)
            });
            let group = groups.entry(path).or_default();
            if group.unit_id.is_none() {
                group.unit_id.clone_from(&input.unit_id);
            }
            group.docs.push(doc);
        }
    }
    let mut groups: Vec<_> = groups.into_iter().collect();
    groups.sort_unstable_by(|a, b| utf16_cmp(&a.0, &b.0));
    let mut select = db.prepare("SELECT language, line_count FROM files WHERE path = ?")?;
    let mut source = db.prepare("SELECT source FROM files WHERE path = ?")?;
    let mut mark = db.prepare("UPDATE files SET scip_indexed = 1 WHERE path = ?")?;
    let mut files = Vec::with_capacity(groups.len());
    for (path, group) in groups {
        options.check_cancelled()?;
        let mut doc = union(group.docs);
        let read = |row: &rusqlite::Row| Ok((row.get::<_, String>(0)?, row.get::<_, usize>(1)?));
        let (language, lines) = if let Some(row) = select.query_row([&path], read).optional()? {
            row
        } else {
            if doc.text.is_empty()
                || !crate::ensure_file(
                    db,
                    root,
                    &path,
                    options,
                    &doc.language,
                    &doc.text,
                    group.unit_id.as_deref(),
                )?
            {
                continue;
            }
            select.query_row([&path], read)?
        };
        mark.execute([&path])?;
        if !doc.occurrences.is_empty()
            && let Some(encoding) =
                positions::encoding(doc.position_encoding.enum_value_or_default(), &language)
        {
            let text: String = source.query_row([&path], |r| r.get(0))?;
            positions::Source::new(&text).normalize(&mut doc.occurrences, encoding);
        }
        for info in doc.symbols {
            record_info(infos, info);
        }
        files.push(File {
            path,
            language,
            lines,
            occurrences: doc.occurrences,
        });
    }
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relocated_indexes_keep_subdirectories_and_reject_traversal() {
        let root = std::env::current_dir().unwrap().canonicalize().unwrap();
        let uri = format!(
            "file:///D:/ci/{}/pkg%20a",
            root.file_name().unwrap().to_str().unwrap()
        );
        let project = project_root(&root, &root, &uri);
        assert_eq!(
            relative(&root, &project, ".\\src//file.h").as_deref(),
            Some("pkg a/src/file.h")
        );
        for path in ["../file.h", "a/./b", "/pkg/x", "C:\\foo", ""] {
            assert_eq!(relative(&root, &project, path), None);
        }
    }

    #[test]
    fn union_prefers_more_complete_enclosures_and_combines_relationship_flags() {
        let mut doc = Document::default();
        doc.occurrences.push(Occurrence {
            symbol: "f().".into(),
            range: vec![0, 0, 1],
            ..Default::default()
        });
        let mut other = doc.clone();
        other.occurrences[0].enclosing_range = vec![0, 0, 2, 1];
        let result = union(vec![doc, other]);
        assert_eq!(result.occurrences.len(), 1);
        assert_eq!(result.occurrences[0].enclosing_range, [0, 0, 2, 1]);

        let mut infos = Infos::new();
        let mut info = SymbolInformation {
            symbol: "x#".into(),
            ..Default::default()
        };
        info.relationships.push(scip::types::Relationship {
            symbol: "y#".into(),
            is_reference: true,
            ..Default::default()
        });
        record_info(&mut infos, info.clone());
        info.relationships[0].is_reference = false;
        info.relationships[0].is_implementation = true;
        record_info(&mut infos, info);
        let rels = &infos["x#"].relationships;
        assert_eq!(rels.len(), 1);
        assert!(rels[0].is_reference && rels[0].is_implementation);
    }
}
