use std::{
    fs,
    path::{Path, PathBuf},
};

const COMPDB: &[&str] = &[
    "compile_commands.json",
    "build/compile_commands.json",
    "builddir/compile_commands.json",
];
const GRADLE: &[&str] = &["settings.gradle.kts", "settings.gradle"];
const SOLUTION: &[&str] = &[".sln", ".slnx"];
const NATIVE: &[&str] = &["CMakeLists.txt", "meson.build"];

fn manifests(ecosystem: &str) -> &'static [&'static str] {
    match ecosystem {
        "c-family" => &["CMakeLists.txt", "meson.build", "Makefile", "Package.swift"],
        "dotnet" => &[".csproj"],
        "dart" => &["pubspec.yaml"],
        "elixir" => &["mix.exs"],
        "elm" => &["elm.json"],
        "go" => &["go.mod"],
        "haskell" => &["stack.yaml", "cabal.project"],
        "jvm" => &["pom.xml", "build.gradle.kts", "build.gradle", "build.sbt"],
        "js-ts" => &["jsconfig.json", "tsconfig.json", "package.json"],
        "julia" => &["Project.toml"],
        "ocaml" => &["dune-project"],
        "php" => &["composer.json"],
        "python" => &[
            "pyproject.toml",
            "pyrightconfig.json",
            "setup.cfg",
            "setup.py",
        ],
        "ruby" => &["Gemfile", ".gemspec"],
        "rust" => &["Cargo.toml"],
        "swift" => &["Package.swift"],
        "zig" => &["build.zig"],
        _ => &[],
    }
}

fn find(dir: &Path, names: &[&str]) -> Option<PathBuf> {
    names.iter().find_map(|&name| {
        if name.starts_with('.') {
            fs::read_dir(dir)
                .ok()?
                .filter_map(|e| e.ok())
                .filter(|e| {
                    let file = e.file_name();
                    let file = file.to_string_lossy();
                    file.len() > name.len() && file.ends_with(name) && e.path().is_file()
                })
                .map(|e| e.path())
                .min()
        } else {
            let path = dir.join(name);
            path.is_file().then_some(path)
        }
    })
}

fn workspace(dir: &Path, ecosystem: &str) -> Option<PathBuf> {
    match ecosystem {
        "rust" => find(dir, &["Cargo.toml"]).filter(|p| {
            fs::read_to_string(p).is_ok_and(|text| {
                text.lines()
                    .map(str::trim_start)
                    .any(|s| s.starts_with("[workspace]") || s.starts_with("[workspace."))
            })
        }),
        "jvm" => find(dir, GRADLE).or_else(|| {
            find(dir, &["pom.xml"]).filter(|p| {
                fs::read_to_string(p)
                    .is_ok_and(|s| s.contains("<modules>") || s.contains("<modules "))
            })
        }),
        "dotnet" => find(dir, SOLUTION),
        "c-family" => find(dir, NATIVE),
        _ => None,
    }
}

pub(super) fn owner(root: &Path, dir: &Path, ecosystem: &str) -> (String, Option<String>) {
    let ancestors = dir.ancestors().map(|d| root.join(d)).collect::<Vec<_>>();
    let relative = |path: &Path| super::portable(path.strip_prefix(root).unwrap());
    let result = |dir: &Path, file: &Path| {
        (
            if dir == root {
                ".".into()
            } else {
                relative(dir)
            },
            Some(relative(file)),
        )
    };
    // A workspace owns nested modules, except that a closer compilation database
    // overrides CMake/Meson ownership without invoking the build system.
    for (i, dir) in ancestors.iter().enumerate().rev() {
        if let Some(file) = workspace(dir, ecosystem) {
            if ecosystem == "c-family" {
                for child in &ancestors[..=i] {
                    if let Some(db) = find(child, COMPDB) {
                        return result(child, &db);
                    }
                }
            }
            return result(dir, &file);
        }
    }
    for dir in &ancestors {
        if ecosystem == "c-family"
            && let Some(db) = find(dir, COMPDB)
        {
            return result(dir, &db);
        }
        if let Some(file) = find(dir, manifests(ecosystem)) {
            return result(dir, &file);
        }
    }
    (".".into(), None)
}
