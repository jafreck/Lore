use lore_mcp::{HttpOptions, HttpServer};
use rmcp::{
    Peer, RoleClient, ServiceExt, model::CallToolRequestParams,
    transport::StreamableHttpClientTransport,
};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio, time::Duration};
use tempfile::tempdir_in;
use tokio::{process::Command, time::timeout};

fn request(name: &'static str, args: Value) -> CallToolRequestParams {
    CallToolRequestParams::new(name).with_arguments(args.as_object().unwrap().clone())
}

async fn call(client: &Peer<RoleClient>, name: &'static str, args: Value) -> Value {
    let result = client.call_tool(request(name, args)).await.unwrap();
    assert_ne!(result.is_error, Some(true), "{result:?}");
    serde_json::from_str(&result.content[0].as_text().unwrap().text).unwrap()
}

async fn exercise(client: &Peer<RoleClient>) {
    let tools = client.list_all_tools().await.unwrap();
    assert_eq!(tools.len(), 7);
    for tool in &tools {
        assert_eq!(
            json!(tool.annotations),
            json!({
                "readOnlyHint":true, "idempotentHint":true, "openWorldHint":false
            })
        );
        assert_eq!(tool.input_schema["type"], "object");
    }
    let schema = &tools
        .iter()
        .find(|t| t.name == "lore_search")
        .unwrap()
        .input_schema;
    assert_eq!(schema["required"], json!(["query"]));
    assert_eq!(schema["properties"]["limit"]["maximum"], 200);
    let overview = call(client, "lore_overview", json!({"directory_depth":1})).await;
    assert_eq!(overview["files"], 2);
    let hits = call(client, "lore_search", json!({"query":"validateFormat"})).await;
    let hit = &hits["symbols"][0];
    assert_eq!(hit["name"], "validateFormat");
    assert!(hit.get("scipId").is_none());
    assert!(hit.get("documentation").is_none());
    let no_hits = call(
        client,
        "lore_search",
        json!({"query":"run","kind":"module"}),
    )
    .await;
    assert_eq!(no_hits, json!({"symbols": [], "files": []}));
    let filtered = call(
        client,
        "lore_search",
        json!({"query":"auth","target":"both","kind":"module"}),
    )
    .await;
    assert_eq!(filtered["symbols"], json!([]));
    assert_eq!(filtered["files"][0]["path"], "src/auth.ts");
    let missing = client
        .call_tool(request(
            "lore_inspect",
            json!({"name":"run","kind":"module"}),
        ))
        .await
        .unwrap();
    assert_eq!(missing.is_error, Some(true));
    let error: Value = serde_json::from_str(&missing.content[0].as_text().unwrap().text).unwrap();
    assert_eq!(error["error"], "SYMBOL_NOT_FOUND");
    let full = call(
        client,
        "lore_search",
        json!({"query":"validateFormat","kind":"","include_docs":true}),
    )
    .await;
    assert!(full["symbols"][0]["scipId"].is_string());
    let inspected = call(
        client,
        "lore_inspect",
        json!({"name":"JwtAuth.verify","include_source":true}),
    )
    .await;
    let edge = &inspected["preview"]["callees"][0];
    assert_eq!(edge["targetName"], "validateFormat");
    assert!(edge.get("roles").is_none());
    assert!(edge.get("targetScipId").is_none());
    assert!(
        inspected["source"]["content"]
            .as_str()
            .unwrap()
            .contains("validateFormat(token)")
    );
    let edges = call(
        client,
        "lore_relations",
        json!({"symbol_id": hit["id"], "kind":"module", "kinds":["call"], "depth":3}),
    )
    .await;
    let edges = edges["edges"].as_array().unwrap();
    assert!(
        edges
            .iter()
            .any(|e| e["sourceName"] == "run" && e["hop"] == 3)
    );
    assert!(edges.iter().all(|e| e.get("roles").is_none()));
    let trace = call(
        client,
        "lore_trace",
        json!({"from_name":"run","to_name":"validateFormat"}),
    )
    .await;
    assert_eq!(trace["steps"].as_array().unwrap().len(), 4);
    let source = call(
        client,
        "lore_source",
        json!({"path":"src/main.ts","kind":"module","start_line":4,"end_line":4}),
    )
    .await;
    assert_eq!(source["content"], "  return auth.verify(token);");
    let graph = call(
        client,
        "lore_communities",
        json!({"max_nodes":1,"max_edges":0}),
    )
    .await;
    let mut node = graph["nodes"][0].clone();
    while node["canDrillDown"] == true {
        let children = call(client, "lore_communities", json!({"parent_id":node["id"]})).await;
        node = children["nodes"][0].clone();
    }
    let leaf = call(client, "lore_communities", json!({"parent_id":node["id"]})).await;
    assert_eq!(leaf["id"], node["id"]);
    assert!(leaf["wholeFiles"].is_array());
    let ambiguous = call(client, "lore_inspect", json!({"name":"verify"})).await;
    assert_eq!(ambiguous["ambiguous"], true);
    assert_eq!(ambiguous["candidates"].as_array().unwrap().len(), 2);
    let missing = client
        .call_tool(request("lore_source", json!({"path":"missing.ts"})))
        .await
        .unwrap();
    assert_eq!(missing.is_error, Some(true));
    let error: Value = serde_json::from_str(&missing.content[0].as_text().unwrap().text).unwrap();
    assert_eq!(error["error"], "FILE_NOT_FOUND");
    for (name, args) in [
        ("lore_search", json!({"query":"x","limit":201})),
        ("lore_trace", json!({"from_name":"run","max_depth":11})),
        ("lore_relations", json!({"name":"run","depth":6})),
        ("lore_source", json!({"name":"run","context_lines":51})),
    ] {
        let invalid = client.call_tool(request(name, args)).await.unwrap();
        assert_eq!(invalid.is_error, Some(true));
        assert!(
            invalid.content[0]
                .as_text()
                .unwrap()
                .text
                .contains("Invalid arguments")
        );
    }
}

