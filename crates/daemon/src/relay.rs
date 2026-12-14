//! Relay transport for the remote RPC peers, built on the shared
//! `relay-client` crate. This module manages multiple remote peers (e.g. Phone
//! A, Phone B) communicating over endpoint 1 and demultiplexes by an
//! auto-incrementing `peerId`.

mod codec;
pub(crate) mod encryption;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::Result;
use relay_client::{Client, ClientHandler, memory::MemoryStore, relay_frame::Endpoint};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use self::codec::{Frame, RelayCodec};
use crate::{
    acp_agent,
    agent_rpc::{self, AgentService, PeerSkills},
    app_data::{self, AppPaths},
    awake,
    peer::Peer,
    push,
    render_skills::SkillSelection,
};

const HOST_DEVICE_ID: &str = "host";

/// Devices that haven't attached for this long no longer get the pushes of
/// scheduled runs: they were likely replaced, uninstalled or paired elsewhere.
const BROADCAST_PUSH_MAX_IDLE_SECS: u64 = 30 * 24 * 60 * 60;

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn endpoint_url(relay_url: &str, relay_id: &str) -> String {
    relay_client::transport::endpoint_url(relay_url, relay_id, Endpoint::One, HOST_DEVICE_ID)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteDevice {
    pub(crate) peer_id: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) fcm_token: Option<String>,
    /// Unix seconds of the latest `peer_attach`.
    #[serde(default)]
    pub(crate) attached_at: Option<u64>,
}

fn load_persisted_peers(path: &Path) -> HashMap<String, RemoteDevice> {
    let Ok(content) = std::fs::read_to_string(path) else {
        return HashMap::new();
    };
    let mut peers: HashMap<String, RemoteDevice> =
        serde_json::from_str(&content).unwrap_or_default();
    // Devices saved before `attachedAt` existed count from now, so an upgrade
    // doesn't stop their pushes at once.
    let now = unix_now();
    let mut filled = false;
    for device in peers.values_mut().filter(|d| d.attached_at.is_none()) {
        device.attached_at = Some(now);
        filled = true;
    }
    if filled {
        save_persisted_peers(Some(path), &peers);
    }
    peers
}

fn save_persisted_peers(path: Option<&Path>, map: &HashMap<String, RemoteDevice>) {
    let Some(path) = path else {
        return;
    };
    if let Ok(content) = serde_json::to_string_pretty(map) {
        let _ = app_data::write_file_atomic(path, content);
    }
}

/// One message for the relay client.
#[derive(Debug)]
pub(crate) struct Outbound {
    message: Value,
    /// Raw bytes attached to a reply, carried as a binary frame.
    bytes: Option<Vec<u8>>,
    target_device_id: Option<String>,
    /// Replies to an ephemeral request skip Relay storage, like the request
    /// did.
    ephemeral: bool,
    /// Optional latest-wins coalescing key for ephemeral frames (e.g. live
    /// screen streams).
    replace_key: Option<String>,
}

type OutboundSender = tokio::sync::mpsc::UnboundedSender<Outbound>;

/// Ephemeral requests by `(peerId, JSON-encoded id)`, until their final reply.
type EphemeralCalls = Arc<Mutex<HashSet<(u64, String)>>>;

/// Events and the final reply to an ephemeral request are ephemeral too; the
/// final reply forgets the request.
fn take_ephemeral_reply(calls: &EphemeralCalls, peer_id: u64, message: &Value) -> bool {
    if message.get("method").is_some() {
        return false;
    }
    let Some(id) = message.get("id") else {
        return false;
    };
    let key = (peer_id, id.to_string());
    let mut calls = calls.lock().expect("lock poisoned");
    if message.get("event").is_some() {
        calls.contains(&key)
    } else {
        calls.remove(&key)
    }
}

/// Push tokens of the devices that attached within
/// `BROADCAST_PUSH_MAX_IDLE_SECS`.
fn recent_tokens(devices: &HashMap<String, RemoteDevice>, now: u64) -> Vec<String> {
    let since = now.saturating_sub(BROADCAST_PUSH_MAX_IDLE_SECS);
    devices
        .values()
        .filter(|device| device.attached_at.is_some_and(|at| at >= since))
        .filter_map(|device| device.fcm_token.clone())
        .collect()
}

