mod units;

use crate::{Error, IndexOptions, Result, UnitRecord, digest};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use rusqlite::{Connection, params};
use std::{collections::HashMap, fs, path::Path, time::UNIX_EPOCH};

const LANGUAGES: &[(&str, &str, &[&str])] = &[
    ("bash", "bash", &["sh", "bash", "zsh"]),
    ("c", "c-family", &["c", "h"]),
    (
        "cpp",
        "c-family",
        &[
            "cpp", "cc", "cxx", "c++", "C", "h", "hpp", "hh", "hxx", "h++", "inl", "ipp",
        ],
    ),
    ("csharp", "dotnet", &["cs"]),
    ("dart", "dart", &["dart"]),
    ("elixir", "elixir", &["ex", "exs"]),
    ("elm", "elm", &["elm"]),
    ("go", "go", &["go"]),
    ("haskell", "haskell", &["hs"]),
    ("java", "jvm", &["java"]),
    ("javascript", "js-ts", &["js", "jsx", "mjs", "cjs"]),
    ("julia", "julia", &["jl"]),
    ("kotlin", "jvm", &["kt", "kts"]),
    ("lua", "lua", &["lua"]),
    ("objc", "c-family", &["m", "mm", "h"]),
    ("ocaml", "ocaml", &["ml", "mli"]),
    ("php", "php", &["php"]),
    ("python", "python", &["py"]),
    ("ruby", "ruby", &["rb"]),
    ("rust", "rust", &["rs"]),
    ("scala", "jvm", &["scala", "sc"]),
    ("swift", "swift", &["swift"]),
    ("typescript", "js-ts", &["ts", "tsx", "mts", "cts"]),
    ("zig", "zig", &["zig"]),
];

pub(crate) fn resolve_language(scip: &str, path: &str, allowed: &[String]) -> Option<&'static str> {
    let permits = |id: &str| allowed.is_empty() || allowed.iter().any(|s| s == id);
    let normalized = scip.trim().to_ascii_lowercase();
    let id = match normalized.as_str() {
        "c++" | "cxx" => "cpp",
        "c#" | "cs" => "csharp",
        "ts" | "tsx" | "typescriptreact" => "typescript",
        "js" | "jsx" | "javascriptreact" => "javascript",
        "py" => "python",
        "rs" => "rust",
        "rb" => "ruby",
        "kt" => "kotlin",
        "golang" => "go",
        "objective-c" | "objective-c++" => "objc",
        "shell" | "sh" => "bash",
        other => other,
    };
    if !id.is_empty()
        && permits(id)
        && let Some(&(name, _, _)) = LANGUAGES.iter().find(|l| l.0 == id)
    {
        return Some(name);
    }
    let (_, ext) = path.rsplit_once('.')?;
    let exact = LANGUAGES.iter().any(|l| l.2.contains(&ext));
    LANGUAGES
        .iter()
        .find(|(name, _, exts)| {
            permits(name)
                && exts.iter().any(|e| {
                    if exact {
                        *e == ext
                    } else {
                        e.eq_ignore_ascii_case(ext)
                    }
                })
        })
        .map(|l| l.0)
}

fn ignored_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | ".lore"
            | "node_modules"
            | ".hg"
            | ".svn"
            | "__pycache__"
            | ".venv"
            | "venv"
            | ".mypy_cache"
            | ".pytest_cache"
            | ".next"
            | ".nuxt"
            | ".turbo"
            | "coverage"
    )
}

fn patterns<'a>(dir: &Path, lines: impl Iterator<Item = &'a str>) -> Result<Gitignore> {
    let mut builder = GitignoreBuilder::new(dir);
    for line in lines {
        builder
            .add_line(None, line.trim())
            .map_err(|e| Error::Invalid(e.to_string()))?;
    }
    builder.build().map_err(|e| Error::Invalid(e.to_string()))
}

struct Rules {
    include: Gitignore,
    excludes: Vec<Gitignore>,
}

impl Rules {
    fn new(root: &Path, options: &IndexOptions) -> Result<Self> {
        let includes = options
            .include
            .iter()
            .map(|p| {
                let p = p.trim().strip_prefix("./").unwrap_or(p.trim());
                if p.ends_with('/') && !p.starts_with('/') {
                    format!("/{p}")
                } else {
                    p.to_owned()
                }
            })
            .collect::<Vec<_>>();
        Ok(Self {
            include: patterns(root, includes.iter().map(String::as_str))?,
            excludes: vec![patterns(root, options.exclude.iter().map(String::as_str))?],
        })
    }

    fn enter(&mut self, dir: &Path, options: &IndexOptions) -> Result<()> {
        let file = dir.join(".gitignore");
        if options.respect_gitignore && file.is_file() && !file.is_symlink() {
            self.excludes
                .push(patterns(dir, fs::read_to_string(file)?.lines())?);
        }
        Ok(())
    }

    fn allows(&self, path: &Path, dir: bool) -> bool {
        if dir
            && path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(ignored_dir)
        {
            return false;
        }
        if self
            .excludes
            .iter()
            .rev()
            .map(|g| g.matched(path, dir))
            .find(|m| !m.is_none())
            .is_some_and(|m| m.is_ignore())
        {
            return false;
        }
        dir || self.include.is_empty()
            || self
                .include
                .matched_path_or_any_parents(path, false)
                .is_ignore()
    }
}

pub(crate) struct File {
    path: String,
    language: &'static str,
    unit_id: String,
}

pub(crate) struct Workspace {
    pub units: Vec<UnitRecord>,
    pub files: Vec<File>,
}

