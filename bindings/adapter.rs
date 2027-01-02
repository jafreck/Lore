//! Private Serde conversions for the in-process language bindings.

use std::time::Duration;

use lore::{Error, IndexOptions, Result, Snapshot, SymbolRef};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

pub fn decode<T: DeserializeOwned>(input: Value) -> Result<T> {
    serde_json::from_value(input).map_err(|err| Error::Invalid(err.to_string()))
}

pub fn data(value: impl serde::Serialize) -> Result<String> {
    Ok(serde_json::to_string(&value)?)
}

pub fn error(err: Error) -> String {
    let mut error = json!({ "code": err.code(), "message": err.to_string() });
    match err {
        Error::Ambiguous { candidates, .. } => error["candidates"] = json!(candidates),
        Error::Indexing { failed_units, .. } => error["failedUnits"] = json!(failed_units),
        _ => {}
    }
    error.to_string()
}

// Start from the core's defaults. Reject misspelled options, especially runIndexers.
pub fn options(mut input: Map<String, Value>) -> Result<IndexOptions> {
    let root = input
        .remove("rootDir")
        .ok_or_else(|| Error::Invalid("rootDir is required".into()))?;
    let mut options = IndexOptions::new(decode::<String>(root)?);
    for (key, value) in input {
        match key.as_str() {
            "dbPath" => options.db_path = Some(decode(value)?),
            "scipFiles" => options.scip_files = decode(value)?,
            "runIndexers" => options.run_indexers = decode(value)?,
            "indexers" => options.indexers = decode(value)?,
            "include" => options.include = decode(value)?,
            "exclude" => options.exclude = decode(value)?,
            "languages" => options.languages = decode(value)?,
            "respectGitignore" => options.respect_gitignore = decode(value)?,
            "maxFileBytes" => options.max_file_bytes = decode(value)?,
            "concurrency" => options.concurrency = decode(value)?,
            "timeoutMs" => options.timeout = Duration::from_millis(decode(value)?),
            "strict" => options.strict = decode(value)?,
            _ => return Err(Error::Invalid(format!("Unknown indexing option: {key}"))),
        }
    }
    if options.concurrency == 0 {
        return Err(Error::Invalid("concurrency must be positive".into()));
    }
    Ok(options)
}

pub fn query(view: &Snapshot, operation: &str, args: Value) -> Result<String> {
    match operation {
        "status" => data(view.status()?),
        "overview" => data(view.overview(decode(args)?)?),
        "listFiles" => data(view.list_files(decode(args)?)?),
        "listFileImports" => data(view.list_file_imports(decode(args)?)?),
        "fileGraph" => data(view.file_graph(decode(args)?)?),
        "search" => data(view.search(decode::<lore::SearchOptions>(args)?)?),
        "inspectFile" => data(view.inspect_file(&decode::<String>(args)?)?),
        "inspectSymbol" => {
            let (selector, options): (SymbolRef, _) = decode(args)?;
            data(view.inspect_symbol(selector, options)?)
        }
        "relations" => data(view.relations(decode(args)?)?),
        "trace" => data(view.trace(decode::<lore::TraceOptions>(args)?)?),
        "source" => data(view.source(decode(args)?)?),
        "communityGraph" => data(view.community_graph(decode(args)?)?),
        "resolveCommunity" => {
            let (id, options): (String, _) = decode(args)?;
            data(view.resolve_community(&id, options)?)
        }
        "file" => data(view.file(&decode::<String>(args)?)?),
        "symbol" => data(view.symbol(&decode(args)?)?),
        "symbolsById" => data(view.symbols_by_id(&decode::<Vec<_>>(args)?)?),
        "resolveSymbol" => data(view.resolve_symbol(decode::<SymbolRef>(args)?)?),
        "callers" => data(view.callers(decode::<SymbolRef>(args)?)?),
        "callees" => data(view.callees(decode::<SymbolRef>(args)?)?),
        "callTree" => data(view.call_tree(decode::<SymbolRef>(args)?)?),
        "shortestPath" => {
            let (from, to): (SymbolRef, SymbolRef) = decode(args)?;
            data(view.shortest_path(from, to)?)
        }
        _ => Err(Error::Invalid(format!("Unknown operation: {operation}"))),
    }
}