/// Manages multiple remote peers multiplexed over a single relay connection.
/// Allocates auto-increment `peerId` to connected devices and tags/filters
/// messages. Reaches every device, for sessions no device started (scheduled
/// runs).
#[derive(Clone)]
struct Broadcaster {
    devices: Arc<Mutex<HashMap<String, RemoteDevice>>>,
    peers: Arc<Mutex<HashMap<u64, (Peer, PeerSkills)>>>,
    push_client: reqwest::Client,
    push_host: String,
}

impl Broadcaster {
    /// Pushes to every device that registered a push token and attached
    /// recently (`BROADCAST_PUSH_MAX_IDLE_SECS`); `task_id` marks
    /// the run of a scheduled task.
    fn push(&self, kind: push::PushKind, agent: &str, session_id: &str, task_id: Option<&str>) {
        let tokens = recent_tokens(&self.devices.lock().expect("lock poisoned"), unix_now());
        for token in tokens {
            let client = self.push_client.clone();
            let host = self.push_host.clone();
            let agent = agent.to_owned();
            let session_id = session_id.to_owned();
            let task_id = task_id.map(str::to_owned);
            tokio::spawn(async move {
                push::send(
                    &client,
                    &token,
                    &host,
                    kind,
                    &agent,
                    &session_id,
                    task_id.as_deref(),
                )
                .await;
            });
        }
    }

    /// Notifies every device that attached since the daemon started.
    fn notify(&self, method: &str, params: &Value) {
        let peers: Vec<Peer> = self
            .peers
            .lock()
            .expect("lock poisoned")
            .values()
            .map(|(peer, _)| peer.clone())
            .collect();
        for peer in peers {
            peer.notify(method, params.clone());
        }
    }
}

pub struct RemotePeerManager {
    service: AgentService,
    outbound_tx: OutboundSender,
    peers_file: Option<PathBuf>,
    devices: Arc<Mutex<HashMap<String, RemoteDevice>>>,
    peers: Arc<Mutex<HashMap<u64, (Peer, PeerSkills)>>>,
    /// Peers reported offline by Relay presence; skipped by broadcast
    /// notifications so they don't pile up in Relay storage while disconnected.
    disconnected_peers: Arc<Mutex<HashSet<u64>>>,
    ephemeral_calls: EphemeralCalls,
    next_peer_id: Arc<AtomicU64>,
    push_client: reqwest::Client,
    /// `push::host_key` of the pairing ID, sent with every push.
    push_host: String,
    /// Skills of the latest attach, for sessions no device started (scheduled
    /// runs).
    latest_skills: Arc<Mutex<SkillSelection>>,
}

impl RemotePeerManager {
    pub fn new(
        paths: &AppPaths,
        service: AgentService,
        outbound_tx: OutboundSender,
        relay_id: &str,
    ) -> Self {
        let peers_file = paths.peers_file();
        let initial_devices = load_persisted_peers(&peers_file);
        Self {
            peers_file: Some(peers_file),
            push_host: push::host_key(relay_id),
            ..Self::with_devices(service, outbound_tx, initial_devices)
        }
    }

    pub fn with_devices(
        service: AgentService,
        outbound_tx: OutboundSender,
        initial_dev_map: HashMap<String, RemoteDevice>,
    ) -> Self {
        let max_id = initial_dev_map
            .values()
            .map(|device| device.peer_id)
            .max()
            .unwrap_or(0);
        Self {
            service,
            outbound_tx,
            peers_file: None,
            devices: Arc::new(Mutex::new(initial_dev_map)),
            peers: Arc::default(),
            disconnected_peers: Arc::default(),
            ephemeral_calls: Arc::default(),
            next_peer_id: Arc::new(AtomicU64::new(max_id + 1)),
            push_client: reqwest::Client::new(),
            push_host: String::new(),
            latest_skills: Arc::default(),
        }
    }

    pub fn get_or_create_peer(&self, peer_id: u64) -> Peer {
        self.peer_entry(peer_id).0
    }

