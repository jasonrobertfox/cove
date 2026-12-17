use anyhow::{Result, anyhow, ensure};
use iroh::{
    Endpoint, EndpointAddr, EndpointId, SecretKey,
    endpoint::{Connection, presets},
};
use std::net::Ipv4Addr;

const ALPN: &[u8] = b"cove/chat/2";

pub fn parse_peer(url: &str) -> Result<(EndpointId, Option<u16>)> {
    let rest = url
        .strip_prefix("cove:")
        .ok_or_else(|| anyhow!("Invalid Cove address"))?;
    let (hex, port) = match rest.split_once('~') {
        Some((hex, p)) => {
            let port = p.parse::<u16>()?;
            ensure!(port >= 1024 && port.to_string() == p, "Bad test port");
            (hex, Some(port))
        }
        None => (rest, None),
    };
    ensure!(
        hex.len() == 64
            && hex
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "Invalid device ID"
    );
    let peer = EndpointId::from_bytes(&hex::decode(hex)?.try_into().unwrap())?;
    Ok((peer, port))
}
pub fn address(id: EndpointId, port: Option<u16>) -> String {
    let mut url = format!("cove:{}", hex::encode(id.as_bytes()));
    if let Some(p) = port {
        url.push_str(&format!("~{p}"));
    }
    url
}
pub async fn bind(key: [u8; 32], port: Option<u16>, relay_only: bool) -> Result<Endpoint> {
    let builder = match port {
        Some(p) => Endpoint::builder(presets::Minimal)
            .clear_ip_transports()
            .bind_addr(format!("127.0.0.1:{p}"))?,
        None if relay_only => Endpoint::builder(presets::N0).clear_ip_transports(),
        None => Endpoint::builder(presets::N0),
    };
    Ok(builder
        .secret_key(SecretKey::from_bytes(&key))
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await?)
}
async fn dial(endpoint: &Endpoint, url: &str, local: bool) -> Result<Connection> {
    let (id, port) = parse_peer(url)?;
    ensure!(
        port.is_some() == local && id != endpoint.id(),
        "Invalid peer"
    );
    let mut addr = EndpointAddr::new(id);
    if let Some(port) = port {
        addr = addr.with_ip_addr((Ipv4Addr::LOCALHOST, port).into())
    }
    Ok(endpoint.connect(addr, ALPN).await?)
}

use crate::{
    protocol::{MAX_PACKET, string},
    store::Store,
};
use axum::body::Bytes;
use serde_json::{Value as V, json};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Semaphore, broadcast};
use tokio::time::timeout;

const REQUEST: usize = MAX_PACKET + 32768;
const RESPONSE: usize = MAX_PACKET * 2;
pub const AUDIO_SIZE: usize = 640;

#[derive(Clone)]
pub struct Node(Arc<Inner>);
struct Inner {
    url: String,
    local: bool,
    endpoint: Endpoint,
    db: Mutex<Store>,
    peers: Mutex<HashMap<String, Connection>>,
    streams: Arc<Semaphore>,
    audio: broadcast::Sender<Bytes>,
    speaker: AtomicBool,
    in_call: RwLock<HashSet<String>>,
}

