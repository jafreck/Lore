use super::{DEFAULT_DB, positive, print};
use clap::{Args, Subcommand};
use lore::{
    CommunityGraphOptions, Direction, EdgeKind, Error, Index, InspectSymbolOptions,
    OverviewOptions, RelationsOptions, ResolveCommunityOptions, Result, SearchOptions,
    SearchTarget, Snapshot, SourceOptions, SymbolRef, TraceOptions,
};
use serde::Serialize;
use serde_json::json;
use std::{path::PathBuf, process::ExitCode};

#[derive(Subcommand)]
pub enum Command {
    /// Inspect index metadata, project units and SCIP coverage
    Status(Output),
    /// Show languages, project units, directories and hub symbols
    Overview {
        #[command(flatten)]
        out: Output,
        #[arg(long)]
        language: Option<String>,
        #[arg(long)]
        unit: Option<String>,
        #[arg(long, default_value_t=15, value_parser=positive)]
        max_hubs: usize,
        #[arg(long, default_value_t=20, value_parser=positive)]
        max_directories: usize,
        /// Directory nesting depth, automatically selected if omitted
        #[arg(long, value_parser=clap::value_parser!(u8).range(1..=5))]
        directory_depth: Option<u8>,
    },
    /// Search symbols by exact match and FTS5 BM25, or find files
    Search {
        #[command(flatten)]
        out: Output,
        #[arg(required=true, num_args=1..)]
        query: Vec<String>,
        #[arg(long, default_value="symbols", value_parser=["symbols","files","both"])]
        target: String,
        #[arg(long)]
        kind: Option<String>,
        #[arg(long)]
        language: Option<String>,
        #[arg(long)]
        unit: Option<String>,
        #[arg(long)]
        path_prefix: Option<String>,
        #[arg(long)]
        exported_only: bool,
        /// Maximum results per category
        #[arg(long, default_value_t=20, value_parser=positive)]
        limit: usize,
    },
    /// Inspect a symbol, file or community
    Inspect {
        #[command(flatten)]
        out: Output,
        #[command(flatten)]
        selector: Selector,
        #[arg(conflicts_with_all=["symbol_id","name"])]
        target: Option<String>,
        #[arg(long, conflicts_with_all=["target","symbol_id","name","kind","path"])]
        community_id: Option<String>,
        /// Omit constituent symbols from a community
        #[arg(long)]
        no_symbols: bool,
        #[arg(long)]
        max_symbols: Option<usize>,
        #[arg(long)]
        include_source: bool,
        /// Maximum preview edges per category
        #[arg(long, default_value_t = 10)]
        max_preview: usize,
    },
    /// Traverse incoming or outgoing relationships
    Relations {
        #[command(flatten)]
        out: Output,
        #[command(flatten)]
        selector: Selector,
        #[arg(long, default_value="incoming", value_parser=["incoming","outgoing","both"])]
        direction: String,
        /// Comma-separated: call, reference, type_ref, implements, extends, overrides, import
        #[arg(long, value_delimiter=',', value_parser=parse_edge)]
        kinds: Vec<EdgeKind>,
        #[arg(long, default_value_t=1, value_parser=positive)]
        depth: usize,
        #[arg(long)]
        include_external: bool,
        #[arg(long, default_value_t=200, value_parser=positive)]
        limit: usize,
    },
    /// Find a shortest call path or expand a forward call tree
    Trace {
        #[command(flatten)]
        out: Output,
        #[arg(long)]
        from_id: Option<String>,
        #[arg(long)]
        from_name: Option<String>,
        #[arg(long)]
        from_path: Option<String>,
        #[arg(long)]
        to_id: Option<String>,
        #[arg(long)]
        to_name: Option<String>,
        #[arg(long)]
        to_path: Option<String>,
        #[arg(long, default_value_t=5, value_parser=positive)]
        max_depth: usize,
        #[arg(long, default_value_t=50, value_parser=positive)]
        max_nodes: usize,
        #[arg(long)]
        include_source: bool,
        #[arg(long, default_value_t=40, value_parser=positive)]
        max_source_lines: usize,
    },
    /// Read exact persisted source lines (1-based, inclusive)
    Source {
        #[command(flatten)]
        out: Output,
        #[command(flatten)]
        selector: Selector,
        #[arg(long, value_parser=positive)]
        start_line: Option<usize>,
        #[arg(long, value_parser=positive)]
        end_line: Option<usize>,
        #[arg(long, default_value_t = 0)]
        context_lines: usize,
    },
    /// Explore hierarchical symbol communities or drill into a parent
    Communities {
        #[command(flatten)]
        out: Output,
        #[arg(long)]
        parent_id: Option<String>,
        #[arg(long, value_parser=positive)]
        max_nodes: Option<usize>,
        #[arg(long)]
        max_edges: Option<usize>,
    },
}

fn parse_edge(text: &str) -> Result<EdgeKind> {
    text.trim().parse()
}

#[derive(Args)]
pub struct Selector {
    /// Deterministic symbol ID
    #[arg(long)]
    symbol_id: Option<String>,
    /// Symbol name or qualified name
    #[arg(long)]
    name: Option<String>,
    /// File path (disambiguates --name, or selects a file)
    #[arg(long)]
    path: Option<String>,
    /// Disambiguate a symbol name by kind
    #[arg(long)]
    kind: Option<String>,
}

impl Selector {
    fn split(self) -> (Option<SymbolRef>, Option<String>) {
        if let Some(id) = self.symbol_id {
            (Some(SymbolRef::Id { id: id.into() }), None)
        } else if let Some(name) = self.name {
            (
                Some(SymbolRef::Name {
                    name,
                    path: self.path,
                    kind: self.kind,
                }),
                None,
            )
        } else {
            (None, self.path)
        }
    }
}