    fn peer_entry(&self, peer_id: u64) -> (Peer, PeerSkills) {
        let mut peers = self.peers.lock().expect("lock poisoned");
        if let Some(entry) = peers.get(&peer_id) {
            return entry.clone();
        }

        let outbound_tx = self.outbound_tx.clone();
        let devices = self.devices.clone();
        let disconnected_peers = self.disconnected_peers.clone();
        let ephemeral_calls = self.ephemeral_calls.clone();
        let peer = Peer::new(move |mut message, bytes, replace_key| {
            if message.get("id").is_none()
                && disconnected_peers
                    .lock()
                    .expect("lock poisoned")
                    .contains(&peer_id)
            {
                return;
            }
            awake::record_activity();
            let ephemeral = take_ephemeral_reply(&ephemeral_calls, peer_id, &message);
            if let Value::Object(ref mut map) = message {
                map.insert("peerId".to_string(), json!(peer_id));
            }
            let target_device_id = devices.lock().ok().and_then(|devs| {
                devs.iter()
                    .find(|(_, d)| d.peer_id == peer_id)
                    .map(|(k, _)| k.clone())
            });
            let outbound = Outbound {
                message,
                bytes,
                target_device_id,
                ephemeral,
                replace_key,
            };
            if outbound_tx.send(outbound).is_err() {
                tracing::info!("Relay client stopped; peer {peer_id} message dropped");
            }
        });
        let skills = PeerSkills::default();
        self.service.attach_with_push(
            &peer,
            peer_id,
            Some(self.push_handler(peer_id)),
            skills.clone(),
        );
        peers.insert(peer_id, (peer.clone(), skills.clone()));
        (peer, skills)
    }

    pub(crate) fn on_device_connected(&self, device_id: &str) {
        if let Some(peer_id) = self.device_peer_id(device_id) {
            self.disconnected_peers
                .lock()
                .expect("lock poisoned")
                .remove(&peer_id);
            self.reset_peer_state(peer_id);
        }
    }

    pub(crate) fn on_device_disconnected(&self, device_id: &str) {
        if let Some(peer_id) = self.device_peer_id(device_id) {
            self.disconnected_peers
                .lock()
                .expect("lock poisoned")
                .insert(peer_id);
            self.reset_peer_state(peer_id);
        }
    }

    fn device_peer_id(&self, device_id: &str) -> Option<u64> {
        self.devices
            .lock()
            .expect("lock poisoned")
            .get(device_id)
            .map(|device| device.peer_id)
    }

    fn reset_peer_state(&self, peer_id: u64) {
        self.service.stop_screen_streams(peer_id);
        self.service.unsubscribe_peer(peer_id);
    }

    fn broadcaster(&self) -> Broadcaster {
        Broadcaster {
            devices: self.devices.clone(),
            peers: self.peers.clone(),
            push_client: self.push_client.clone(),
            push_host: self.push_host.clone(),
        }
    }

    fn push_handler(&self, peer_id: u64) -> crate::agent_rpc::PeerPush {
        let devices = self.devices.clone();
        let client = self.push_client.clone();
        let host = self.push_host.clone();
        Arc::new(move |kind, agent, session_id| {
            let token = devices.lock().ok().and_then(|devs| {
                devs.values()
                    .find(|d| d.peer_id == peer_id)
                    .and_then(|d| d.fcm_token.clone())
            });
            let Some(token) = token else { return };
            let client = client.clone();
            let host = host.clone();
            let agent = agent.to_owned();
            let session_id = session_id.to_owned();
            tokio::spawn(async move {
                push::send(&client, &token, &host, kind, &agent, &session_id, None).await;
            });
        })
    }

    fn resolve_peer_id(
        &self,
        device_id: &str,
        requested_peer_id: Option<u64>,
        token: Option<&Value>,
    ) -> u64 {
        let mut dev_map = self.devices.lock().expect("lock poisoned");
        let now = unix_now();
        if !device_id.is_empty() {
            if let Some(existing) = dev_map.get_mut(device_id) {
                let peer_id = existing.peer_id;
                let new_token = match token {
                    Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                    Some(Value::Null) => None,
                    _ => existing.fcm_token.clone(),
                };
                existing.fcm_token = new_token;
                existing.attached_at = Some(now);
                save_persisted_peers(self.peers_file.as_deref(), &dev_map);
                return peer_id;
            }
        }
        let assigned = match requested_peer_id {
            Some(id) if id > 0 && !dev_map.values().any(|v| v.peer_id == id) => {
                let next = self.next_peer_id.load(Ordering::SeqCst);
                if id >= next {
                    self.next_peer_id.store(id + 1, Ordering::SeqCst);
                }
                id
            }
            _ => self.next_peer_id.fetch_add(1, Ordering::SeqCst),
        };
        if !device_id.is_empty() {
            let fcm_token = match token {
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                _ => None,
            };
            dev_map.insert(
                device_id.to_string(),
                RemoteDevice {
                    peer_id: assigned,
                    fcm_token,
                    attached_at: Some(now),
                },
            );
            save_persisted_peers(self.peers_file.as_deref(), &dev_map);
        }
        assigned
    }

