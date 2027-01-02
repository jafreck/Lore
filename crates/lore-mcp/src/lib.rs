//! Read-only Model Context Protocol tools over a caller-owned [`lore::Index`].
//! Both transports use the same request handler and pin one snapshot per tool call.
//!
//! ```no_run
//! # async fn example() -> Result<(), Box<dyn std::error::Error>> {
//! let index = lore::Index::open(".lore/lore.db")?;
//! let http = lore_mcp::HttpServer::start(index.clone(), Default::default()).await?;
//! eprintln!("Listening at {}", http.url());
//! lore_mcp::serve_stdio(index).await?;
//! http.stop().await?;
//! # Ok(())
//! # }
//! ```

mod http;
mod tools;

pub use http::{HttpOptions, HttpServer};

use lore::Index;
use serde_json::{Value, json};
use std::io;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

const VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS: &str = "Lore queries a persisted SCIP index. Paths are repo-relative POSIX; \
    lines and columns are 1-based. Start with lore_overview for coverage and hubs. Find files \
    or symbols with lore_search, then use lore_inspect for details. Explore edges with \
    lore_relations, call paths with lore_trace, and exact source with lore_source. Use \
    lore_communities to drill down; a leaf resolves to files, ranges and symbols.";

/// Serve newline-delimited JSON-RPC on the process's stdin/stdout until EOF.
pub async fn serve_stdio(index: Index) -> io::Result<()> {
    serve(index, tokio::io::stdin(), tokio::io::stdout()).await
}

/// Serve MCP over an application's own asynchronous input/output streams.
pub async fn serve(
    index: Index,
    input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
) -> io::Result<()> {
    let mut lines = BufReader::new(input).lines();
    let mut initialized = false;
    while let Some(line) = lines.next_line().await? {
        let reply = match serde_json::from_str(&line) {
            Ok(request) => dispatch(&index, request, &mut initialized).await,
            Err(_) => Some(error(Value::Null, -32700, "Parse error")),
        };
        if let Some(reply) = reply {
            let mut bytes = serde_json::to_vec(&reply)?;
            bytes.push(b'\n');
            output.write_all(&bytes).await?;
            output.flush().await?;
        }
    }
    Ok(())
}

fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0", "id":id, "error":{"code":code,"message":message}})
}

async fn dispatch(index: &Index, request: Value, initialized: &mut bool) -> Option<Value> {
    let id = request.get("id").cloned().unwrap_or_default();
    if request["jsonrpc"] != "2.0"
        || !request["method"].is_string()
        || !(id.is_string() || id.is_number() || id.is_null())
    {
        return Some(error(Value::Null, -32600, "Invalid Request"));
    }
    // JSON-RPC notifications, including notifications/initialized, never have replies.
    request.get("id")?;
    let params = &request["params"];
    let result = match request["method"].as_str()? {
        "ping" => json!({}),
        "initialize" if !*initialized => {
            let Some(version) = params["protocolVersion"].as_str() else {
                return Some(error(id, -32602, "Missing protocolVersion"));
            };
            let version = if VERSIONS.contains(&version) {
                version
            } else {
                VERSIONS[0]
            };
            *initialized = true;
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "lore", "version": env!("CARGO_PKG_VERSION")},
                "instructions": INSTRUCTIONS,
            })
        }
        "initialize" => return Some(error(id, -32600, "Already initialized")),
        _ if !*initialized => return Some(error(id, -32002, "Server not initialized")),
        "tools/list" => json!({"tools": tools::list()}),
        "tools/call" => {
            if !params["name"].is_string()
                || params.get("arguments").is_some_and(|a| !a.is_object())
            {
                return Some(error(id, -32602, "Invalid tools/call parameters"));
            }
            let index = index.clone();
            match tokio::task::spawn_blocking(move || tools::call(index, &request["params"])).await
            {
                Ok(Ok(result)) => result,
                Ok(Err(message)) => json!({
                    "isError":true,
                    "content":[{"type":"text","text":format!("MCP error -32602: {message}")}]
                }),
                Err(_) => return Some(error(id, -32603, "Internal error")),
            }
        }
        _ => return Some(error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc": "2.0", "id":id, "result":result}))
}
