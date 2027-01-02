use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    env,
    path::{Path, PathBuf},
};

/// A trusted external SCIP command. Arguments are passed directly, not via a shell.
/// Without `{output}`, the command must create `index.scip` in its working directory.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScipIndexerSpec {
    pub id: String,
    pub languages: Vec<String>,
    pub command: String,
    /// May contain `{output}`, `{projectName}` and `{compdb}` placeholders.
    pub args: Vec<String>,
    #[serde(default)]
    pub requires_compdb: bool,
    #[serde(default)]
    pub infer_tsconfig: bool,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Absolute or relative to the workspace, defaulting to the unit's root.
    pub cwd: Option<PathBuf>,
}

fn spec(command: &str, languages: &[&str], args: &[&str]) -> ScipIndexerSpec {
    ScipIndexerSpec {
        id: command.into(),
        languages: languages.iter().copied().map(String::from).collect(),
        command: command.into(),
        args: args.iter().copied().map(String::from).collect(),
        ..Default::default()
    }
}

pub fn default_scip_indexers() -> Vec<ScipIndexerSpec> {
    let index = ["index", "--output", "{output}"];
    vec![
        ScipIndexerSpec {
            infer_tsconfig: true,
            ..spec("scip-typescript", &["typescript", "javascript"], &index)
        },
        spec(
            "scip-python",
            &["python"],
            &[
                "index",
                ".",
                "--project-name",
                "{projectName}",
                "--output",
                "{output}",
            ],
        ),
        spec("scip-go", &["go"], &["--output", "{output}"]),
        spec(
            "rust-analyzer",
            &["rust"],
            &["scip", ".", "--output", "{output}"],
        ),
        spec("scip-java", &["java", "kotlin", "scala"], &index),
        ScipIndexerSpec {
            requires_compdb: true,
            ..spec(
                "scip-clang",
                &["c", "cpp"],
                &["--compdb-path={compdb}", "--index-output-path={output}"],
            )
        },
        ScipIndexerSpec {
            env: BTreeMap::from([("DOTNET_ROLL_FORWARD".into(), "Major".into())]),
            ..spec("scip-dotnet", &["csharp"], &index)
        },
        spec(
            "scip-ruby",
            &["ruby"],
            &[
                "--index-file",
                "{output}",
                "--gem-metadata",
                "{projectName}@0.0.0",
                "--dir",
                ".",
            ],
        ),
        spec("scip-php", &["php"], &[]),
        ScipIndexerSpec {
            id: "scip-dart".into(),
            ..spec("scip_dart", &["dart"], &["--output", "{output}", "."])
        },
    ]
}

/// Replacing an ID also moves it to the end, preserving caller precedence.
pub fn build_indexer_registry(custom: &[ScipIndexerSpec]) -> Vec<ScipIndexerSpec> {
    let mut registry = default_scip_indexers();
    for spec in custom {
        registry.retain(|s| s.id != spec.id);
        registry.push(spec.clone());
    }
    registry
}

pub(super) fn select<'a>(
    languages: &[String],
    registry: &'a [ScipIndexerSpec],
) -> Vec<&'a ScipIndexerSpec> {
    let mut seen = HashSet::new();
    languages
        .iter()
        .filter_map(|lang| registry.iter().rfind(|s| s.languages.contains(lang)))
        .filter(|s| seen.insert(&s.id))
        .collect()
}

pub fn lore_bin_dir() -> Option<PathBuf> {
    env::home_dir().map(|home| home.join(".lore/bin"))
}

pub fn lore_npm_dir() -> Option<PathBuf> {
    env::home_dir().map(|home| home.join(".lore/npm"))
}

fn trusted_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = env::home_dir() {
        dirs.extend(
            [
                ".lore/bin",
                ".lore/npm/node_modules/.bin",
                ".dotnet/tools",
                ".pub-cache/bin",
                ".composer/vendor/bin",
                ".config/composer/vendor/bin",
                ".local/share/coursier/bin",
                #[cfg(target_os = "macos")]
                "Library/Application Support/Coursier/bin",
            ]
            .map(|path| home.join(path)),
        );
        #[cfg(windows)]
        {
            let local = env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData/Local"));
            let roaming = env::var_os("APPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData/Roaming"));
            dirs.extend([
                local.join("Coursier/data/bin"),
                local.join("Pub/Cache/bin"),
                roaming.join("Composer/vendor/bin"),
            ]);
        }
    }
    dirs
}

fn repo_shim(path: &Path, root: &Path) -> bool {
    path.strip_prefix(root).is_ok_and(|relative| {
        relative.ancestors().any(|p| {
            p.file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case(".bin"))
                && p.parent()
                    .and_then(Path::file_name)
                    .is_some_and(|name| name.eq_ignore_ascii_case("node_modules"))
        })
    })
}

fn allowed(path: &Path, root: &Path) -> bool {
    !repo_shim(path, root)
        && !path
            .canonicalize()
            .is_ok_and(|resolved| repo_shim(&resolved, root))
}

/// Native Lore has no package-local node_modules. Only use managed and
/// explicit PATH directories, including for tools launched by an indexer.
pub(super) fn search_dirs(root: &Path, path: Option<&str>) -> Vec<PathBuf> {
    let path = path
        .map(Into::into)
        .or_else(|| env::var_os("PATH"))
        .unwrap_or_default();
    let mut seen = HashSet::new();
    trusted_dirs()
        .into_iter()
        .chain(env::split_paths(&path))
        .filter(|dir| dir.is_absolute() && seen.insert(dir.clone()) && allowed(dir, root))
        .collect()
}

pub(super) fn child_path(
    root: &Path,
    dirs: &[PathBuf],
    override_path: Option<&str>,
) -> Result<std::ffi::OsString, String> {
    // An explicit override replaces the child's PATH, but not the trusted
    // lookup precedence for the initial executable.
    match override_path {
        Some(path) => {
            env::join_paths(env::split_paths(path).filter(|p| p.is_absolute() && allowed(p, root)))
        }
        None => env::join_paths(dirs),
    }
    .map_err(|e| e.to_string())
}

fn executable(path: &Path, root: &Path) -> bool {
    if !path.is_file() || !allowed(path, root) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(name) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: `name` is a live, NUL-terminated file name.
        unsafe { libc::access(name.as_ptr(), libc::X_OK) == 0 }
    }
    #[cfg(not(unix))]
    true
}

pub(super) fn resolve(command: &str, cwd: &Path, root: &Path, dirs: &[PathBuf]) -> Option<PathBuf> {
    if command.trim().is_empty() {
        return None;
    }
    if command.contains(['/', '\\']) || Path::new(command).is_absolute() {
        let file = cwd.join(command);
        return executable(&file, root).then_some(file);
    }
    #[cfg(windows)]
    let extensions = env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".into());
    for dir in dirs {
        #[cfg(windows)]
        let suffixes = extensions
            .split(';')
            .filter(|ext| !ext.is_empty())
            .chain(Path::new(command).extension().map(|_| ""));
        #[cfg(not(windows))]
        let suffixes = [""];
        for suffix in suffixes {
            let file = dir.join(format!("{command}{suffix}"));
            if executable(&file, root) {
                return Some(file);
            }
        }
    }
    None
}

/// Resolve a tool without spawning it or implicitly searching the current project.
pub fn resolve_executable(command: &str) -> Option<PathBuf> {
    let cwd = env::current_dir().ok()?.canonicalize().ok()?;
    resolve(command, &cwd, &cwd, &search_dirs(&cwd, None))
}