    pub async fn dispatch(&self, mut payload: Value) {
        awake::record_activity();
        if payload.get("method").and_then(Value::as_str) == Some("peer_attach") {
            self.handle_attach(payload);
            return;
        }

        let peer_id = payload.get("peerId").and_then(Value::as_u64).unwrap_or(1);
        self.disconnected_peers
            .lock()
            .expect("lock poisoned")
            .remove(&peer_id);
        let peer = self.get_or_create_peer(peer_id);
        if let Value::Object(ref mut map) = payload {
            map.remove("peerId");
            if map.remove("ephemeral") == Some(Value::Bool(true))
                && let Some(id) = map.get("id")
            {
                self.ephemeral_calls
                    .lock()
                    .expect("lock poisoned")
                    .insert((peer_id, id.to_string()));
            }
        }
        peer.dispatch(payload).await;
    }

    fn handle_attach(&self, payload: Value) {
        let id = payload.get("id").cloned();
        let params = payload.get("params").cloned().unwrap_or(Value::Null);
        let device_id = params
            .get("deviceId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let requested_peer_id = params.get("peerId").and_then(Value::as_u64);

        let peer_id = self.resolve_peer_id(&device_id, requested_peer_id, params.get("fcmToken"));
        self.disconnected_peers
            .lock()
            .expect("lock poisoned")
            .remove(&peer_id);
        let (_peer, skills) = self.peer_entry(peer_id);
        let (declared, skills_changed, mut result) = agent_rpc::peer_attach(&params);
        *self.latest_skills.lock().expect("lock poisoned") = declared.clone();
        *skills.lock().expect("lock poisoned") = declared;
        if skills_changed {
            self.service.on_process_skills_changed();
        }
        result["peerId"] = json!(peer_id);
        result["deviceId"] = json!(device_id);

        let response = match id {
            Some(req_id) => json!({ "peerId": peer_id, "id": req_id, "result": result }),
            None => json!({ "peerId": peer_id, "method": "peer_attached", "params": result }),
        };
        let target = if device_id.is_empty() {
            None
        } else {
            Some(device_id)
        };
        let _ = self.outbound_tx.send(Outbound {
            message: response,
            bytes: None,
            target_device_id: target,
            ephemeral: false,
            replace_key: None,
        });
    }
}

struct Handler {
    manager: Arc<RemotePeerManager>,
    codec: Arc<RelayCodec>,
}

impl ClientHandler for Handler {
    fn on_payload(&self, payload: Value) {
        let (sender, message) = match self.codec.decode(payload) {
            Ok(decoded) => decoded,
            Err(error) => {
                tracing::warn!("Rejected encrypted relay message: {error:#}");
                return;
            }
        };
        // Bind the RPC peer to the authenticated sender, never the outer Relay
        // route.
        if let Some(sender) = sender {
            let attached = if message.get("method").and_then(Value::as_str) == Some("peer_attach") {
                message.pointer("/params/deviceId").and_then(Value::as_str) == Some(sender.as_str())
            } else {
                let peers = self.manager.devices.lock().expect("lock poisoned");
                peers.get(&sender).is_some_and(|id| {
                    message.get("peerId").and_then(Value::as_u64) == Some(id.peer_id)
                })
            };
            if !attached {
                tracing::warn!("Rejected encrypted RPC with mismatched device identity");
                return;
            }
        }
        let manager = self.manager.clone();
        tokio::spawn(async move {
            manager.dispatch(message).await;
        });
    }

    fn on_peer_connected(&self, device_id: &str) {
        // A reconnecting or socket-replacing peer already dropped its ephemeral
        // calls and will re-open its active session; stop any stale streams and
        // clear old subscriptions from its previous connection.
        self.manager.on_device_connected(device_id);
    }

