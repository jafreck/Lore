use lore::{
    Error, Index, SearchOptions, SearchResult, SearchTarget, Snapshot, SymbolRef, Target,
    TraceOptions,
};
use serde_json::{Value, from_value, json};

use Kind::*;

// The advertised constraints and the runtime checks come from the same declarations.
enum Kind {
    Text,
    RequiredText,
    Flag,
    Number(u64, u64),
    Choice(&'static [&'static str]),
    Edges,
}

const EDGE_KINDS: &[&str] = &[
    "call",
    "reference",
    "type_ref",
    "implements",
    "extends",
    "overrides",
    "import",
];

impl Kind {
    fn schema(&self) -> Value {
        match self {
            Text | RequiredText => json!({"type":"string"}),
            Flag => json!({"type":"boolean"}),
            Number(min, u64::MAX) => json!({"type":"integer", "minimum":min}),
            Number(min, max) => json!({"type":"integer", "minimum":min, "maximum":max}),
            Choice(values) => json!({"type":"string", "enum":values}),
            Edges => json!({"type":"array", "items":{"type":"string", "enum":EDGE_KINDS}}),
        }
    }

    fn accepts(&self, value: &Value) -> bool {
        match self {
            Text | RequiredText => value.is_string(),
            Flag => value.is_boolean(),
            Number(min, max) => value.as_u64().is_some_and(|n| (*min..=*max).contains(&n)),
            Choice(values) => value.as_str().is_some_and(|s| values.contains(&s)),
            Edges => value
                .as_array()
                .is_some_and(|values| values.iter().all(|v| Choice(EDGE_KINDS).accepts(v))),
        }
    }
}

type Field = (&'static str, Kind, &'static str);
const ID: Field = ("symbol_id", Text, "Deterministic symbol ID.");
const NAME: Field = ("name", Text, "Symbol name or qualified name.");
const PATH: Field = (
    "path",
    Text,
    "File path; with name, disambiguates the symbol.",
);
const KIND: Field = (
    "kind",
    Text,
    "Filter by symbol kind, e.g. function or method.",
);
const LANGUAGE: Field = ("language", Text, "Filter by language.");
const UNIT: Field = ("unit", Text, "Filter by project unit ID.");
const SOURCE: Field = (
    "include_source",
    Flag,
    "Include persisted source (default false).",
);

struct Tool {
    name: &'static str,
    description: &'static str,
    fields: &'static [Field],
}

const TOOLS: &[Tool] = &[
    Tool {
        name: "lore_overview",
        description: "Map languages, project units, SCIP coverage, directories and hub symbols.",
        fields: &[
            LANGUAGE,
            UNIT,
            (
                "max_hubs",
                Number(1, 100),
                "Maximum hub symbols (default 15).",
            ),
            (
                "max_directories",
                Number(1, 200),
                "Maximum directories (default 20).",
            ),
            (
                "directory_depth",
                Number(1, 5),
                "Directory nesting depth (auto-descends when nested).",
            ),
        ],
    },
    Tool {
        name: "lore_search",
        description: "Search symbols by exact match and FTS5 BM25, and/or search file paths.",
        fields: &[
            (
                "query",
                RequiredText,
                "Symbol name, partial identifier, qualified name or file substring.",
            ),
            (
                "target",
                Choice(&["symbols", "files", "both"]),
                "Search target (default symbols).",
            ),
            KIND,
            LANGUAGE,
            UNIT,
            (
                "path_prefix",
                Text,
                "Restrict to this repo-relative path prefix.",
            ),
            (
                "exported_only",
                Flag,
                "Return only exported/public symbols.",
            ),
            (
                "include_docs",
                Flag,
                "Include full symbol records with documentation and SCIP IDs.",
            ),
            (
                "limit",
                Number(1, 200),
                "Maximum results per category (default 20).",
            ),
        ],
    },
    Tool {
        name: "lore_inspect",
        description: "Inspect a symbol's definition and relationships, a file's imports and outline, or a community's files, line ranges and symbols.",
        fields: &[
            ID,
            NAME,
            PATH,
            KIND,
            SOURCE,
            (
                "community_id",
                Text,
                "Community ID from lore_communities, instead of a symbol or file.",
            ),
            (
                "max_preview",
                Number(0, 100),
                "Preview edges per category (default 10).",
            ),
            (
                "include_symbols",
                Flag,
                "Include community symbols (default true).",
            ),
            (
                "max_symbols",
                Number(0, 500),
                "Maximum community symbols (default 200).",
            ),
        ],
    },
    Tool {
        name: "lore_relations",
        description: "Traverse incoming/outgoing relationships of a symbol or file up to five hops.",
        fields: &[
            ID,
            NAME,
            PATH,
            KIND,
            (
                "direction",
                Choice(&["incoming", "outgoing", "both"]),
                "Traversal direction (default incoming).",
            ),
            ("kinds", Edges, "Edge kinds to include (default all)."),
            (
                "depth",
                Number(1, 5),
                "Traversal depth in hops (default 1).",
            ),
            (
                "include_external",
                Flag,
                "Include external targets (default false).",
            ),
            ("limit", Number(1, 1000), "Maximum edges (default 200)."),
        ],
    },
    Tool {
        name: "lore_trace",
        description: "Find a shortest call path between two symbols, or expand a forward call tree.",
        fields: &[
            ("from_id", Text, "Start symbol ID."),
            ("from_name", Text, "Start symbol name or qualified name."),
            ("from_path", Text, "Disambiguate from_name."),
            ("to_id", Text, "Destination symbol ID (shortest path)."),
            ("to_name", Text, "Destination symbol name (shortest path)."),
            ("to_path", Text, "Disambiguate to_name."),
            (
                "max_depth",
                Number(1, 10),
                "Maximum call depth (default 5).",
            ),
            (
                "max_nodes",
                Number(1, 200),
                "Maximum tree nodes (default 50).",
            ),
            SOURCE,
            (
                "max_source_lines",
                Number(1, 200),
                "Maximum source lines per step (default 40).",
            ),
        ],
    },
    Tool {
        name: "lore_source",
        description: "Read exact persisted source for a symbol or file, using 1-based inclusive line ranges.",
        fields: &[
            ID,
            NAME,
            PATH,
            KIND,
            ("start_line", Number(1, u64::MAX), "First line."),
            ("end_line", Number(1, u64::MAX), "Last line (inclusive)."),
            (
                "context_lines",
                Number(0, 50),
                "Additional lines above and below (default 0).",
            ),
        ],
    },
    Tool {
        name: "lore_communities",
        description: "Explore hierarchical communities and directed edges. Drilling into a leaf resolves its files, line ranges and symbols.",
        fields: &[
            (
                "parent_id",
                Text,
                "Community ID to drill into (omit for roots).",
            ),
            (
                "max_nodes",
                Number(1, 200),
                "Maximum community nodes (default 50).",
            ),
            (
                "max_edges",
                Number(0, 1000),
                "Maximum directed edges (default 200).",
            ),
        ],
    },
];

