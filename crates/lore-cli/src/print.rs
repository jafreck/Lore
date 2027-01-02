use lore::{
    CommunityGraphResult, CommunityNodeKind, CommunityResolution, Direction, EdgeRecord,
    FileInspection, IndexResult, OverviewResult, RelationsAnchor, RelationsResult, SearchResult,
    SourceResult, StatusResult, SymbolCandidate, SymbolInspection, TraceMode, TraceResult,
    UnitRecord,
};
use std::path::Path;

fn units(units: &[UnitRecord], indent: &str) {
    for unit in units {
        let note = unit
            .error
            .as_ref()
            .map(|e| format!(" — {e}"))
            .unwrap_or_default();
        println!(
            "{indent}{}: {} ({}){note}",
            unit.id,
            unit.status,
            unit.indexer.as_deref().unwrap_or("none")
        );
    }
}

pub fn index(r: &IndexResult) {
    let percent = (r.scip_indexed_files as f64 * 1000.0 / r.files.max(1) as f64).round() / 10.0;
    println!(
        "Indexed {} -> {} ({}ms)",
        r.root_dir.display(),
        r.db_path.display(),
        r.duration_ms
    );
    println!(
        "  Files:   {} ({} SCIP-indexed, {percent}%)",
        r.files, r.scip_indexed_files
    );
    println!(
        "  Symbols: {}  Edges: {}  Imports: {}  Communities: {}",
        r.symbols, r.edges, r.imports, r.communities
    );
    units(&r.units, "  Unit ");
}

pub fn status(path: &Path, r: &StatusResult) {
    let head = r
        .git_head
        .as_ref()
        .map(|h| format!(" (HEAD {h:.8})"))
        .unwrap_or_default();
    println!("Lore Index: {}", path.display());
    println!("  Root:       {}", r.root_dir);
    println!("  Indexed at: {}{head}", r.indexed_at);
    println!(
        "  Files:      {} ({} SCIP-indexed, {}%)",
        r.files, r.scip_indexed_files, r.coverage_percent
    );
    println!(
        "  Symbols:    {}  Edges: {}  Imports: {}  Communities: {}",
        r.symbols, r.edges, r.imports, r.communities
    );
    units(&r.units, "  Unit ");
}

pub fn overview(r: &OverviewResult) {
    println!("Lore Overview: {}", r.root_dir);
    println!(
        "  Files:   {} ({} SCIP-indexed, {}%)",
        r.files, r.scip_indexed_files, r.coverage_percent
    );
    println!("  Symbols: {}  Edges: {}", r.symbols, r.edges);
    if !r.languages.is_empty() {
        println!("  Languages:");
        for lang in &r.languages {
            println!(
                "    {:14} {} files ({} SCIP, {} symbols)",
                lang.language, lang.files, lang.scip_indexed_files, lang.symbols
            );
        }
    }
    if !r.units.is_empty() {
        println!("  Units:");
        units(&r.units, "    ");
    }
    if !r.directories.is_empty() {
        println!("  Directories:");
        for dir in &r.directories {
            println!(
                "    {:20} {} files, {} symbols",
                dir.directory, dir.files, dir.symbols
            );
        }
    }
    if !r.hubs.is_empty() {
        println!("  Hubs:");
        for hub in &r.hubs {
            println!(
                "    [{} refs] {} {} ({}:{}) [id: {}]",
                hub.incoming_count, hub.kind, hub.qualified_name, hub.file_path, hub.line, hub.id
            );
        }
    }
}

fn exported(yes: bool) -> &'static str {
    if yes { " [exported]" } else { "" }
}

pub fn search(r: &SearchResult) {
    if r.symbols.is_empty() && r.files.is_empty() {
        println!("No matches found.");
    }
    if !r.symbols.is_empty() {
        println!("Symbols ({}):", r.symbols.len());
        for s in &r.symbols {
            println!(
                "  {}  {}  {}:{}{} [id: {}] (score {})",
                s.qualified_name,
                s.kind,
                s.file_path,
                s.selection_line,
                exported(s.is_exported),
                s.id,
                s.score
            );
            if let Some(signature) = &s.signature {
                println!("    {signature}");
            }
        }
    }
    if !r.files.is_empty() {
        println!("Files ({}):", r.files.len());
        for f in &r.files {
            let state = if f.scip_indexed { "SCIP" } else { "unindexed" };
            println!(
                "  {} ({}, {} lines, {state})",
                f.path, f.language, f.line_count
            );
        }
    }
}

fn location(s: &SymbolCandidate) -> String {
    format!("{} ({}:{})", s.qualified_name, s.file_path, s.line)
}