impl Node {
    pub fn new(db: Store, endpoint: Endpoint, local: bool) -> Self {
        let url = db.url().to_string();
        Self(Arc::new(Inner {
            url,
            db: Mutex::new(db),
            local,
            endpoint,
            peers: Mutex::default(),
            streams: Arc::new(Semaphore::new(32)),
            audio: broadcast::channel(48).0,
            speaker: AtomicBool::new(false),
            in_call: RwLock::default(),
        }))
    }
    pub fn online(&self) -> bool {
        self.0.local || self.0.endpoint.addr().relay_urls().next().is_some()
    }
    pub async fn close(&self) {
        self.0.endpoint.close().await
    }
    async fn store(
        &self,
        source: Option<String>,
        private: bool,
        action: String,
        data: V,
    ) -> Result<V> {
        let node = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = node
                .0
                .db
                .lock()
                .map_err(|_| anyhow!("Storage unavailable"))?;
            let result = if private {
                db.private(&action, &data)
            } else {
                db.rpc(source.as_deref(), &action, &data)
            };
            *node.0.in_call.write().unwrap() = db.voice_targets().into_iter().collect();
            result
        })
        .await?
    }
    pub async fn private(&self, action: String, data: V) -> Result<V> {
        self.store(None, true, action, data).await
    }
    fn peer(&self, url: &str) -> Option<Connection> {
        self.0
            .peers
            .lock()
            .unwrap()
            .get(url)
            .filter(|c| c.close_reason().is_none())
            .cloned()
    }
    fn remember(&self, url: String, conn: Connection) {
        let mut peers = self.0.peers.lock().unwrap();
        peers.retain(|_, c| c.close_reason().is_none());
        if peers.len() < 48 && !peers.contains_key(&url) {
            peers.insert(url, conn);
        }
    }
    pub async fn rpc(&self, url: String, action: String, data: V) -> Result<V> {
        if url == self.0.url {
            return self.store(None, false, action, data).await;
        }
        let conn = match self.peer(&url) {
            Some(c) => c,
            None => {
                let c = timeout(
                    Duration::from_secs(12),
                    dial(&self.0.endpoint, &url, self.0.local),
                )
                .await
                .map_err(|_| {
                    anyhow!("The other computer is unreachable. Check that Cove is open.")
                })?
                .map_err(|_| anyhow!("Could not connect. Keep Cove open on both computers."))?;
                self.remember(url.clone(), c.clone());
                self.listen(c.clone());
                c
            }
        };
        let req = serde_json::to_vec(&json!({"source":self.0.url,"action":action,"data":data}))?;
        ensure!(req.len() <= REQUEST, "Request too large");
        let response = timeout(
            Duration::from_secs(if action == "read" { 110 } else { 30 }),
            async {
                let (mut send, mut recv) = conn.open_bi().await?;
                send.write_all(&req).await?;
                send.finish()?;
                let raw = recv.read_to_end(RESPONSE).await?;
                Ok::<V, anyhow::Error>(serde_json::from_slice(&raw)?)
            },
        )
        .await;
        let mut reply = match response {
            Ok(Ok(r)) => r,
            _ => {
                self.0.peers.lock().unwrap().remove(&url);
                anyhow::bail!("Connection interrupted. Retrying…")
            }
        };
        if let Some(e) = reply["error"].as_str() {
            anyhow::bail!("Peer declined: {}", e.chars().take(140).collect::<String>())
        }
        ensure!(reply["data"].is_object(), "Invalid peer response");
        Ok(reply["data"].take())
    }
    // Even when the transport is encrypted, a peer is untrusted. Only the
    // device ID authenticated by QUIC can claim a matching roster entry.
    async fn serve(
        &self,
        conn: &Connection,
        mut send: iroh::endpoint::SendStream,
        mut recv: iroh::endpoint::RecvStream,
    ) -> Result<()> {
        let raw = recv.read_to_end(REQUEST).await?;
        let mut q: V = serde_json::from_slice(&raw)?;
        let source = string(&q["source"])?.to_owned();
        let (id, port) = parse_peer(&source)?;
        ensure!(
            id == conn.remote_id() && id != self.0.endpoint.id() && port.is_some() == self.0.local,
            "Wrong device"
        );
        let action = string(&q["action"])?.to_owned();
        ensure!(action.len() <= 16, "Invalid action");
        let result = self
            .store(
                Some(source.clone()),
                false,
                action.clone(),
                q["data"].take(),
            )
            .await;
        let reply = match result {
            Ok(data) => {
                if action == "sync" && data["removed"] != true {
                    self.remember(source, conn.clone())
                }
                json!({"data":data})
            }
            Err(e) => {
                let msg = if matches!(action.as_str(), "apply" | "withdraw" | "status") {
                    e.to_string()
                } else {
                    "Request refused".into()
                };
                json!({"error":msg})
            }
        };
        let bytes = serde_json::to_vec(&reply)?;
        ensure!(bytes.len() <= RESPONSE, "Response too large");
        send.write_all(&bytes).await?;
        send.finish()?;
        Ok(())
    }
    fn listen(&self, conn: Connection) {
        let node = self.clone();
        tokio::spawn(async move {
            let remote = address(conn.remote_id(), None);
            loop {
                tokio::select! {
                    frame=conn.read_datagram()=>{
                        let Ok(frame)=frame else{break};
                        if frame.len()!=AUDIO_SIZE || !node.0.speaker.load(Ordering::Relaxed){continue}
                        if !node.0.in_call.read().unwrap().iter().any(|s|s.starts_with(&remote)){continue}
                        let mut out=Vec::with_capacity(32+AUDIO_SIZE);
                        out.extend_from_slice(conn.remote_id().as_bytes());
                        out.extend_from_slice(&frame);
                        let _=node.0.audio.send(out.into());
                    },
                    stream=conn.accept_bi()=>{
                        let Ok((send,recv))=stream else{break};
                        let Ok(permit)=node.0.streams.clone().try_acquire_owned() else{continue};
                        let peer=conn.clone();
                        let server=node.clone();
                        tokio::spawn(async move{
                            let _permit=permit;
                            let _=timeout(Duration::from_secs(35),server.serve(&peer,send,recv)).await;
                        });
                    }
                }
            }
        });
    }
    pub async fn accept(&self) {
        let slots = Arc::new(Semaphore::new(48));
        while let Some(incoming) = self.0.endpoint.accept().await {
            let Ok(permit) = slots.clone().try_acquire_owned() else {
                incoming.refuse();
                continue;
            };
            let node = self.clone();
            tokio::spawn(async move {
                let _permit = permit;
                if let Ok(Ok(conn)) = timeout(Duration::from_secs(10), incoming).await {
                    node.listen(conn.clone());
                    conn.closed().await;
                }
            });
        }
    }
    pub fn join_audio(&self) -> Option<broadcast::Receiver<Bytes>> {
        if self.0.speaker.swap(true, Ordering::SeqCst) {
            return None;
        }
        Some(self.0.audio.subscribe())
    }
    pub fn leave_audio(&self) {
        self.0.speaker.store(false, Ordering::SeqCst)
    }
    pub fn transmit(&self, frame: Bytes) {
        if frame.len() != AUDIO_SIZE {
            return;
        }
        for url in self.0.in_call.read().unwrap().iter() {
            if let Some(conn) = self.peer(url) {
                let _ = conn.send_datagram(frame.clone());
            }
        }
    }
}