#[derive(Args)]
pub struct Output {
    /// SQLite database path
    #[arg(long, default_value=DEFAULT_DB)]
    db: PathBuf,
    /// Emit JSON
    #[arg(long)]
    json: bool,
}

impl Output {
    fn emit<T: Serialize>(&self, result: T, human: impl FnOnce(&T)) -> Result<()> {
        if self.json {
            println!("{}", serde_json::to_string_pretty(&result)?);
        } else {
            human(&result);
        }
        Ok(())
    }

    fn run(&self, query: impl FnOnce(&Snapshot) -> Result<()>) -> Result<ExitCode> {
        let snapshot = Index::open(&self.db)?.snapshot()?;
        let Err(err) = query(&snapshot) else {
            return Ok(ExitCode::SUCCESS);
        };
        match &err {
            Error::Ambiguous {
                message,
                candidates,
            } => {
                self.emit(
                    json!({"ambiguous":true, "message":message, "candidates":candidates}),
                    |_| {
                        eprintln!("{message}");
                        for c in candidates {
                            eprintln!(
                                "  {}  {:11} {} ({}:{})",
                                c.id,
                                c.kind.as_str(),
                                c.qualified_name,
                                c.file_path,
                                c.line
                            );
                        }
                    },
                )?;
            }
            Error::FileNotFound(_) | Error::SymbolNotFound(_) | Error::CommunityNotFound(_) => {
                self.emit(
                    json!({"error":err.code(), "message":err.to_string()}),
                    |_| eprintln!("{err}"),
                )?;
            }
            _ => return Err(err),
        }
        Ok(ExitCode::FAILURE)
    }
}

impl Command {
    pub fn run(self) -> Result<ExitCode> {
        match self {
            Self::Status(out) => out.run(|db| {
                let path = std::path::absolute(&out.db)?;
                out.emit(db.status()?, |status| print::status(&path, status))
            }),
            Self::Overview {out, language, unit, max_hubs, max_directories, directory_depth} => out.run(|db| {
                out.emit(db.overview(OverviewOptions {
                    language, unit, max_hubs, max_directories, directory_depth: directory_depth.map(usize::from)
                })?, print::overview)
            }),
            Self::Search {out, query, target, kind, language, unit, path_prefix, exported_only, limit} => out.run(|db| {
                let target = match target.as_str() {
                    "both" => SearchTarget::Both,
                    "files" => SearchTarget::Files,
                    _ => SearchTarget::Symbols,
                };
                out.emit(db.search(SearchOptions {
                    query:query.join(" "), target, kind, language, unit, path_prefix, exported_only, limit:Some(limit)
                })?, print::search)
            }),
            Self::Inspect {out, mut selector, target, community_id, no_symbols, max_symbols, include_source, max_preview} => out.run(|db| {
                if let Some(id) = community_id {
                    return out.emit(db.resolve_community(&id, ResolveCommunityOptions {
                        include_symbols:Some(!no_symbols), max_symbols
                    })?, print::community);
                }
                if let Some(target) = target {
                    if selector.path.is_none() {
                        if target.contains(['/', '\\']) {
                            return out.emit(db.inspect_file(&target)?, print::file);
                        }
                        if selector.kind.is_none() {
                            match db.inspect_file(&target) {
                                Ok(file) => return out.emit(file, print::file),
                                Err(Error::FileNotFound(_)) => {}
                                Err(err) => return Err(err),
                            }
                        }
                    }
                    selector.name = Some(target);
                }
                match selector.split() {
                    (Some(symbol), _) => out.emit(db.inspect_symbol(symbol, InspectSymbolOptions {
                        include_source, max_preview
                    })?, print::symbol),
                    (_, Some(path)) => out.emit(db.inspect_file(&path)?, print::file),
                    _ => Err(Error::SymbolNotFound("Provide a symbol name, file path, --symbol-id, --name, --path, or --community-id to lore inspect.".into())),
                }
            }),
            Self::Relations {out, selector, direction, kinds, depth, include_external, limit} => out.run(|db| {
                let (symbol, file) = selector.split();
                let direction = match direction.as_str() {
                    "outgoing" => Direction::Outgoing,
                    "both" => Direction::Both,
                    _ => Direction::Incoming,
                };
                out.emit(db.relations(RelationsOptions {
                    symbol, file, direction, kinds, depth, include_external, limit:Some(limit)
                })?, print::relations)
            }),
            Self::Trace {out, from_id, from_name, from_path, to_id, to_name, to_path, max_depth, max_nodes, include_source, max_source_lines} => out.run(|db| {
                let endpoint = |symbol_id, name, path| Selector {symbol_id, name, path, kind:None}.split().0;
                let from = endpoint(from_id, from_name, from_path)
                    .ok_or_else(|| Error::SymbolNotFound("Provide --from-id or --from-name to lore trace.".into()))?;
                let to = endpoint(to_id, to_name, to_path);
                out.emit(db.trace(TraceOptions {from, to, max_depth, max_nodes, include_source, max_source_lines})?, print::trace)
            }),
            Self::Source {out, selector, start_line, end_line, context_lines} => out.run(|db| {
                let (symbol, path) = selector.split();
                out.emit(db.source(SourceOptions {
                    symbol, path, start_line, end_line, context_lines, ..Default::default()
                })?, print::source)
            }),
            Self::Communities {out, parent_id, max_nodes, max_edges} => out.run(|db| {
                let graph = db.community_graph(CommunityGraphOptions {parent_id, max_nodes, max_edges})?;
                if let Some(id) = &graph.parent_id && graph.totals.nodes == 0 {
                    return out.emit(db.resolve_community(id, Default::default())?, print::community);
                }
                out.emit(graph, print::graph)
            }),
        }
    }
}