pub fn symbol(r: &SymbolInspection) {
    let s = &r.symbol;
    println!(
        "{} {} [id: {}]{}",
        s.kind,
        s.qualified_name,
        s.id,
        exported(s.is_exported)
    );
    println!(
        "  File:      {}:{}:{} (lines {}-{})",
        s.file_path, s.selection_line, s.selection_col, s.start_line, s.end_line
    );
    if let Some(signature) = &s.signature {
        println!("  Signature: {signature}");
    }
    if let Some(parent) = &r.parent {
        println!("  Parent:    {} {}", parent.kind, location(parent));
    }
    if let Some(docs) = &s.documentation {
        println!(
            "  Docs:      {}",
            docs.lines().collect::<Vec<_>>().join("\n             ")
        );
    }
    let c = &r.counts;
    println!(
        "  Counts:    callers={} callees={} refs={} impls={} supertypes={} typeUsers={} typeDeps={}",
        c.callers,
        c.callees,
        c.references,
        c.implementations,
        c.supertypes,
        c.type_users,
        c.type_deps
    );
    if !r.children.is_empty() {
        println!("  Children ({}):", r.children.len());
        for child in &r.children {
            println!(
                "    {:11} {} ({}:{}) [id: {}]",
                child.kind.as_str(),
                child.name,
                child.file_path,
                child.line,
                child.id
            );
        }
    }
    let p = &r.preview;
    for (label, edges, incoming) in [
        ("Callers", &p.callers, true),
        ("Callees", &p.callees, false),
        ("Implementations", &p.implementations, true),
        ("Supertypes", &p.supertypes, false),
    ] {
        if !edges.is_empty() {
            println!("  {label} ({}):", edges.len());
            for e in edges {
                let name = if incoming {
                    e.source_name.as_ref().unwrap_or(&e.source_file)
                } else {
                    &e.target_name
                };
                let ext = if !incoming && e.target_is_external {
                    " [external]"
                } else {
                    ""
                };
                println!("    {name} ({}) [{}]{ext}", edge_location(e), e.kind);
            }
        }
    }
    if let Some(source) = &r.source {
        println!("  Source ({}-{}):", source.start_line, source.end_line);
        numbered(source, "    ");
    }
}

pub fn file(r: &FileInspection) {
    let f = &r.file;
    let state = if f.scip_indexed {
        "SCIP-indexed"
    } else {
        "unindexed"
    };
    println!(
        "File: {} ({}, {} lines, {} bytes, {state})",
        f.path, f.language, f.line_count, f.size_bytes
    );
    for (label, imports, incoming) in [
        ("Imports", &r.imports, false),
        ("Importers", &r.importers, true),
    ] {
        if !imports.is_empty() {
            println!("  {label} ({}):", imports.len());
            for import in imports {
                let line = import
                    .line
                    .map(|n| format!(" (line {n})"))
                    .unwrap_or_default();
                if incoming {
                    println!("    {}{line}", import.source_file);
                } else {
                    let dest = import
                        .target_file
                        .as_ref()
                        .or(import.external_package.as_ref())
                        .map_or("external", String::as_str);
                    println!("    {} -> {dest}{line}", import.raw_specifier);
                }
            }
        }
    }
    if !r.symbols.is_empty() {
        println!("  Symbols ({}):", r.symbols.len());
        for s in &r.symbols {
            println!(
                "    L{:<4} {:11} {}{} [id: {}]",
                s.selection_line,
                s.kind.as_str(),
                s.qualified_name,
                exported(s.is_exported),
                s.id
            );
        }
    }
}

fn edge_location(e: &EdgeRecord) -> String {
    match e.line {
        Some(line) => format!("{}:{line}", e.source_file),
        None => e.source_file.clone(),
    }
}

fn truncated(yes: bool) -> &'static str {
    if yes { ", truncated" } else { "" }
}

pub fn relations(r: &RelationsResult) {
    let direction = match r.direction {
        Direction::Incoming => "incoming",
        Direction::Outgoing => "outgoing",
        Direction::Both => "both",
    };
    println!(
        "Relations ({direction}, depth {}, {} edge(s){}):",
        r.depth_used,
        r.edges.len(),
        truncated(r.truncated)
    );
    match &r.anchor {
        RelationsAnchor::Symbol { symbol: s } => {
            println!("  Anchor: {} {} [id: {}]", s.kind, location(s), s.id)
        }
        RelationsAnchor::File { path } => println!("  Anchor: file {path}"),
    }
    if r.edges.is_empty() {
        println!("  (none)");
    }
    for e in &r.edges {
        let hop = e.hop.map(|h| format!("[hop {h}] ")).unwrap_or_default();
        let name = e.source_name.as_ref().unwrap_or(&e.source_file);
        let ext = if e.target_is_external {
            " [external]"
        } else {
            ""
        };
        println!(
            "  {hop}{:10} {}  {name} -> {}{ext}",
            e.kind.as_str(),
            edge_location(e),
            e.target_name
        );
    }
}