pub(super) fn list() -> Vec<Value> {
    TOOLS.iter().map(|tool| {
        let mut properties = json!({});
        let mut required = Vec::new();
        for (name, kind, description) in tool.fields {
            let mut schema = kind.schema();
            schema["description"] = json!(description);
            properties[name] = schema;
            if matches!(kind, RequiredText) {
                required.push(name);
            }
        }
        json!({
            "name":tool.name, "description":tool.description,
            "inputSchema":{"type":"object","properties":properties,"required":required,"additionalProperties":false},
            "annotations":{"readOnlyHint":true,"idempotentHint":true,"openWorldHint":false}
        })
    }).collect()
}

fn camel_case(name: &str) -> String {
    let mut parts = name.split('_');
    let mut key = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let mut chars = part.chars();
        if let Some(first) = chars.next() {
            key.push(first.to_ascii_uppercase());
            key.push_str(chars.as_str());
        }
    }
    key
}

pub(super) fn call(index: Index, params: &Value) -> Result<Value, String> {
    let tool = TOOLS
        .iter()
        .find(|tool| params["name"] == tool.name)
        .ok_or_else(|| {
            format!(
                "Tool {} not found",
                params["name"].as_str().unwrap_or_default()
            )
        })?;
    let mut args = json!({});
    for (name, kind, _) in tool.fields {
        match params["arguments"].get(name) {
            Some(v) if kind.accepts(v) => args[camel_case(name)] = v.clone(),
            None if !matches!(kind, RequiredText) => {}
            _ => {
                return Err(format!(
                    "Input validation error: Invalid arguments for tool {}: invalid or missing {name}",
                    tool.name
                ));
            }
        }
    }
    let result = index
        .snapshot()
        .and_then(|snapshot| execute(&snapshot, tool.name, args));
    let (data, failed) = match result {
        Ok(value) => (value, false),
        Err(Error::Ambiguous {
            message,
            candidates,
        }) => (
            json!({"ambiguous":true, "message":message, "candidates":candidates}),
            false,
        ),
        Err(err) => {
            let code = match err {
                Error::SymbolNotFound(_) | Error::FileNotFound(_) | Error::CommunityNotFound(_) => {
                    err.code()
                }
                _ => "INTERNAL_ERROR",
            };
            (json!({"error":code, "message":err.to_string()}), true)
        }
    };
    let mut result = json!({"content":[{"type":"text","text":data.to_string()}]});
    if failed {
        result["isError"] = json!(true);
    }
    Ok(result)
}