    fn on_peer_disconnected(&self, device_id: &str) {
        self.manager.on_device_disconnected(device_id);
    }

    fn on_connected(&self) {
        tracing::info!("Connected to relay WebSocket");
        // Ephemeral: only devices online now need to re-attach; a stored copy
        // would reach phones that reconnect later and already attach on
        // connect. Kept for Apps and Relays without presence.
        let _ = self.manager.outbound_tx.send(Outbound {
            message: json!({
                "method": "host_reconnected",
                "params": {}
            }),
            bytes: None,
            target_device_id: None,
            ephemeral: true,
            replace_key: None,
        });
    }

    fn on_disconnected(&self, _error: Option<String>) {
        // Relay client reconnects indefinitely in the background; do not log
        // disconnects or connection errors to avoid flooding logs or disk.
        self.manager.service.stop_all_screen_streams();
        self.manager.service.unsubscribe_all_peers();
    }

    fn on_preempted(&self) {
        self.manager.service.stop_all_screen_streams();
        self.manager.service.unsubscribe_all_peers();
        tracing::info!("Relay connection preempted: another host connection opened");
    }
}

/// Drains any immediately queued outbound messages, coalescing older frames
/// that share the same `(target_device_id, replace_key)` before encoding and
/// encryption, and prioritizing non-replaceable control/RPC replies ahead of
/// replaceable stream frames.
async fn next_outbound(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<Outbound>,
    pending: &mut VecDeque<Outbound>,
) -> Option<Outbound> {
    if pending.is_empty() {
        pending.push_back(rx.recv().await?);
    }
    while let Ok(item) = rx.try_recv() {
        if let Some(key) = item.replace_key.as_deref()
            && let Some(existing) = pending.iter_mut().find(|queued| {
                queued.replace_key.as_deref() == Some(key)
                    && queued.target_device_id == item.target_device_id
            })
        {
            *existing = item;
            continue;
        }
        pending.push_back(item);
    }
    if let Some(idx) = pending.iter().position(|item| item.replace_key.is_none()) {
        return pending.remove(idx);
    }
    pending.pop_front()
}

/// Start the remote RPC transport with the configured relay URL and pairing ID.
pub fn start(
    paths: &AppPaths,
    relay_url: &str,
    relay_id: &str,
    service: &AgentService,
) -> Result<Arc<RemotePeerManager>> {
    let codec = Arc::new(RelayCodec::new(relay_id)?);
    let store = Arc::new(MemoryStore::new());

    // `Peer`'s writer is a sync callback on arbitrary threads; bridge it to
    // the async client through an unbounded channel drained by a dedicated
    // task.
    let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<Outbound>();

    let manager = Arc::new(RemotePeerManager::new(
        paths,
        service.clone(),
        outbound_tx,
        relay_id,
    ));

    let client = Client::new_with_ack_head(
        endpoint_url(relay_url, &codec.route_id),
        true,
        store,
        Arc::new(Handler {
            manager: manager.clone(),
            codec: codec.clone(),
        }),
    )
    .with_presence()
    .with_idle_timeout(Duration::from_secs(45));

    let send_client = client.clone();
    tokio::spawn(async move {
        let mut pending = VecDeque::new();
        while let Some(Outbound {
            message,
            bytes,
            target_device_id,
            ephemeral,
            replace_key,
        }) = next_outbound(&mut outbound_rx, &mut pending).await
        {
            let sent = match codec.encode(
                message,
                bytes,
                target_device_id.as_deref(),
                ephemeral,
                replace_key.as_deref(),
            ) {
                Ok(Frame::Binary(body)) => {
                    send_client
                        .send_binary(&body, target_device_id, None, replace_key)
                        .await
                }
                Ok(Frame::Json(payload)) if ephemeral => {
                    send_client
                        .send_ephemeral(payload, target_device_id, None, replace_key)
                        .await
                }
                Ok(Frame::Json(payload)) => {
                    send_client.send_targeted(payload, target_device_id).await
                }
                Err(error) => Err(error),
            };
            if let Err(error) = sent {
                tracing::warn!("Failed to send relay message: {error:#}");
            }
        }
    });

    tokio::spawn(client.into_task());
    Ok(manager)
}

/// Scheduled runs have no originating device: notifications are broadcast by
/// `ServiceObserver`, and permission requests/questions push to every recently
/// attached device with the task id.
impl crate::tasks::TaskHost for RemotePeerManager {
    fn input_push(&self, task_id: &str) -> acp_agent::TaskInputPush {
        let broadcaster = self.broadcaster();
        let task_id = task_id.to_owned();
        Arc::new(move |agent, session_id| {
            broadcaster.push(
                push::PushKind::InputRequest,
                agent,
                session_id,
                Some(&task_id),
            );
        })
    }