pub fn trace(r: &TraceResult) {
    let path = r.mode == TraceMode::ShortestPath;
    if path && !r.found {
        println!(
            "Trace (shortest_path, not found): {} -> {}",
            r.from.qualified_name,
            r.to.as_ref().map_or("", |s| &s.qualified_name)
        );
        return;
    }
    if path {
        println!("Trace (shortest_path, found, {} step(s)):", r.steps.len());
    } else {
        println!(
            "Trace (call_tree, {} node(s){}):",
            r.steps.len(),
            truncated(r.truncated)
        );
    }
    for step in &r.steps {
        let prefix = if path {
            format!("  {}. ", step.depth)
        } else {
            "  ".repeat(step.depth + 1)
        };
        let site = match (&step.call_file, step.call_line) {
            (Some(file), Some(line)) => {
                format!(" [{}at {file}:{line}]", if path { "called " } else { "" })
            }
            _ => String::new(),
        };
        println!("{prefix}{}{site}", location(&step.symbol));
        if let Some(source) = &step.source {
            let indent = if path { "   " } else { &prefix };
            for line in source.split('\n') {
                println!("{indent}  | {line}");
            }
        }
    }
}

pub fn source(r: &SourceResult) {
    let symbol = r
        .symbol
        .as_ref()
        .map(|s| format!(" — {} {}", s.kind, s.qualified_name))
        .unwrap_or_default();
    println!(
        "{}:{}-{} ({}, {} total lines){symbol}",
        r.path, r.start_line, r.end_line, r.language, r.total_lines
    );
    if r.end_line < r.start_line {
        println!("(empty file)");
    } else {
        numbered(r, "");
    }
}

fn numbered(r: &SourceResult, indent: &str) {
    let width = r.end_line.to_string().len();
    for (n, line) in (r.start_line..=r.end_line).zip(r.content.split('\n')) {
        println!("{indent}{n:width$} | {line}");
    }
}

fn kind(k: CommunityNodeKind) -> &'static str {
    match k {
        CommunityNodeKind::Community => "community",
        CommunityNodeKind::File => "file",
        CommunityNodeKind::SymbolSlice => "symbol_slice",
    }
}

pub fn graph(r: &CommunityGraphResult) {
    let scope = if r.scope.is_empty() {
        "root".into()
    } else {
        r.scope
            .iter()
            .map(|c| format!("{} [{}]", c.label, c.id))
            .collect::<Vec<_>>()
            .join(" > ")
    };
    let t = &r.totals;
    println!(
        "Communities ({scope}, level {}): {} node(s), {} edge(s), {} file(s), {} symbol(s), {} line(s)",
        r.level, t.nodes, t.edges, t.files, t.symbols, t.lines
    );
    if r.nodes.is_empty() {
        println!("  (none)");
    }
    for n in &r.nodes {
        let drill = if n.can_drill_down { " [+]" } else { "" };
        let hubs = if n.hub_symbols.is_empty() {
            String::new()
        } else {
            format!(
                " hubs: {}",
                n.hub_symbols[..3.min(n.hub_symbols.len())].join(", ")
            )
        };
        println!(
            "  {}  {:12} {}{drill} ({} files, {} syms, {} lines){hubs}",
            n.id,
            kind(n.kind),
            n.label,
            n.file_count,
            n.symbol_count,
            n.total_lines
        );
    }
    if !r.edges.is_empty() {
        println!(
            "  Edges ({}{}):",
            r.edges.len(),
            truncated(r.truncated_edges)
        );
        for edge in &r.edges {
            println!("    {} -> {} (weight {})", edge.from, edge.to, edge.weight);
        }
    }
}

pub fn community(r: &CommunityResolution) {
    println!(
        "Community: {} [{}] ({}, level {})",
        r.label,
        r.id,
        kind(r.kind),
        r.level
    );
    println!(
        "  Stats: {} file(s), {} symbol(s), {} line(s)",
        r.file_count, r.symbol_count, r.total_lines
    );
    if !r.whole_files.is_empty() {
        println!("  Whole files ({}):", r.whole_files.len());
        for path in &r.whole_files {
            println!("    {path}");
        }
    }
    if !r.partial_files.is_empty() {
        println!("  Partial files ({}):", r.partial_files.len());
        for file in &r.partial_files {
            let ranges = file
                .ranges
                .iter()
                .map(|r| format!("L{}-{}", r.start, r.end))
                .collect::<Vec<_>>()
                .join(", ");
            println!(
                "    {} ({}/{} lines: {ranges})",
                file.file_path, file.owned_lines, file.total_lines
            );
        }
    }
    if !r.symbols.is_empty() {
        let suffix = if r.truncated_symbols {
            format!(" of {}, truncated", r.symbol_count)
        } else {
            String::new()
        };
        println!("  Symbols ({}{}):", r.symbols.len(), suffix);
        for s in &r.symbols {
            println!(
                "    {}:L{}-{}  {:10} {} [id: {}]",
                s.file_path,
                s.start_line,
                s.end_line,
                s.kind.as_str(),
                s.name,
                s.id
            );
        }
    }
}
