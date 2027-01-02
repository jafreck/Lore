use crate::{VERSIONS, dispatch, error};
use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode, header},
    response::{IntoResponse, Response, Sse, sse::Event},
};
use futures_util::stream;
use lore::Index;
use serde_json::Value;
use std::{
    collections::HashMap,
    convert::Infallible,
    io,
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::watch,
    task::JoinHandle,
    time::{Instant, interval},
};
use uuid::Uuid;

const SESSION_ID: &str = "mcp-session-id";

/// Streamable HTTP limits. The bind address and `/mcp` endpoint are fixed.
#[derive(Debug, Clone)]
pub struct HttpOptions {
    /// Use zero to have the OS choose an available port.
    pub port: u16,
    pub max_request_bytes: usize,
    pub max_sessions: usize,
    pub idle_timeout: Duration,
}

impl Default for HttpOptions {
    fn default() -> Self {
        Self {
            port: 0,
            max_request_bytes: 4 * 1024 * 1024,
            max_sessions: 32,
            idle_timeout: Duration::from_secs(30 * 60),
        }
    }
}

struct Session {
    last_active: Instant,
    // Dropping the sender on deletion, eviction or shutdown ends all GET streams.
    streams: watch::Sender<()>,
}

struct Host {
    index: Index,
    options: HttpOptions,
    sessions: Mutex<HashMap<String, Session>>,
    shutdown: watch::Receiver<()>,
}

impl Host {
    fn allowed(&self, authority: &str) -> bool {
        let port = self.options.port;
        authority == format!("127.0.0.1:{port}")
            || authority.eq_ignore_ascii_case(&format!("localhost:{port}"))
    }

    fn evict(&self) {
        self.sessions
            .lock()
            .unwrap()
            .retain(|_, session| session.last_active.elapsed() < self.options.idle_timeout);
    }

    fn touch(&self, id: &str) -> bool {
        let mut sessions = self.sessions.lock().unwrap();
        let Some(session) = sessions.get_mut(id) else {
            return false;
        };
        session.last_active = Instant::now();
        true
    }
}

/// Running loopback server. Dropping the handle requests shutdown; [`Self::stop`]
/// additionally waits for active responses to finish and the socket to close.
pub struct HttpServer {
    host: Arc<Host>,
    shutdown: watch::Sender<()>,
    task: JoinHandle<io::Result<()>>,
}

impl HttpServer {
    pub async fn start(index: Index, mut options: HttpOptions) -> io::Result<Self> {
        if options.idle_timeout.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "idle_timeout must be positive",
            ));
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, options.port)).await?;
        options.port = listener.local_addr()?.port();
        let (shutdown, mut stopped) = watch::channel(());
        let host = Arc::new(Host {
            index,
            options,
            sessions: Mutex::default(),
            shutdown: stopped.clone(),
        });
        let app = Router::new().fallback(handle).with_state(host.clone());
        let cleanup = host.clone();
        let task = tokio::spawn(async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    let period = (cleanup.options.idle_timeout / 2)
                        .clamp(Duration::from_millis(10), Duration::from_secs(60));
                    let mut sweep = interval(period);
                    loop {
                        tokio::select! {
                            _ = stopped.changed() => break,
                            _ = sweep.tick() => cleanup.evict(),
                        }
                    }
                    cleanup.sessions.lock().unwrap().clear();
                })
                .await
        });
        Ok(Self {
            host,
            shutdown,
            task,
        })
    }

    pub fn port(&self) -> u16 {
        self.host.options.port
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/mcp", self.port())
    }

    pub fn session_count(&self) -> usize {
        self.host.sessions.lock().unwrap().len()
    }

    pub async fn stop(self) -> io::Result<()> {
        drop(self.shutdown);
        self.task.await?
    }
}