pub(crate) fn discover(root: &Path, options: &IndexOptions) -> Result<Workspace> {
    let mut rules = Rules::new(root, options)?;
    let mut files = Vec::new();
    walk(root, root, &mut rules, options, &mut files)?;
    files.sort_by(|a, b| a.path.encode_utf16().cmp(b.path.encode_utf16()));
    let mut units = HashMap::new();
    let mut owners = HashMap::new();
    for file in &mut files {
        let ecosystem = LANGUAGES.iter().find(|l| l.0 == file.language).unwrap().1;
        let dir = Path::new(&file.path).parent().unwrap();
        let id = owners.entry((dir, ecosystem)).or_insert_with(|| {
            let (root_path, manifest) = units::owner(root, dir, ecosystem);
            let id = format!("{ecosystem}:{root_path}");
            units.entry(id.clone()).or_insert_with(|| UnitRecord {
                id: id.clone(),
                root_path,
                ecosystem: ecosystem.into(),
                manifest_hash: manifest
                    .as_ref()
                    .and_then(|p| fs::read(root.join(p)).ok())
                    .map(|bytes| digest(&bytes)),
                manifest_path: manifest,
                indexer: None,
                status: crate::UnitStatus::Unindexed,
                error: None,
                languages: vec![],
            });
            id
        });
        file.unit_id.clone_from(id);
        let unit = units.get_mut(id).unwrap();
        if !unit.languages.iter().any(|l| l == file.language) {
            unit.languages.push(file.language.into());
            unit.languages.sort();
        }
    }
    let mut units = units.into_values().collect::<Vec<_>>();
    units.sort_by(|a, b| {
        crate::path_order(&a.root_path, &b.root_path)
            .then_with(|| crate::path_order(&a.ecosystem, &b.ecosystem))
    });
    Ok(Workspace { units, files })
}

fn walk(
    root: &Path,
    dir: &Path,
    rules: &mut Rules,
    options: &IndexOptions,
    files: &mut Vec<File>,
) -> Result<()> {
    options.check_cancelled()?;
    let inherited = rules.excludes.len();
    rules.enter(dir, options)?;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        let kind = entry.file_type()?;
        // Canonical targets inside the workspace are visited at their real path.
        if kind.is_symlink() || !rules.allows(&path, kind.is_dir()) {
            continue;
        }
        if kind.is_dir() {
            walk(root, &path, rules, options, files)?;
        } else if kind.is_file() {
            let relative = portable(path.strip_prefix(root).unwrap());
            if let Some(language) = resolve_language("", &relative, &options.languages)
                && entry.metadata()?.len() <= options.max_file_bytes as u64
            {
                files.push(File {
                    path: relative,
                    language,
                    unit_id: String::new(),
                });
            }
        }
    }
    rules.excludes.truncate(inherited);
    Ok(())
}

fn portable(path: &Path) -> String {
    path.to_string_lossy()
        .replace(std::path::MAIN_SEPARATOR, "/")
}

impl File {
    pub fn snapshot(&self, db: &Connection, root: &Path, options: &IndexOptions) -> Result<()> {
        let path = root.join(&self.path);
        let Ok(canonical) = path.canonicalize() else {
            return Ok(());
        };
        if canonical != path || !canonical.starts_with(root) {
            return Ok(());
        }
        let Ok(metadata) = path.metadata() else {
            return Ok(());
        };
        if !metadata.is_file() || metadata.len() > options.max_file_bytes as u64 {
            return Ok(());
        }
        let Ok(bytes) = fs::read(path) else {
            return Ok(());
        };
        if !valid_source(&bytes, options) {
            return Ok(());
        }
        let mtime = metadata
            .modified()?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;
        insert(
            db,
            &self.path,
            self.language,
            Some(&self.unit_id),
            &bytes,
            Some(mtime),
        )
    }
}

fn valid_source(bytes: &[u8], options: &IndexOptions) -> bool {
    bytes.len() <= options.max_file_bytes && !bytes[..bytes.len().min(8192)].contains(&0)
}

fn insert(
    db: &Connection,
    path: &str,
    language: &str,
    unit: Option<&str>,
    bytes: &[u8],
    mtime: Option<i64>,
) -> Result<()> {
    let source = String::from_utf8_lossy(bytes);
    db.prepare_cached("INSERT INTO files(path,language,unit_id,hash,mtime_ms,size_bytes,line_count,source,scip_indexed)
                       VALUES (?,?,?,?,?,?,?,?,?)")?
        .execute(params![path,language,unit,digest(bytes),mtime.unwrap_or_default(),bytes.len(),source.lines().count(),source,mtime.is_none()])?;
    Ok(())
}

pub(crate) fn ensure_file(
    db: &Connection,
    root: &Path,
    relative: &str,
    options: &IndexOptions,
    scip_language: &str,
    text: &str,
    unit_id: Option<&str>,
) -> Result<bool> {
    if text.is_empty()
        || !valid_source(text.as_bytes(), options)
        || relative.split('/').any(|s| matches!(s, "" | "." | ".."))
        || relative.contains('\\')
        || Path::new(relative).is_absolute()
        || (!options.languages.is_empty()
            && resolve_language("", relative, &options.languages).is_none())
    {
        return Ok(false);
    }
    let Some(language) = resolve_language(scip_language, relative, &options.languages) else {
        return Ok(false);
    };
    let mut rules = Rules::new(root, options)?;
    let mut path = root.to_owned();
    for part in relative.split('/') {
        rules.enter(&path, options)?;
        path.push(part);
        if path.is_symlink() || !rules.allows(&path, path != root.join(relative)) {
            return Ok(false);
        }
    }
    insert(db, relative, language, unit_id, text.as_bytes(), None)?;
    Ok(true)
}
