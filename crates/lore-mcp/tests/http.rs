use lore::{Index, IndexOptions, index_codebase};
use lore_mcp::{HttpOptions, HttpServer};
use reqwest::{Client, Response, header};
use serde_json::{Value, json};
use std::{fs, path::Path, time::Duration};
use tempfile::tempdir_in;
use tokio::{
    io::AsyncWriteExt,
    net::TcpStream,
    time::{sleep, timeout},
};

fn build(root: &Path) -> Index {
    let mut options = IndexOptions::new(root);
    options.run_indexers = false;
    let result = index_codebase(options).unwrap();
    Index::open(result.db_path).unwrap()
}

async fn initialize(client: &Client, url: &str) -> Response {
    client
        .post(url)
        .header(header::ACCEPT, "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc":"2.0", "id":1, "method":"initialize", "params":{
                "protocolVersion":"2025-03-26", "capabilities":{},
                "clientInfo":{"name":"lore-test","version":"1"}
            }
        }))
        .send()
        .await
        .unwrap()
}

async fn overview(client: &Client, url: &str, session: &str) -> Value {
    let response = client.post(url)
        .header("mcp-session-id", session)
        .header(header::ACCEPT, "application/json, text/event-stream")
        .json(&json!({"jsonrpc":"2.0", "id":2, "method":"tools/call", "params":{"name":"lore_overview"}}))
        .send().await.unwrap();
    assert_eq!(response.status(), 200);
    assert!(
        response.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/event-stream")
    );
    let body = response.text().await.unwrap();
    let text = body.lines().find_map(|s| s.strip_prefix("data: ")).unwrap();
    let rpc: Value = serde_json::from_str(text).unwrap();
    serde_json::from_str(rpc["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn host_request_and_session_limits_and_fresh_snapshots() {
    let dir = tempdir_in(".").unwrap();
    let root = dir.path();
    let server = HttpServer::start(
        build(root),
        HttpOptions {
            max_sessions: 1,
            max_request_bytes: 512,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let url = server.url();
    assert_eq!(url, format!("http://127.0.0.1:{}/mcp", server.port()));
    let client = Client::new();
    for (request, status) in [
        (client.get(&url).header(header::HOST, "example.org"), 403),
        (
            client
                .post(&url)
                .header(header::ORIGIN, "https://example.org"),
            403,
        ),
        (client.get(url.replace("/mcp", "/other")), 404),
        (client.put(&url), 405),
        (client.delete(&url), 404),
        (client.get(&url), 400),
        (client.post(&url).body("{"), 400),
        (client.post(&url).json(&json!({"method":"tools/list"})), 400),
        (client.post(&url).body("x".repeat(513)), 413),
    ] {
        assert_eq!(request.send().await.unwrap().status(), status);
    }
    let (first, second) = tokio::join!(initialize(&client, &url), initialize(&client, &url));
    let (active, rejected) = if first.status() == 200 {
        (first, second)
    } else {
        (second, first)
    };
    assert_eq!(active.status(), 200);
    assert_eq!(rejected.status(), 503);
    assert_eq!(server.session_count(), 1);
    let id = active.headers()["mcp-session-id"].to_str().unwrap();
    let invalid_media = client
        .get(&url)
        .header("mcp-session-id", id)
        .header(header::ACCEPT, "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(invalid_media.status(), 406);
    assert_eq!(overview(&client, &url, id).await["files"], 0);
    fs::write(root.join("new.rs"), "pub struct New;").unwrap();
    build(root);
    assert_eq!(overview(&client, &url, id).await["files"], 1);
    for expected in [204, 404] {
        let response = client
            .delete(&url)
            .header("mcp-session-id", id)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
    }
    assert_eq!(server.session_count(), 0);
    server.stop().await.unwrap();
}

#[tokio::test]
async fn idle_eviction_and_shutdown_close_active_streams_and_slow_bodies() {
    let dir = tempdir_in(".").unwrap();
    let index = build(dir.path());
    assert!(
        HttpServer::start(
            index.clone(),
            HttpOptions {
                idle_timeout: Duration::ZERO,
                ..Default::default()
            }
        )
        .await
        .is_err()
    );
    let server = HttpServer::start(
        index,
        HttpOptions {
            idle_timeout: Duration::from_millis(300),
            max_sessions: 1,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let url = server.url();
    let client = Client::new();
    let first = initialize(&client, &url).await;
    let id = first.headers()["mcp-session-id"].to_str().unwrap();
    timeout(Duration::from_secs(5), async {
        while server.session_count() > 0 {
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        client
            .get(&url)
            .header("mcp-session-id", id)
            .send()
            .await
            .unwrap()
            .status(),
        400
    );

    let active = initialize(&client, &url).await;
    let stream = client
        .get(&url)
        .header("mcp-session-id", &active.headers()["mcp-session-id"])
        .header(header::ACCEPT, "text/event-stream")
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), 200);
    let duplicate = client
        .get(&url)
        .header("mcp-session-id", &active.headers()["mcp-session-id"])
        .header(header::ACCEPT, "text/event-stream")
        .send()
        .await
        .unwrap();
    assert_eq!(duplicate.status(), 409);
    let mut slow = TcpStream::connect(("127.0.0.1", server.port()))
        .await
        .unwrap();
    slow.write_all(
        format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Length: 100\r\n\r\n{{",
            server.port()
        )
        .as_bytes(),
    )
    .await
    .unwrap();
    timeout(Duration::from_secs(3), server.stop())
        .await
        .unwrap()
        .unwrap();
    assert!(client.get(&url).send().await.is_err());
}
