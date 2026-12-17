//! The only HTTP listener is on a random IPv4 loopback port. The launch
//! capability travels in the fragment, never in HTTP URLs or cookies.
use crate::{
    network::Node,
    protocol::{MAX_PACKET, string},
};
use anyhow::Result;
use axum::{
    Json, Router,
    body::Body,
    extract::{
        DefaultBodyLimit, Path, Request, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value as V, json};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};
use tokio::{
    sync::{Notify, broadcast},
    time::{Duration, timeout},
};

#[derive(Clone)]
pub struct Ui {
    pub node: Node,
    pub host: String,
    pub token: String,
    pub quit: Arc<Notify>,
    pub last_seen: Arc<Mutex<Instant>>,
}
impl Ui {
    fn matches(&self, value: &str) -> bool {
        value.len() == self.token.len()
            && Sha256::digest(value.as_bytes()) == Sha256::digest(self.token.as_bytes())
    }
    fn touch(&self) {
        *self.last_seen.lock().unwrap() = Instant::now()
    }
}
pub fn router(ui: Ui) -> Router {
    Router::new()
        .route("/", get(|| async { file("index.html") }))
        .route(
            "/{file}",
            get(|Path(name): Path<String>| async move { file(&name) }),
        )
        .route("/audio", get(audio))
        .route(
            "/api/{action}",
            post(api).layer(DefaultBodyLimit::max(MAX_PACKET * 2)),
        )
        .route(
            "/api/init",
            post(|ui: State<Ui>, j: Json<V>| async move { api(ui, Path("init".into()), j).await })
                .layer(DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .layer(middleware::from_fn_with_state(ui.clone(), guard))
        .with_state(ui)
}
async fn guard(State(ui): State<Ui>, req: Request, next: Next) -> Response {
    {
        let field = |k: &str| {
            req.headers()
                .get(k)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
        };
        let path = req.uri().path();
        if field("host") != ui.host
            || ((path.starts_with("/api/") || path == "/audio")
                && field("origin") != format!("http://{}", ui.host))
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        if path.starts_with("/api/") {
            if !ui.matches(field("x-cove")) {
                return StatusCode::UNAUTHORIZED.into_response();
            }
            ui.touch();
        }
    }
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(
        "cross-origin-resource-policy",
        HeaderValue::from_static("same-origin"),
    );
    h.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), geolocation=(), microphone=(self)"),
    );
    h.insert(header::CONTENT_SECURITY_POLICY,HeaderValue::from_str(&format!("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws://{}; worker-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; object-src 'none'",ui.host)).unwrap());
    res
}
fn file(name: &str) -> Response {
    macro_rules! files{
        ($($n:literal),*)=>{match name{
            $($n=>include_str!(concat!("../public/",$n)),)*
            _=>return StatusCode::NOT_FOUND.into_response()
        }}
    }
    if name == "notices.txt" {
        return (
            [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            Body::from(concat!(
                include_str!("../THIRD-PARTY.txt"),
                "\n",
                include_str!("../THIRD-PARTY-RUST.txt")
            )),
        )
            .into_response();
    }
    let text = files!(
        "index.html",
        "app.mjs",
        "icons.mjs",
        "hpke.mjs",
        "crypto.mjs",
        "protocol.mjs",
        "store.mjs",
        "sync.mjs",
        "voice.mjs",
        "audio.js",
        "cove.css",
        "mark.svg"
    );
    let mime = match name {
        "index.html" => "text/html; charset=utf-8",
        "mark.svg" => "image/svg+xml",
        "cove.css" => "text/css; charset=utf-8",
        _ => "text/javascript; charset=utf-8",
    };
    ([(header::CONTENT_TYPE, mime)], Body::from(text)).into_response()
}

async fn handle(ui: &Ui, action: String, mut d: V) -> Result<V> {
    match action.as_str() {
        "rpc" => {
            ui.node
                .rpc(
                    string(&d["url"])?.into(),
                    string(&d["action"])?.into(),
                    d["data"].take(),
                )
                .await
        }
        "quit" => {
            ui.quit.notify_one();
            Ok(json!({"ok":true}))
        }
        "ping" => Ok(json!({"online":ui.node.online()})),
        _ => ui.node.private(action, d).await,
    }
}
async fn api(State(ui): State<Ui>, Path(action): Path<String>, Json(data): Json<V>) -> Response {
    match handle(&ui, action, data).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => {
            let message = e.to_string();
            let status =
                if message.starts_with("Peer declined:") || message.starts_with("Unapproved") {
                    StatusCode::FORBIDDEN
                } else {
                    StatusCode::BAD_REQUEST
                };
            (status, Json(json!({"error":message}))).into_response()
        }
    }
}
async fn audio(State(ui): State<Ui>, upgrade: WebSocketUpgrade) -> Response {
    upgrade
        .max_message_size(1024)
        .max_frame_size(1024)
        .on_upgrade(move |socket| voice(ui, socket))
}
async fn voice(ui: Ui, mut socket: WebSocket) {
    let Ok(Some(Ok(Message::Text(token)))) = timeout(Duration::from_secs(4), socket.recv()).await
    else {
        return;
    };
    if !ui.matches(token.as_str()) {
        return;
    }
    let Some(mut incoming) = ui.node.join_audio() else {
        return;
    };
    if socket.send(Message::Text("ready".into())).await.is_ok() {
        loop {
            tokio::select! {
                packet=socket.recv()=>match packet{
                    Some(Ok(Message::Binary(frame)))=>ui.node.transmit(frame),
                    Some(Ok(Message::Ping(_)|Message::Pong(_)))=>{},
                    _=>break
                },
                frame=incoming.recv()=>match frame{
                    Ok(bytes)=>if socket.send(Message::Binary(bytes)).await.is_err(){break},
                    Err(broadcast::error::RecvError::Lagged(_))=>continue,
                    Err(_)=>break
                }
            }
        }
    }
    ui.node.leave_audio();
}
