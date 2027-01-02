use super::{
    default_scip_indexers, lore_bin_dir, lore_npm_dir, process, registry, resolve_executable,
};
use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScipInstallStatus {
    pub command: String,
    pub languages: Vec<String>,
    pub available: bool,
    pub path: Option<PathBuf>,
    pub method: String,
    pub manual_instructions: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScipInstallResult {
    pub command: String,
    pub languages: Vec<String>,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub already_available: bool,
    pub path: Option<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

enum Method {
    Npm(&'static str),
    Github(&'static str),
    Dotnet,
    Coursier,
    Dart,
    Manual,
}

impl Method {
    fn name(&self) -> &'static str {
        match self {
            Self::Npm(_) => "npm",
            Self::Github("scip-code/scip-go") => "github-tarball",
            Self::Github(_) => "github-binary",
            Self::Dotnet => "dotnet-tool",
            Self::Coursier => "coursier",
            Self::Dart => "dart-pub",
            Self::Manual => "manual",
        }
    }
}

const INSTALLERS: &[(&str, Method, &str)] = &[
    (
        "scip-typescript",
        Method::Npm("@sourcegraph/scip-typescript"),
        "npm install -g @sourcegraph/scip-typescript",
    ),
    (
        "scip-python",
        Method::Npm("@sourcegraph/scip-python"),
        "npm install -g @sourcegraph/scip-python",
    ),
    (
        "scip-go",
        Method::Github("scip-code/scip-go"),
        "go install github.com/scip-code/scip-go/cmd/scip-go@latest",
    ),
    (
        "scip-clang",
        Method::Github("sourcegraph/scip-clang"),
        "Download from https://github.com/sourcegraph/scip-clang/releases",
    ),
    (
        "scip-ruby",
        Method::Github("sourcegraph/scip-ruby"),
        "Download from https://github.com/sourcegraph/scip-ruby/releases",
    ),
    (
        "scip-dotnet",
        Method::Dotnet,
        "dotnet tool install --global scip-dotnet",
    ),
    (
        "scip-java",
        Method::Coursier,
        "cs bootstrap -f -o scip-java org.scip-code:scip-java:latest.release --main org.scip_code.scip_java.ScipJava (https://get-coursier.io)",
    ),
    (
        "rust-analyzer",
        Method::Manual,
        "rustup component add rust-analyzer",
    ),
    (
        "scip-php",
        Method::Manual,
        "See https://github.com/davidrjenni/scip-php",
    ),
    (
        "scip_dart",
        Method::Dart,
        "dart pub global activate scip_dart (https://github.com/scip-code/scip-dart)",
    ),
];

/// Inspect all ten tools without running them.
pub fn list_scip_install_status() -> Vec<ScipInstallStatus> {
    let registry = default_scip_indexers();
    INSTALLERS
        .iter()
        .map(|&(command, ref method, hint)| {
            let spec = registry
                .iter()
                .find(|s| s.command == command)
                .expect("built-in installer");
            let path = resolve_executable(command);
            ScipInstallStatus {
                command: command.into(),
                languages: spec.languages.clone(),
                available: path.is_some(),
                path,
                method: method.name().into(),
                manual_instructions: Some(hint.into()),
            }
        })
        .collect()
}

/// Install missing tools, optionally filtering by language or executable.
/// Each result is independent: a missing prerequisite does not abort the rest.
pub fn install_scip_indexers(languages: &[String]) -> Vec<ScipInstallResult> {
    list_scip_install_status()
        .into_iter()
        .zip(INSTALLERS)
        .filter(|(status, _)| {
            languages.is_empty()
                || languages.iter().any(|name| {
                    status.command.eq_ignore_ascii_case(name)
                        || status
                            .languages
                            .iter()
                            .any(|lang| lang.eq_ignore_ascii_case(name))
                })
        })
        .map(|(status, &(command, ref method, hint))| {
            let result = match status.path {
                Some(path) => Ok(path),
                None => install_one(command, method, hint),
            };
            ScipInstallResult {
                command: status.command,
                languages: status.languages,
                installed: result.is_ok(),
                already_available: status.available,
                error: result.as_ref().err().map(ToString::to_string),
                path: result.ok(),
            }
        })
        .collect()
}

fn tool(name: &str, hint: &str) -> Result<Command> {
    let cwd = env::current_dir()?.canonicalize()?;
    let dirs = registry::search_dirs(&cwd, None);
    let path = registry::resolve(name, &cwd, &cwd, &dirs)
        .ok_or_else(|| Error::Invalid(format!("{name} not found on PATH ({hint})")))?;
    let mut command = Command::new(path);
    command.env(
        "PATH",
        env::join_paths(dirs).map_err(|e| Error::Invalid(e.to_string()))?,
    );
    Ok(command)
}

fn install_one(command: &str, method: &Method, hint: &str) -> Result<PathBuf> {
    let no_home = || Error::Invalid("Could not determine the user home directory".into());
    let bin = lore_bin_dir().ok_or_else(no_home)?;
    let mut manager = match method {
        Method::Manual => return Err(Error::Invalid(format!("Manual install required: {hint}"))),
        Method::Github(repo) => {
            let (os, arch) = (env::consts::OS, env::consts::ARCH);
            let asset = release_asset(command, os, arch).ok_or_else(|| {
                Error::Invalid(format!("No prebuilt binary for {os}-{arch}. {hint}"))
            })?;
            return install_release(command, repo, &asset, hint, &bin, download);
        }
        Method::Npm(package) => {
            let mut npm = tool("npm", hint)?;
            let prefix = lore_npm_dir().ok_or_else(no_home)?;
            fs::create_dir_all(&prefix)?;
            npm.args(["install", "--prefix"]).arg(prefix).args([
                "--no-audit",
                "--no-fund",
                package,
            ]);
            npm
        }
        Method::Dotnet => {
            let mut dotnet = tool("dotnet", hint)?;
            fs::create_dir_all(&bin)?;
            dotnet
                .args(["tool", "install", "--tool-path"])
                .arg(bin)
                .arg(command);
            dotnet
        }
        Method::Coursier => {
            let mut cs = tool("cs", hint).or_else(|_| tool("coursier", hint))?;
            fs::create_dir_all(&bin)?;
            cs.args(["bootstrap", "-f", "-o"]).arg(bin.join(command));
            if cfg!(windows) {
                cs.arg("--bat=true");
            }
            cs.args([
                "org.scip-code:scip-java:latest.release",
                "--main",
                "org.scip_code.scip_java.ScipJava",
            ]);
            cs
        }
        Method::Dart => {
            let mut dart = tool("dart", hint)?;
            dart.args(["pub", "global", "activate", command]);
            dart
        }
    };
    process::run(&mut manager, Duration::from_secs(180), None)?;
    resolve_executable(command).ok_or_else(|| {
        Error::Invalid(format!(
            "Installer exited successfully but {command} was not found. {hint}"
        ))
    })
}

fn release_asset(command: &str, os: &str, arch: &str) -> Option<String> {
    match (command, os, arch) {
        ("scip-go", "macos", "aarch64") => Some("scip-go-darwin-arm64.tar.gz".into()),
        ("scip-go", "linux", "x86_64") => Some("scip-go-linux-amd64.tar.gz".into()),
        ("scip-go", "linux", "aarch64") => Some("scip-go-linux-arm64.tar.gz".into()),
        ("scip-clang" | "scip-ruby", "macos", "aarch64") => Some(format!("{command}-arm64-darwin")),
        ("scip-clang" | "scip-ruby", "linux", "x86_64") => Some(format!("{command}-x86_64-linux")),
        _ => None,
    }
}

fn download(url: &str, dest: &Path, hint: &str) -> Result<()> {
    let mut curl = tool("curl", hint)?;
    curl.args([
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--output",
    ])
    .arg(dest)
    .arg(url);
    process::run(&mut curl, Duration::from_secs(300), None)
}

fn verify_checksum(archive: &Path, checksum: &str) -> Result<()> {
    let checksum = checksum.trim();
    let expected = checksum.split([' ', '\t']).next().unwrap_or_default();
    if checksum.lines().count() != 1
        || expected.len() != 64
        || !expected.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(Error::Invalid("Malformed SHA-256 checksum".into()));
    }
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(archive)?, &mut hash)?;
    let actual = format!("{:x}", hash.finalize());
    if !actual.eq_ignore_ascii_case(expected) {
        return Err(Error::Invalid(format!(
            "SHA-256 checksum mismatch: expected {expected}, got {actual}"
        )));
    }
    Ok(())
}

fn install_release(
    command: &str,
    repo: &str,
    asset: &str,
    hint: &str,
    bin: &Path,
    fetch: impl Fn(&str, &Path, &str) -> Result<()>,
) -> Result<PathBuf> {
    fs::create_dir_all(bin)?;
    let stage = tempfile::Builder::new()
        .prefix(".lore-scip-")
        .tempdir_in(bin)?;
    let url = format!("https://github.com/{repo}/releases/latest/download/{asset}");
    let file = stage.path().join(command);
    if asset.ends_with(".tar.gz") {
        let archive = stage.path().join(asset);
        let checksum = stage.path().join("checksum");
        fetch(&url, &archive, hint)?;
        fetch(&format!("{url}.sha256"), &checksum, hint)?;
        verify_checksum(&archive, &fs::read_to_string(checksum)?)?;
        let mut tar = tool("tar", hint)?;
        tar.env_remove("TAR_OPTIONS")
            .arg("xzf")
            .arg(archive)
            .arg("-C")
            .arg(stage.path())
            .arg(command);
        process::run(&mut tar, Duration::from_secs(180), None)?;
    } else {
        fetch(&url, &file, hint)?;
    }
    if !file.symlink_metadata()?.is_file() {
        return Err(Error::Invalid(format!(
            "Non-regular file or symlink for {command}"
        )));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755))?;
    }
    let dest = bin.join(command);
    fs::rename(file, &dest)?;
    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_and_available_tools_respect_command_and_language_filters() {
        let statuses = list_scip_install_status();
        let results = install_scip_indexers(&["rUst".into(), "SCIP-PHP".into()]);
        assert_eq!(results.len(), 2);
        for result in results {
            let status = statuses
                .iter()
                .find(|s| s.command == result.command)
                .unwrap();
            assert_eq!(result.path, status.path);
            assert_eq!(result.already_available, status.available);
            assert_eq!(result.installed, status.available);
            if !status.available {
                assert!(
                    result
                        .error
                        .unwrap()
                        .contains(status.manual_instructions.as_deref().unwrap())
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn isolated_install_verifies_archive_rejects_links_and_only_publishes_the_binary() {
        let root = tempfile::tempdir().unwrap();
        let bin = root.path().join("bin");
        let source = root.path().join("scip-go");
        let asset = release_asset("scip-go", "linux", "x86_64").unwrap();
        let archive = root.path().join(&asset);
        let install = |checksum: &str| {
            install_release(
                "scip-go",
                "scip-code/scip-go",
                &asset,
                "",
                &bin,
                |url, dest, _| {
                    if url.ends_with(".sha256") {
                        fs::write(dest, checksum)?;
                    } else {
                        fs::copy(&archive, dest)?;
                    }
                    Ok(())
                },
            )
        };
        let pack = || {
            assert!(
                Command::new("tar")
                    .current_dir(root.path())
                    .arg("czf")
                    .arg(&archive)
                    .args(["scip-go", "extra"])
                    .status()
                    .unwrap()
                    .success()
            );
            format!(
                "{:X}  {asset}\n",
                Sha256::digest(fs::read(&archive).unwrap())
            )
        };
        fs::write(root.path().join("extra"), "extra").unwrap();
        std::os::unix::fs::symlink("extra", &source).unwrap();
        assert!(
            install(&pack())
                .unwrap_err()
                .to_string()
                .contains("symlink")
        );
        fs::remove_file(&source).unwrap();
        fs::write(&source, "binary").unwrap();
        let checksum = pack();
        assert!(
            install("bad")
                .unwrap_err()
                .to_string()
                .contains("Malformed")
        );
        assert!(
            install(&"0".repeat(64))
                .unwrap_err()
                .to_string()
                .contains("mismatch")
        );
        assert_eq!(fs::read_dir(&bin).unwrap().count(), 0);
        let installed = install(&checksum).unwrap();
        assert_eq!(fs::read_to_string(&installed).unwrap(), "binary");
        assert_eq!(fs::read_dir(&bin).unwrap().count(), 1);
    }
}
