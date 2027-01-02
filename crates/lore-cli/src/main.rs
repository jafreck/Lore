mod print;
mod query;

use clap::{Args, CommandFactory, Parser, Subcommand};
use lore::{Error, Index, IndexOptions, Result, index_codebase};
use lore_mcp::{HttpOptions, HttpServer};
use serde_json::json;
use std::{
    io,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

const DEFAULT_DB: &str = ".lore/lore.db";

#[derive(Parser)]
#[command(
    name = "lore",
    version,
    disable_version_flag = true,
    about = "Deterministic SCIP-native code intelligence",
    after_help = "Start with `lore index [options] [root]`, then `lore overview` or `lore mcp [options]`."
)]
struct Cli {
    /// Print Lore version
    #[arg(short='v', long, action=clap::ArgAction::Version)]
    version: Option<bool>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Batch-index a codebase into SQLite
    Index {
        #[arg(value_name = "ROOT", conflicts_with = "root")]
        directory: Option<PathBuf>,
        #[command(flatten)]
        options: Indexing,
        /// Emit machine-readable JSON instead of progress and a summary
        #[arg(long)]
        json: bool,
    },
    /// Serve seven read-only MCP tools over stdio or loopback HTTP
    Mcp {
        #[command(flatten)]
        options: Indexing,
        /// Serve Streamable HTTP on 127.0.0.1/mcp instead of stdio
        #[arg(long)]
        http: bool,
        /// HTTP port (default 0 picks a free port)
        #[arg(long)]
        port: Option<u16>,
    },
    /// Install SCIP indexers into Lore's managed user directories
    InstallScip {
        /// List available and missing indexers without installing anything
        #[arg(long)]
        list: bool,
        languages: Vec<String>,
    },
    #[command(flatten)]
    Read(query::Command),
}

#[derive(Args)]
struct Indexing {
    /// Codebase root (on mcp, bootstrap only when the database is missing)
    #[arg(long)]
    root: Option<PathBuf>,
    /// SQLite database path (default <root>/.lore/lore.db)
    #[arg(long)]
    db: Option<PathBuf>,
    /// Precomputed SCIP file (repeatable)
    #[arg(long, value_name = "FILE")]
    scip: Vec<PathBuf>,
    /// Include glob (repeatable)
    #[arg(long)]
    include: Vec<String>,
    /// Exclude glob (repeatable)
    #[arg(long)]
    exclude: Vec<String>,
    /// Restrict to language IDs (repeatable or comma-separated)
    #[arg(long, value_delimiter = ',')]
    language: Vec<String>,
    /// Ignore .gitignore rules
    #[arg(long)]
    no_gitignore: bool,
    /// Do not spawn any external processes
    #[arg(long)]
    no_run_indexers: bool,
    /// Fail unless all discovered units are SCIP-indexed
    #[arg(long)]
    strict: bool,
    /// Maximum parallel SCIP indexers
    #[arg(long, default_value_t=4, value_parser=positive)]
    concurrency: usize,
    /// Per-indexer timeout in milliseconds
    #[arg(long, default_value_t=120000, value_parser=clap::value_parser!(u64).range(1..))]
    timeout: u64,
}

fn positive(value: &str) -> std::result::Result<usize, &'static str> {
    value
        .parse()
        .ok()
        .filter(|&n| n > 0)
        .ok_or("expected a positive integer")
}

impl Indexing {
    fn configure(self, directory: Option<PathBuf>, progress: bool) -> Result<IndexOptions> {
        let root = std::path::absolute(self.root.or(directory).unwrap_or_else(|| ".".into()))?;
        let db = self.db.unwrap_or_else(|| root.join(DEFAULT_DB));
        let mut options = IndexOptions::new(root);
        options.db_path = Some(std::path::absolute(db)?);
        options.scip_files = self.scip;
        options.run_indexers = !self.no_run_indexers;
        options.include = self.include;
        options.exclude = self.exclude;
        options.languages = self
            .language
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect();
        options.respect_gitignore = !self.no_gitignore;
        options.strict = self.strict;
        options.concurrency = self.concurrency;
        options.timeout = Duration::from_millis(self.timeout);
        if progress {
            options.on_progress = Some(Arc::new(|msg| eprintln!("lore: {msg}")));
        }
        Ok(options)
    }
}

#[cfg(unix)]
async fn signal() -> io::Result<(&'static str, u8)> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    tokio::select! {
        _ = interrupt.recv() => Ok(("SIGINT", 130)),
        _ = terminate.recv() => Ok(("SIGTERM", 143)),
    }
}