fn selector(
    id: &Value,
    name: &Value,
    path: &Value,
    kind: Option<&str>,
) -> lore::Result<Option<SymbolRef>> {
    if let Some(id) = id.as_str().filter(|s| !s.is_empty()) {
        return Ok(Some(SymbolRef::Id { id: id.into() }));
    }
    name.as_str()
        .filter(|s| !s.is_empty())
        .map(|name| {
            SymbolRef::from_name_filter(name.to_owned(), path.as_str().map(str::to_owned), kind)
        })
        .transpose()
}

fn execute(snapshot: &Snapshot, name: &str, mut args: Value) -> lore::Result<Value> {
    let symbol = selector(
        &args["symbolId"],
        &args["name"],
        &args["path"],
        args["kind"].as_str(),
    )?;
    match name {
        "lore_overview" => Ok(json!(snapshot.overview(from_value(args)?)?)),
        "lore_search" => {
            let full = args["includeDocs"] == true;
            let kind = args["kind"].take();
            let mut options = from_value::<SearchOptions>(args)?;
            match kind
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::parse)
                .transpose()
            {
                Ok(kind) => options.kind = kind,
                Err(_) if options.target == SearchTarget::Symbols => {
                    return Ok(json!(SearchResult::default()));
                }
                Err(_) => options.target = SearchTarget::Files,
            }
            let mut result = json!(snapshot.search(options)?);
            if !full {
                for symbol in result["symbols"].as_array_mut().unwrap() {
                    symbol.as_object_mut().unwrap().retain(|k, _| {
                        matches!(
                            k.as_str(),
                            "id" | "name"
                                | "qualifiedName"
                                | "kind"
                                | "filePath"
                                | "startLine"
                                | "endLine"
                                | "selectionLine"
                                | "signature"
                                | "isExported"
                                | "score"
                                | "parentId"
                        )
                    });
                }
            }
            Ok(result)
        }
        "lore_inspect" => {
            if let Some(id) = args["communityId"].as_str() {
                if symbol.is_some()
                    || args["path"].is_string()
                    || args["kind"].as_str().is_some_and(|s| !s.is_empty())
                {
                    return Err(Error::Invalid("Cannot combine `community_id` with `symbol_id`, `name`, `path`, or `kind` in lore_inspect.".into()));
                }
                return Ok(json!(
                    snapshot.resolve_community(id, from_value(args.clone())?)?
                ));
            }
            if let Some(symbol) = symbol {
                let mut result = json!(snapshot.inspect_symbol(symbol, from_value(args)?)?);
                for edges in result["preview"].as_object_mut().unwrap().values_mut() {
                    compact_edges(edges);
                }
                return Ok(result);
            }
            let path = args["path"].as_str().ok_or_else(|| {
                Error::SymbolNotFound(
                    "Provide `symbol_id`, `name`, `path`, or `community_id` to lore_inspect."
                        .into(),
                )
            })?;
            Ok(json!(snapshot.inspect_file(path)?))
        }
        "lore_relations" | "lore_source" => {
            let target = symbol
                .map(Target::Symbol)
                .or_else(|| {
                    args["path"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(|s| Target::File(s.to_owned()))
                })
                .ok_or_else(|| match name {
                    "lore_source" => Error::FileNotFound(
                        "Either `symbol`, `symbolId`, or `path` must be provided to source()"
                            .into(),
                    ),
                    _ => Error::SymbolNotFound(
                        "Either `symbol` or `file` must be provided to relations()".into(),
                    ),
                })?;
            args["target"] = json!(target);
            if name == "lore_source" {
                return Ok(json!(snapshot.source(from_value(args)?)?));
            }
            let mut result = json!(snapshot.relations(from_value(args)?)?);
            compact_edges(&mut result["edges"]);
            Ok(result)
        }
        "lore_trace" => {
            let from = selector(&args["fromId"], &args["fromName"], &args["fromPath"], None)?
                .ok_or_else(|| {
                    Error::SymbolNotFound("Provide `from_id` or `from_name` to lore_trace.".into())
                })?;
            let to = selector(&args["toId"], &args["toName"], &args["toPath"], None)?;
            args["from"] = json!(from);
            args["to"] = json!(to);
            Ok(json!(snapshot.trace(from_value::<TraceOptions>(args)?)?))
        }
        "lore_communities" => {
            let graph = snapshot.community_graph(from_value(args)?)?;
            if let Some(parent) = &graph.parent_id
                && graph.totals.nodes == 0
            {
                return Ok(json!(
                    snapshot.resolve_community(parent, Default::default())?
                ));
            }
            Ok(json!(graph))
        }
        _ => unreachable!("registered tools only"),
    }
}

fn compact_edges(edges: &mut Value) {
    for edge in edges.as_array_mut().unwrap() {
        let fields = edge.as_object_mut().unwrap();
        fields.remove("roles");
        if fields.get("targetScipId").is_some_and(Value::is_null) {
            fields.remove("targetScipId");
        }
    }
}