    fn push(&self, kind: push::PushKind, agent: &str, session_id: &str) {
        self.broadcaster().push(kind, agent, session_id, None);
    }

    fn broadcast(&self, method: &str, params: Value) {
        self.broadcaster().notify(method, &params);
    }

    fn skills(&self) -> SkillSelection {
        self.latest_skills.lock().expect("lock poisoned").clone()
    }
}

#[cfg(test)]
mod tests {
    use super::{encryption::is_plain_id, *};
    use crate::config::DEFAULT_RELAY_URL;

    #[tokio::test]
    async fn repeated_attach_updates_fcm_token() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let manager = RemotePeerManager::with_devices(AgentService::new(), tx, HashMap::new());
        manager
            .dispatch(json!({
                "id": "1",
                "method": "peer_attach",
                "params": { "deviceId": "phone-a", "fcmToken": "token-1" }
            }))
            .await;
        let _ = rx.recv().await.unwrap();
        assert_eq!(
            manager.devices.lock().unwrap()["phone-a"]
                .fcm_token
                .as_deref(),
            Some("token-1")
        );

        manager
            .dispatch(json!({
                "id": "2",
                "method": "peer_attach",
                "params": { "deviceId": "phone-a", "fcmToken": "token-2" }
            }))
            .await;
        let _ = rx.recv().await.unwrap();
        assert_eq!(
            manager.devices.lock().unwrap()["phone-a"]
                .fcm_token
                .as_deref(),
            Some("token-2")
        );

        manager
            .dispatch(json!({
                "id": "3",
                "method": "peer_attach",
                "params": { "deviceId": "phone-a", "fcmToken": null }
            }))
            .await;
        let _ = rx.recv().await.unwrap();
        assert!(
            manager.devices.lock().unwrap()["phone-a"]
                .fcm_token
                .is_none()
        );
    }

    #[test]
    fn broadcast_pushes_skip_devices_idle_for_long() {
        let now = 100 * 24 * 60 * 60;
        let device = |token: &str, attached_at| RemoteDevice {
            peer_id: 1,
            fcm_token: Some(token.into()),
            attached_at,
        };
        let devices = HashMap::from([
            ("recent".into(), device("recent", Some(now - 60))),
            (
                "edge".into(),
                device("edge", Some(now - BROADCAST_PUSH_MAX_IDLE_SECS)),
            ),
            (
                "stale".into(),
                device("stale", Some(now - BROADCAST_PUSH_MAX_IDLE_SECS - 1)),
            ),
        ]);
        let mut tokens = recent_tokens(&devices, now);
        tokens.sort();
        assert_eq!(tokens, ["edge", "recent"]);
    }

    #[tokio::test]
    async fn host_reconnected_is_an_ephemeral_broadcast() {
        let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel();
        let handler = Handler {
            manager: Arc::new(RemotePeerManager::with_devices(
                AgentService::new(),
                outbound_tx,
                HashMap::new(),
            )),
            codec: Arc::new(RelayCodec::new("00000000-0000-4000-8000-000000000000").unwrap()),
        };
        handler.on_connected();
        let outbound = outbound_rx.recv().await.unwrap();
        assert_eq!(outbound.message["method"], "host_reconnected");
        assert!(outbound.ephemeral);
        assert!(outbound.target_device_id.is_none());
    }