#[tokio::test]
async fn sdk_over_compiled_stdio_and_embedded_http() {
    timeout(Duration::from_secs(30), async {
        let dir = tempdir_in(".").unwrap();
        let root =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/golden/ts-demo");
        let db = dir.path().join("lore.db");
        let mut child = Command::new(env!("CARGO_BIN_EXE_lore"))
            .arg("mcp")
            .arg("--root")
            .arg(&root)
            .arg("--scip")
            .arg(root.join("index.scip"))
            .arg("--db")
            .arg(&db)
            .arg("--no-run-indexers")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let transport = (child.stdout.take().unwrap(), child.stdin.take().unwrap());
        let client = ().serve(transport).await.unwrap();
        exercise(&client).await;
        client.cancel().await.unwrap();
        let output = child.wait_with_output().await.unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(
            String::from_utf8(output.stderr)
                .unwrap()
                .contains("lore: Discovered")
        );

        let index = lore::Index::open(&db).unwrap();
        let server = HttpServer::start(index.clone(), HttpOptions::default())
            .await
            .unwrap();
        let client = ().serve(StreamableHttpClientTransport::from_uri(server.url())).await.unwrap();
        exercise(&client).await;
        assert_eq!(server.session_count(), 1);
        client.cancel().await.unwrap();
        server.stop().await.unwrap();
        assert_eq!(index.status().unwrap().files, 2);
    })
    .await
    .unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn compiled_http_prints_only_url_and_handles_sigterm() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    timeout(Duration::from_secs(15), async {
        let dir = tempdir_in(".").unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_lore"))
            .args([
                "mcp",
                "--http",
                "--port",
                "0",
                "--root",
                ".",
                "--no-run-indexers",
            ])
            .current_dir(dir.path())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let url: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        let url = url["url"].as_str().unwrap();
        assert!(url.starts_with("http://127.0.0.1:") && url.ends_with("/mcp"));
        let client = ().serve(StreamableHttpClientTransport::from_uri(url)).await.unwrap();
        assert_eq!(client.list_all_tools().await.unwrap().len(), 7);
        // SAFETY: we own this live child and have not reaped it.
        assert_eq!(
            unsafe { libc::kill(child.id().unwrap() as i32, libc::SIGTERM) },
            0
        );
        assert!(child.wait().await.unwrap().success());
        assert!(lines.next_line().await.unwrap().is_none());
    })
    .await
    .unwrap();
}