#[cfg(not(unix))]
async fn signal() -> io::Result<(&'static str, u8)> {
    tokio::signal::ctrl_c().await?;
    Ok(("SIGINT", 130))
}

enum Summary {
    Json,
    Human,
    Silent,
}

async fn build(options: IndexOptions, summary: Summary) -> Result<ExitCode> {
    let cancel = options.cancel.clone();
    let mut task = tokio::task::spawn_blocking(move || index_codebase(options));
    let result = tokio::select! {
        biased;
        signal = signal() => {
            cancel.store(true, Ordering::Relaxed);
            // The writer must reap its children and remove staging files before exit.
            let _ = task.await;
            let (name, code) = signal?;
            eprintln!("lore: Cancelled by {name}");
            return Ok(ExitCode::from(code));
        }
        result = &mut task => result.map_err(io::Error::other)??,
    };
    match summary {
        Summary::Json => println!("{}", serde_json::to_string_pretty(&result)?),
        Summary::Human => print::index(&result),
        Summary::Silent => {}
    }
    Ok(ExitCode::SUCCESS)
}

async fn mcp(options: Indexing, http: bool, port: Option<u16>) -> Result<ExitCode> {
    if port.is_some() && !http {
        return Err(Error::Invalid("--port requires --http".into()));
    }
    let can_bootstrap = options.root.is_some();
    let options = options.configure(None, true)?;
    let db = options.db_path.clone().unwrap();
    if !db.try_exists()? {
        if !can_bootstrap {
            return Err(Error::Invalid(format!(
                "Lore database not found at {}. Pass --root <dir> to auto-index or run `lore index` first.",
                db.display()
            )));
        }
        let code = build(options, Summary::Silent).await?;
        if code != ExitCode::SUCCESS {
            return Ok(code);
        }
    }
    let index = Index::open(db)?;
    if http {
        let server = HttpServer::start(
            index,
            HttpOptions {
                port: port.unwrap_or_default(),
                ..Default::default()
            },
        )
        .await?;
        println!("{}", json!({"url":server.url()}));
        let shutdown = signal().await;
        server.stop().await?;
        shutdown?;
    } else {
        tokio::select! {
            shutdown = signal() => { shutdown?; }
            result = lore_mcp::serve_stdio(index) => result?,
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn install(list: bool, languages: &[String]) -> ExitCode {
    if list {
        for item in lore::list_scip_install_status() {
            let status = match item.path {
                Some(path) => format!("available ({})", path.display()),
                None => format!("missing [{}]", item.method),
            };
            println!(
                "  {:18} {:22} {status}",
                item.command,
                item.languages.join(", ")
            );
        }
        return ExitCode::SUCCESS;
    }
    let results = lore::install_scip_indexers(languages);
    let mut failures = 0;
    for result in &results {
        if result.installed {
            let tag = if result.already_available {
                "already available"
            } else {
                "installed"
            };
            let path = result.path.as_deref().unwrap_or(Path::new(""));
            println!("  [ok] {} ({tag}: {})", result.command, path.display());
        } else {
            failures += 1;
            println!(
                "  [--] {}: {}",
                result.command,
                result.error.as_deref().unwrap_or("failed")
            );
        }
    }
    if failures > 0 && (!languages.is_empty() || failures == results.len()) {
        ExitCode::FAILURE
    } else {
        ExitCode::SUCCESS
    }
}

fn run() -> Result<ExitCode> {
    if std::env::args_os().len() == 1 {
        Cli::command().print_help()?;
        return Ok(ExitCode::SUCCESS);
    }
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(err) if err.kind() == clap::error::ErrorKind::DisplayVersion => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            return Ok(ExitCode::SUCCESS);
        }
        Err(err) => {
            err.print()?;
            return Ok(if err.use_stderr() {
                ExitCode::FAILURE
            } else {
                ExitCode::SUCCESS
            });
        }
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let result = match cli.command {
        Command::Index {
            directory,
            options,
            json,
        } => {
            let options = options.configure(directory, !json)?;
            runtime.block_on(build(
                options,
                if json { Summary::Json } else { Summary::Human },
            ))
        }
        Command::Mcp {
            options,
            http,
            port,
        } => runtime.block_on(mcp(options, http, port)),
        Command::InstallScip { list, languages } => Ok(install(list, &languages)),
        Command::Read(command) => command.run(),
    };
    // Tokio stdin is a blocking read; SIGINT must not wait for the client to close it.
    runtime.shutdown_background();
    result
}

fn main() -> ExitCode {
    run().unwrap_or_else(|error| {
        eprintln!("lore: {error}");
        ExitCode::FAILURE
    })
}