    #[tokio::test]
    async fn encrypted_handler_routes_authenticated_devices() {
        let vector: Value = serde_json::from_str(include_str!(
            "../../../packages/agentdeck/test/fixtures/e2ee-v1.json"
        ))
        .unwrap();
        let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel();
        // A known device keeps this test independent from user pairing files.
        let manager = Arc::new(RemotePeerManager::with_devices(
            AgentService::new(),
            outbound_tx,
            HashMap::from([(
                "test-phone".into(),
                RemoteDevice {
                    peer_id: 1,
                    fcm_token: None,
                    attached_at: None,
                },
            )]),
        ));
        let handler = Handler {
            manager,
            codec: Arc::new(RelayCodec::new(vector["id"].as_str().unwrap()).unwrap()),
        };
        handler.on_payload(vector["attachFrame"].clone());
        let Outbound {
            message: attached,
            target_device_id: target,
            ..
        } = tokio::time::timeout(std::time::Duration::from_secs(1), outbound_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(attached["result"]["peerId"], 1);
        assert_eq!(target.as_deref(), Some("test-phone"));
        handler.on_payload(vector["listFrame"].clone());
        let Outbound {
            message: result,
            target_device_id: target,
            ..
        } = tokio::time::timeout(std::time::Duration::from_secs(1), outbound_rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result["id"], "list-1");
        assert_eq!(target.as_deref(), Some("test-phone"));
        handler.on_payload(vector["wrongPeerFrame"].clone());
        handler.on_payload(vector["wrongDeviceFrame"].clone());
        handler.on_payload(json!({"id":"plain", "method":"agent_active_sessions", "peerId":1}));
        tokio::task::yield_now().await;
        assert!(outbound_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn replies_follow_the_request_delivery_mode() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let manager = RemotePeerManager::with_devices(AgentService::new(), tx, HashMap::new());

        let request = json!({ "peerId": 1, "id": "e", "method": "agent_active_sessions", "params": {}, "ephemeral": true });
        manager.dispatch(request).await;
        let reply = rx.recv().await.unwrap();
        assert!(reply.ephemeral);
        assert_eq!(reply.message["id"], "e");
        assert!(manager.ephemeral_calls.lock().unwrap().is_empty());

        manager
            .dispatch(
                json!({ "peerId": 1, "id": "d", "method": "agent_active_sessions", "params": {} }),
            )
            .await;
        assert!(!rx.recv().await.unwrap().ephemeral);

        // Streamed events keep the request ephemeral until its final reply.
        let calls = EphemeralCalls::default();
        calls.lock().unwrap().insert((1, json!("s").to_string()));
        assert!(take_ephemeral_reply(
            &calls,
            1,
            &json!({ "id": "s", "event": {} })
        ));
        assert!(!take_ephemeral_reply(
            &calls,
            2,
            &json!({ "id": "s", "result": {} })
        ));
        assert!(take_ephemeral_reply(
            &calls,
            1,
            &json!({ "id": "s", "result": {} })
        ));
        assert!(calls.lock().unwrap().is_empty());
    }

    #[test]
    fn endpoint_url_adds_identity_to_built_in_url() {
        let relay_id = "01234567-89ab-cdef-0123-456789abcdef";
        assert_eq!(
            endpoint_url(DEFAULT_RELAY_URL, relay_id),
            format!("{DEFAULT_RELAY_URL}?id={relay_id}&endpoint=1&device_id=host")
        );
        assert_eq!(
            endpoint_url("ws://localhost:8080/custom", relay_id),
            format!("ws://localhost:8080/custom?id={relay_id}&endpoint=1&device_id=host")
        );
        assert!(is_plain_id(relay_id));
        assert!(!is_plain_id("not-a-uuid&endpoint=2"));
    }

    #[tokio::test]
    async fn remote_peer_manager_demultiplexes_multiple_devices() {
        let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<Outbound>();
        let service = AgentService::new();
        let manager = Arc::new(RemotePeerManager::with_devices(
            service,
            outbound_tx,
            HashMap::new(),
        ));

        // Phone A attaches
        manager
            .dispatch(json!({
                "id": "req-a1",
                "method": "peer_attach",
                "params": { "deviceId": "device-phone-a" }
            }))
            .await;

        let Outbound {
            message: res_a,
            target_device_id: target_a,
            ..
        } = outbound_rx.recv().await.expect("Phone A response");
        assert_eq!(target_a, Some("device-phone-a".to_string()));
        assert_eq!(res_a.get("peerId").and_then(Value::as_u64), Some(1));
        assert_eq!(
            res_a
                .get("result")
                .and_then(|r| r.get("peerId"))
                .and_then(Value::as_u64),
            Some(1)
        );

        // Phone B attaches
        manager
            .dispatch(json!({
                "id": "req-b1",
                "method": "peer_attach",
                "params": { "deviceId": "device-phone-b" }
            }))
            .await;

        let Outbound {
            message: res_b,
            target_device_id: target_b,
            ..
        } = outbound_rx.recv().await.expect("Phone B response");
        assert_eq!(target_b, Some("device-phone-b".to_string()));
        assert_eq!(res_b.get("peerId").and_then(Value::as_u64), Some(2));
        assert_eq!(
            res_b
                .get("result")
                .and_then(|r| r.get("peerId"))
                .and_then(Value::as_u64),
            Some(2)
        );

        // Phone A calls agent_active_sessions with peerId 1
        manager
            .dispatch(json!({
                "peerId": 1,
                "id": "req-a2",
                "method": "agent_active_sessions",
                "params": {}
            }))
            .await;

        let Outbound {
            message: res_running,
            target_device_id: target_running,
            ..
        } = outbound_rx
            .recv()
            .await
            .expect("Phone A agent_active_sessions");
        assert_eq!(target_running, Some("device-phone-a".to_string()));
        assert_eq!(res_running.get("peerId").and_then(Value::as_u64), Some(1));
        assert_eq!(
            res_running.get("id").and_then(Value::as_str),
            Some("req-a2")
        );
        assert!(res_running.get("result").is_some());
    }

    #[tokio::test]
    async fn disconnected_peer_skips_notifications_until_reconnected() {
        let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::unbounded_channel::<Outbound>();
        let manager =
            RemotePeerManager::with_devices(AgentService::new(), outbound_tx, HashMap::new());

        for (id, device) in [("a1", "phone-a"), ("b1", "phone-b")] {
            manager
                .dispatch(json!({
                    "id": id,
                    "method": "peer_attach",
                    "params": { "deviceId": device }
                }))
                .await;
            let _ = outbound_rx.recv().await.unwrap();
        }

        // Disconnected phone-b does not receive broadcast notifications.
        manager.on_device_disconnected("phone-b");
        manager
            .broadcaster()
            .notify("task_updated", &json!({ "id": "t1" }));
        let first = outbound_rx.recv().await.unwrap();
        assert_eq!(first.target_device_id.as_deref(), Some("phone-a"));
        assert_eq!(first.message["method"], "task_updated");
        assert!(outbound_rx.try_recv().is_err());

        // Reconnecting phone-b restores broadcast delivery.
        manager.on_device_connected("phone-b");
        manager
            .broadcaster()
            .notify("task_updated", &json!({ "id": "t2" }));
        let mut targets = vec![
            outbound_rx.recv().await.unwrap().target_device_id.unwrap(),
            outbound_rx.recv().await.unwrap().target_device_id.unwrap(),
        ];
        targets.sort();
        assert_eq!(targets, ["phone-a", "phone-b"]);
    }

    #[tokio::test]
    async fn next_outbound_coalesces_duplicate_replace_keys_before_encoding() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Outbound>();
        let send = |msg: &str, device: &str, key: Option<&str>| {
            tx.send(Outbound {
                message: json!({ "n": msg }),
                bytes: Some(msg.as_bytes().to_vec()),
                target_device_id: Some(device.to_string()),
                ephemeral: true,
                replace_key: key.map(str::to_string),
            })
            .unwrap();
        };

        send("frame-1", "phone-a", Some("s:1"));
        send("reliable-1", "phone-a", None);
        send("frame-2", "phone-a", Some("s:1"));
        send("frame-other-device", "phone-b", Some("s:1"));
        send("frame-3", "phone-a", Some("s:1"));

        let mut pending = VecDeque::new();
        // Non-replaceable control/RPC messages take priority over replaceable
        // frames.
        let first = next_outbound(&mut rx, &mut pending).await.unwrap();
        assert_eq!(first.message["n"], "reliable-1");

        let second = next_outbound(&mut rx, &mut pending).await.unwrap();
        assert_eq!(second.message["n"], "frame-3");
        assert_eq!(second.target_device_id.as_deref(), Some("phone-a"));

        let third = next_outbound(&mut rx, &mut pending).await.unwrap();
        assert_eq!(third.message["n"], "frame-other-device");
        assert_eq!(third.target_device_id.as_deref(), Some("phone-b"));
        assert!(pending.is_empty());
    }
}