fn failure(status: StatusCode, message: &str) -> Response {
    (status, Json(error(Value::Null, -32000, message))).into_response()
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

async fn handle(State(host): State<Arc<Host>>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    if parts.headers.get_all(header::HOST).iter().count() != 1
        || !header_str(&parts.headers, "host").is_some_and(|h| host.allowed(h))
    {
        return failure(StatusCode::FORBIDDEN, "Forbidden Host header");
    }
    if parts.headers.contains_key(header::ORIGIN)
        && !header_str(&parts.headers, "origin")
            .and_then(|s| s.strip_prefix("http://"))
            .is_some_and(|h| host.allowed(h))
    {
        return failure(StatusCode::FORBIDDEN, "Forbidden Origin header");
    }
    if parts.uri.path() != "/mcp" {
        return failure(StatusCode::NOT_FOUND, "Not found");
    }
    if let Some(version) = header_str(&parts.headers, "mcp-protocol-version")
        && !VERSIONS.contains(&version)
    {
        return failure(StatusCode::BAD_REQUEST, "Unsupported protocol version");
    }
    let accept = header_str(&parts.headers, "accept").unwrap_or_default();
    let id = header_str(&parts.headers, SESSION_ID).unwrap_or_default();
    match parts.method {
        Method::DELETE => {
            return if host.sessions.lock().unwrap().remove(id).is_some() {
                StatusCode::NO_CONTENT.into_response()
            } else {
                StatusCode::NOT_FOUND.into_response()
            };
        }
        Method::GET => {
            let mut sessions = host.sessions.lock().unwrap();
            let Some(session) = sessions.get_mut(id) else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            if !accept.contains("text/event-stream") {
                return failure(
                    StatusCode::NOT_ACCEPTABLE,
                    "Client must accept text/event-stream",
                );
            }
            if session.streams.receiver_count() != 0 {
                return failure(
                    StatusCode::CONFLICT,
                    "Only one SSE stream is allowed per session",
                );
            }
            session.last_active = Instant::now();
            let mut closed = session.streams.subscribe();
            let stream = stream::once(async move {
                let _ = closed.changed().await;
                Ok::<_, Infallible>(Event::default().comment("closed"))
            });
            return Sse::new(stream)
                .keep_alive(Default::default())
                .into_response();
        }
        Method::POST => {}
        _ => return StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
    let mut stopped = host.shutdown.clone();
    let bytes = tokio::select! {
        _ = stopped.changed() => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
        result = to_bytes(body, host.options.max_request_bytes) => match result {
            Ok(data) => data,
            Err(_) => return failure(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"),
        }
    };
    let Ok(request) = serde_json::from_slice::<Value>(&bytes) else {
        return failure(StatusCode::BAD_REQUEST, "Bad Request: invalid JSON body");
    };
    // Re-check after reading the entire body: a slow POST can outlive its session.
    let mut initialized = host.touch(id);
    let creating = !parts.headers.contains_key(SESSION_ID) && request["method"] == "initialize";
    if !initialized && !creating {
        return failure(
            StatusCode::BAD_REQUEST,
            "Bad Request: missing or unknown session ID",
        );
    }
    if initialized && request["method"] == "initialize" {
        return failure(StatusCode::BAD_REQUEST, "Server already initialized");
    }
    if !accept.contains("application/json") || !accept.contains("text/event-stream") {
        return failure(
            StatusCode::NOT_ACCEPTABLE,
            "Client must accept application/json and text/event-stream",
        );
    }
    if !header_str(&parts.headers, "content-type").is_some_and(|value| {
        value
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .eq_ignore_ascii_case("application/json")
    }) {
        return failure(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Expected application/json",
        );
    }
    let Some(reply) = dispatch(&host.index, request, &mut initialized).await else {
        return StatusCode::ACCEPTED.into_response();
    };
    let event = Event::default().event("message").data(reply.to_string());
    let mut response =
        Sse::new(stream::once(async move { Ok::<_, Infallible>(event) })).into_response();
    if creating && initialized {
        host.evict();
        let mut sessions = host.sessions.lock().unwrap();
        if sessions.len() >= host.options.max_sessions || stopped.has_changed().is_err() {
            return failure(StatusCode::SERVICE_UNAVAILABLE, "Maximum sessions reached");
        }
        let id = Uuid::new_v4().to_string();
        response
            .headers_mut()
            .insert(SESSION_ID, id.parse().unwrap());
        sessions.insert(
            id,
            Session {
                last_active: Instant::now(),
                streams: watch::channel(()).0,
            },
        );
    }
    response
}
