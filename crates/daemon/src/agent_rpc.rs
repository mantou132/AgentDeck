mod files;
mod git;
mod prompt;

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

pub(crate) use prompt::{VOICE_CHAT_PROMPT, remote_app_system_prompt};
use serde_json::{Value, json};

use self::{
    files::{browse_files, complete_directories, read_raw_file, read_remote_file},
    git::{GIT_LOG_LIMIT, annotate_worktrees, git_diff, git_log, git_show, git_status},
    prompt::{
        message_attachments, message_panel_system_prompt, message_timeout_secs, message_voice_chat,
    },
};
use crate::{
    acp_agent::{
        self, AgentSessionManager, PromptOptions, SessionContext, SessionMetaStore,
        SessionObserver, SessionStateUpdate, SessionSubscriber, TaskInputPush, UserInput,
    },
    app_data::AppPaths,
    peer::{CallCtx, Peer, RpcError, RpcErrorCode},
    push::PushKind,
    render_skills::{self, SkillSelection},
    screen_capture,
    tasks::Tasks,
};

/// Pushes a notification to the peer's device: `(kind, agent, session_id)`.
pub type PeerPush = Arc<dyn Fn(PushKind, &str, &str) + Send + Sync>;

/// Skills the peer declared in its latest `peer_attach`.
pub type PeerSkills = Arc<Mutex<SkillSelection>>;

/// The host side of `peer_attach`: the skills the client declares (with the
/// ones this host doesn't offer dropped), whether the effective process-level
/// skill snapshot changed, and what the reply tells the client about this host.
pub fn peer_attach(params: &Value) -> (SkillSelection, bool, Value) {
    // Every attach re-declares the client's skills; later sessions use them.
    let mut declared: SkillSelection = params
        .get("skills")
        .cloned()
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or_default();
    // Clients disable the features this host doesn't offer.
    let restricted_features = render_skills::restricted_features(&declared.groups);
    // The client sends this version through `skills_install` before using the
    // host.
    let outcome = render_skills::select(&mut declared);
    let skills_missing = !outcome.installed;
    let mut info = json!({
        // Clients compare it against their minimum supported host version.
        "version": env!("CARGO_PKG_VERSION"),
        // Clients label remembered pairings with it.
        "hostname": gethostname::gethostname().to_string_lossy(),
        // Clients shorten paths under it to `~`.
        "home": dirs::home_dir().map(|home| home.to_string_lossy().into_owned()),
        // Clients list them below `free` in their agent picker.
        "customAgents": acp_agent::custom_agent_list(),
        "skillsMissing": skills_missing,
        "restrictedFeatures": restricted_features,
    });
    if let Ok(paths) = crate::app_data::AppPaths::discover() {
        info["memoryPath"] = json!(paths.memory_file().to_string_lossy().into_owned());
    }
    if let Some(allowed_agents) = acp_agent::allowed_agents() {
        info["allowedAgents"] = json!(allowed_agents);
    }
    (declared, outcome.changed, info)
}

#[derive(Clone)]
struct PeerEntry {
    peer: Peer,
    push: Option<PeerPush>,
}

struct ServiceObserver {
    peers: Arc<Mutex<HashMap<u64, PeerEntry>>>,
}

impl ServiceObserver {
    fn broadcast(&self, method: &str, params: Value) {
        let peers: Vec<Peer> = self
            .peers
            .lock()
            .expect("lock poisoned")
            .values()
            .map(|entry| entry.peer.clone())
            .collect();
        for peer in peers {
            peer.notify(method, params.clone());
        }
    }
}

impl SessionObserver for ServiceObserver {
    fn on_state(&self, update: SessionStateUpdate) {
        self.broadcast(
            "agent_session_state",
            serde_json::to_value(update).unwrap_or(Value::Null),
        );
    }

    fn on_user_input(
        &self,
        input: &UserInput,
        originator_peer_id: Option<u64>,
        task_push: Option<&TaskInputPush>,
    ) {
        let params = input.params();
        if let (Some(agent), Some(session_id)) = (
            params.get("agent").and_then(Value::as_str),
            params.get("sessionId").and_then(Value::as_str),
        ) {
            if let Some(push) = task_push {
                push(agent, session_id);
            } else if let Some(peer_id) = originator_peer_id {
                let push = self
                    .peers
                    .lock()
                    .expect("lock poisoned")
                    .get(&peer_id)
                    .and_then(|entry| entry.push.clone());
                if let Some(push) = push {
                    push(PushKind::InputRequest, agent, session_id);
                }
            }
        }
        self.broadcast(input.method(), params.clone());
    }

    fn on_user_input_resolved(&self, agent: &str, session_id: &str, request_id: &str) {
        self.broadcast(
            "agent_user_input_resolved",
            serde_json::to_value(&acp_agent::UserInputResolvedNotification {
                agent: agent.to_string(),
                session_id: session_id.to_string(),
                request_id: request_id.to_string(),
            })
            .unwrap_or_default(),
        );
    }

    fn on_session_ended(&self, agent: &str, session_id: &str) {
        self.broadcast(
            "agent_session_ended",
            json!({ "agent": agent, "sessionId": session_id }),
        );
    }

    fn on_session_recycled(&self, agent: &str, session_id: &str) {
        self.broadcast(
            "agent_session_recycled",
            json!({ "agent": agent, "sessionId": session_id }),
        );
    }

    fn on_session_deleted(&self, agent: &str, session_id: &str) {
        self.broadcast(
            "agent_session_deleted",
            json!({ "agent": agent, "sessionId": session_id }),
        );
    }

    fn on_session_unread(&self, agent: &str, session_id: &str, unread: bool) {
        self.broadcast(
            "agent_session_unread",
            json!({ "agent": agent, "sessionId": session_id, "unread": unread }),
        );
    }
}

/// Central host service managing ACP agent sessions and exposing RPC routes.
#[derive(Clone)]
pub struct AgentService {
    sessions: Arc<AgentSessionManager>,
    peers: Arc<Mutex<HashMap<u64, PeerEntry>>>,
    /// Scheduled tasks, set once by `init_tasks` when the daemon runs.
    tasks: Arc<OnceLock<Arc<Tasks>>>,
    screen_streams: screen_capture::ScreenStreamManager,
    auths: crate::remote_auth::RemoteAuthManager,
}

impl Default for AgentService {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentService {
    pub fn new() -> Self {
        Self::with_meta(SessionMetaStore::in_memory())
    }

    pub fn with_paths(paths: &AppPaths) -> Self {
        Self::with_meta(SessionMetaStore::load(paths.session_meta_file()))
    }

    fn with_meta(meta: Arc<SessionMetaStore>) -> Self {
        let peers: Arc<Mutex<HashMap<u64, PeerEntry>>> = Arc::default();
        let observer = Arc::new(ServiceObserver {
            peers: peers.clone(),
        });
        Self {
            sessions: Arc::new(AgentSessionManager::with_meta(Some(observer), meta)),
            peers,
            tasks: Arc::default(),
            screen_streams: screen_capture::ScreenStreamManager::default(),
            auths: crate::remote_auth::RemoteAuthManager::default(),
        }
    }

    /// Loads the scheduled tasks; they run once `Tasks::start` gets the
    /// devices.
    pub fn init_tasks(&self, paths: AppPaths) -> Arc<Tasks> {
        self.tasks
            .get_or_init(|| Tasks::load(paths, self.sessions.clone()))
            .clone()
    }

    pub fn stop_screen_streams(&self, peer_id: u64) {
        self.screen_streams.stop_peer(peer_id);
    }

    pub fn stop_all_screen_streams(&self) {
        self.screen_streams.stop_all();
    }

    pub fn unsubscribe_peer(&self, peer_id: u64) {
        let sessions = self.sessions.clone();
        tokio::spawn(async move {
            sessions.unsubscribe_peer(peer_id).await;
        });
    }

    pub fn unsubscribe_all_peers(&self) {
        let sessions = self.sessions.clone();
        tokio::spawn(async move {
            sessions.unsubscribe_all_peers().await;
        });
    }

    pub fn on_process_skills_changed(&self) {
        let sessions = self.sessions.clone();
        tokio::spawn(async move {
            sessions.restart_process_skill_agents_when_idle().await;
        });
    }

    /// Gracefully close active ACP sessions and terminate managed ACP agent
    /// runtimes.
    pub async fn shutdown(&self) {
        self.auths.cancel_all();
        self.screen_streams.stop_all();
        if let Some(tasks) = self.tasks.get() {
            tasks.shutdown();
        }
        self.sessions.shutdown().await;
    }

    /// Scheduled task RPCs; they fail until `init_tasks` ran.
    fn attach_tasks(&self, peer: &Peer) {
        fn tasks_of(tasks: &OnceLock<Arc<Tasks>>) -> Result<Arc<Tasks>, String> {
            tasks
                .get()
                .cloned()
                .ok_or_else(|| "Scheduled tasks are not available".to_string())
        }
        fn task_id<'a>(params: &'a Value, method: &str) -> Result<&'a str, String> {
            required_str(params, "id", method)
        }

        let tasks = self.tasks.clone();
        peer.handle("task_list", move |_params, _ctx| {
            let tasks = tasks.clone();
            async move { Ok(tasks_of(&tasks)?.list()) }
        });

        let tasks = self.tasks.clone();
        peer.handle("task_runs", move |params, _ctx| {
            let tasks = tasks.clone();
            async move {
                let id = task_id(&params, "task_runs")?;
                Ok(json!({ "runs": tasks_of(&tasks)?.runs(id) }))
            }
        });

        let tasks = self.tasks.clone();
        peer.handle("task_upsert", move |params, _ctx| {
            let tasks = tasks.clone();
            async move {
                let task = params
                    .get("task")
                    .cloned()
                    .ok_or_else(|| "task_upsert requires task".to_string())?;
                let task = tasks_of(&tasks)?
                    .upsert(task)
                    .map_err(|err| format!("{err:#}"))?;
                Ok(json!({ "task": task }))
            }
        });

        let tasks = self.tasks.clone();
        peer.handle("task_set_enabled", move |params, _ctx| {
            let tasks = tasks.clone();
            async move {
                let id = task_id(&params, "task_set_enabled")?;
                let enabled = params
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| "task_set_enabled requires enabled".to_string())?;
                tasks_of(&tasks)?
                    .set_enabled(id, enabled)
                    .map_err(|err| format!("{err:#}"))?;
                Ok(json!({}))
            }
        });

        let tasks = self.tasks.clone();
        peer.handle("task_run_now", move |params, _ctx| {
            let tasks = tasks.clone();
            async move {
                let id = task_id(&params, "task_run_now")?;
                let started = tasks_of(&tasks)?
                    .run_now(id)
                    .map_err(|err| format!("{err:#}"))?;
                Ok(json!({ "started": started }))
            }
        });

        let tasks = self.tasks.clone();
        peer.handle("task_delete", move |params, _ctx| {
            let tasks = tasks.clone();
            async move {
                let id = task_id(&params, "task_delete")?;
                tasks_of(&tasks)?
                    .delete(id)
                    .await
                    .map_err(|err| format!("{err:#}"))?;
                Ok(json!({}))
            }
        });
    }

    /// Attach this service's RPC handlers to a duplex Peer endpoint.
    #[allow(dead_code)]
    pub fn attach(&self, peer: &Peer) {
        self.attach_with_push(peer, 0, None, PeerSkills::default());
    }

    pub fn attach_with_push(
        &self,
        peer: &Peer,
        peer_id: u64,
        push: Option<PeerPush>,
        skills: PeerSkills,
    ) {
        let notifier: acp_agent::Notifier = {
            let peer = peer.clone();
            Arc::new(move |method, params| peer.notify(method, params))
        };
        let subscriber = SessionSubscriber { peer_id, notifier };
        self.peers.lock().expect("lock poisoned").insert(
            peer_id,
            PeerEntry {
                peer: peer.clone(),
                push: push.clone(),
            },
        );

        let sessions = self.sessions.clone();
        peer.handle("agent_cwd_complete", move |params, _ctx| async move {
            let input = params
                .get("input")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let cwd = message_cwd(&params);
            let limit = params
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(100)
                .clamp(1, 200) as usize;
            tokio::task::spawn_blocking(move || complete_directories(&input, cwd.as_deref(), limit))
                .await
                .map_err(|err| format!("Directory completion task failed: {err}"))?
        });

        let install_sessions = sessions.clone();
        peer.handle("skills_install", move |params, _ctx| {
            let sessions = install_sessions.clone();
            async move {
                let bundle: render_skills::SkillBundle = serde_json::from_value(params)
                    .map_err(|err| format!("Invalid skills_install params: {err}"))?;
                let changed = tokio::task::spawn_blocking(move || render_skills::install(&bundle))
                    .await
                    .map_err(|err| format!("Skills install task failed: {err}"))?
                    .map_err(|err| format!("Failed to install skills: {err:#}"))?;
                if changed {
                    sessions.restart_process_skill_agents_when_idle().await;
                }
                Ok(json!({}))
            }
        });

        peer.handle("file_browse", move |params, _ctx| async move {
            let path = params
                .get("path")
                .or_else(|| params.get("input"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let cwd = message_cwd(&params);
            let filter_type = params
                .get("type")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let limit = params
                .get("limit")
                .and_then(|v| v.as_u64())
                .unwrap_or(200)
                .clamp(1, 500) as usize;
            tokio::task::spawn_blocking(move || {
                browse_files(&path, cwd.as_deref(), filter_type.as_deref(), limit)
            })
            .await
            .map_err(|err| format!("File browse task failed: {err}"))?
        });

        peer.handle_with_bytes("file_read", move |params, _ctx| async move {
            let path = required_str(&params, "path", "file_read")?.to_string();
            let cwd = message_cwd(&params);
            let raw = params.get("raw").and_then(Value::as_bool).unwrap_or(false);
            let range = params
                .get("offset")
                .and_then(Value::as_u64)
                .zip(params.get("length").and_then(Value::as_u64));
            tokio::task::spawn_blocking(move || {
                if raw {
                    read_raw_file(&path, cwd.as_deref(), range)
                } else {
                    read_remote_file(&path, cwd.as_deref())
                }
            })
            .await
            .map_err(|err| format!("File read task failed: {err}"))?
        });

        peer.handle_with_bytes("screen_capture", move |params, _ctx| async move {
            let target = required_str(&params, "target", "screen_capture")?;
            let max_width = params.get("maxWidth").and_then(Value::as_u64);
            screen_capture::capture(target, max_width).await
        });

        let stream_mgr = self.screen_streams.clone();
        peer.handle("screen_stream", move |params, ctx| {
            let mgr = stream_mgr.clone();
            async move {
                let target = required_str(&params, "target", "screen_stream")?;
                let max_width = params.get("maxWidth").and_then(Value::as_u64);
                let max_height = params.get("maxHeight").and_then(Value::as_u64);
                let flow_control = params
                    .get("flowControl")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                mgr.start_stream(peer_id, target, max_width, max_height, flow_control, ctx)
                    .await
            }
        });

        let ack_mgr = self.screen_streams.clone();
        peer.on_notify("screen_stream_ack", move |params| {
            if let (Some(target), Some(seq)) = (
                params.get("target").and_then(Value::as_str),
                params.get("seq").and_then(Value::as_u64),
            ) {
                ack_mgr.ack_stream(peer_id, target, seq);
            }
        });

        let stop_mgr = self.screen_streams.clone();
        peer.handle("screen_stream_stop", move |params, _ctx| {
            let mgr = stop_mgr.clone();
            async move {
                let target = required_str(&params, "target", "screen_stream_stop")?;
                mgr.stop_stream(peer_id, target);
                Ok(json!({ "stopped": true }))
            }
        });

        let input_mgr = self.screen_streams.clone();
        peer.handle("screen_input", move |params, _ctx| {
            let mgr = input_mgr.clone();
            async move {
                let target = required_str(&params, "target", "screen_input")?;
                let action = required_str(&params, "action", "screen_input")?;
                match action {
                    "tap" => {
                        let x = required_f64(&params, "x", "screen_input")?;
                        let y = required_f64(&params, "y", "screen_input")?;
                        mgr.tap(target, x, y).await?;
                        Ok(json!({ "ok": true }))
                    }
                    other => Err(format!("Unsupported screen_input action: {other}")),
                }
            }
        });

        peer.handle("git_status", move |params, _ctx| async move {
            let cwd = message_cwd(&params).or_else(|| {
                params
                    .get("path")
                    .and_then(Value::as_str)
                    .map(PathBuf::from)
            });
            tokio::task::spawn_blocking(move || git_status(cwd.as_deref()))
                .await
                .map_err(|err| format!("Git status task failed: {err}"))?
        });

        peer.handle("git_diff", move |params, _ctx| async move {
            let cwd = message_cwd(&params)
                .or_else(|| params.get("cwd").and_then(Value::as_str).map(PathBuf::from));
            let path = params
                .get("path")
                .and_then(Value::as_str)
                .map(str::to_string);
            let commit = non_empty_str(&params, "commit").map(str::to_string);
            tokio::task::spawn_blocking(move || {
                git_diff(cwd.as_deref(), path.as_deref(), commit.as_deref())
            })
            .await
            .map_err(|err| format!("Git diff task failed: {err}"))?
        });

        peer.handle("git_log", move |params, _ctx| async move {
            let cwd = message_cwd(&params);
            tokio::task::spawn_blocking(move || git_log(cwd.as_deref(), GIT_LOG_LIMIT))
                .await
                .map_err(|err| format!("Git log task failed: {err}"))?
        });

        peer.handle("git_show", move |params, _ctx| async move {
            let cwd = message_cwd(&params);
            let commit = required_str(&params, "commit", "git_show")?.to_string();
            tokio::task::spawn_blocking(move || git_show(cwd.as_deref(), &commit))
                .await
                .map_err(|err| format!("Git show task failed: {err}"))?
        });

        let options_sessions = sessions.clone();
        let options_skills = skills.clone();
        peer.handle_rpc("agent_session_options", move |params, _ctx| {
            let sessions = options_sessions.clone();
            let skills = options_skills.lock().expect("lock poisoned").clone();
            async move {
                let agent = required_agent(&params, "agent_session_options")?;
                tokio::time::timeout(
                    Duration::from_secs(message_timeout_secs(&params)),
                    sessions.session_options(agent, message_cwd(&params), skills),
                )
                .await
                .map_err(|_| "Timeout querying ACP session options".to_string())?
                .map_err(|err| err.to_string().into())
            }
        });

        let create_sessions = sessions.clone();
        let create_skills = skills.clone();
        let create_subscriber = subscriber.clone();
        peer.handle_rpc("agent_session_create", move |params, ctx| {
            let sessions = create_sessions.clone();
            let skills = create_skills.clone();
            let subscriber = create_subscriber.clone();
            async move {
                let agent = required_agent(&params, "agent_session_create")?;
                let cwd = message_cwd(&params);
                let mut context = session_context(&params, &skills).await?;
                if let Some(values) = params["configValues"].as_object() {
                    context.config_values = values
                        .iter()
                        .filter_map(|(id, value)| Some((id.clone(), value.as_str()?.to_owned())))
                        .collect();
                }
                let timeout_secs = message_timeout_secs(&params);
                prepare_agent(&sessions, agent, &ctx).await?;
                match tokio::time::timeout(
                    Duration::from_secs(timeout_secs),
                    sessions.create_session(agent, cwd, context, Some(subscriber)),
                )
                .await
                {
                    Ok(Ok(created)) => serde_json::to_value(&created).map_err(|err| {
                        format!("Failed to serialize created session: {err}").into()
                    }),
                    Ok(Err(err)) => Err(agent_error_for(&sessions, agent, err).await),
                    Err(_) => Err("Timeout creating ACP agent session".to_string().into()),
                }
            }
        });

        let open_sessions = sessions.clone();
        let open_subscriber = subscriber.clone();
        let open_tasks = self.tasks.clone();
        peer.handle_rpc("agent_session_open", move |params, ctx| {
            let sessions = open_sessions.clone();
            let skills = skills.clone();
            let subscriber = open_subscriber.clone();
            let tasks = open_tasks.get().cloned();
            async move {
                let (agent, session_id) = required_agent_session(&params, "agent_session_open")?;
                let cwd = message_cwd(&params);
                let since_epoch = non_empty_str(&params, "sinceEpoch").map(str::to_string);
                let since_seq = params.get("sinceSeq").and_then(Value::as_u64).unwrap_or(0);
                let mut context = session_context(&params, &skills).await?;
                if let Some(task_prompt) = tasks
                    .as_ref()
                    .and_then(|tasks| tasks.session_system_prompt(session_id))
                {
                    context.system_prompt = Some(match context.system_prompt {
                        Some(existing) => format!("{existing}\n\n{task_prompt}"),
                        None => task_prompt,
                    });
                }
                let timeout_secs = message_timeout_secs(&params);
                prepare_agent(&sessions, agent, &ctx).await?;

                match tokio::time::timeout(
                    Duration::from_secs(timeout_secs),
                    sessions.open_session(
                        agent,
                        session_id,
                        cwd,
                        context,
                        Some(subscriber),
                        since_epoch,
                        since_seq,
                    ),
                )
                .await
                {
                    Ok(Ok(opened)) => {
                        emit_open_events(&ctx, &opened.events);
                        Ok(serde_json::to_value(&opened)
                            .map_err(|err| format!("Failed to serialize opened session: {err}"))?)
                    }
                    Ok(Err(err)) => Err(agent_error_for(&sessions, agent, err).await),
                    Err(_) => Err("Timeout opening ACP agent session".to_string().into()),
                }
            }
        });

        let unsubscribe_sessions = sessions.clone();
        peer.handle("agent_session_unsubscribe", move |params, _ctx| {
            let sessions = unsubscribe_sessions.clone();
            async move {
                let (agent, session_id) =
                    required_agent_session(&params, "agent_session_unsubscribe")?;
                sessions
                    .unsubscribe_session(agent, session_id, peer_id)
                    .await;
                Ok(json!({ "ok": true }))
            }
        });

        let list_sessions = sessions.clone();
        let list_tasks = self.tasks.clone();
        peer.handle_rpc("agent_session_list", move |params, ctx| {
            let sessions = list_sessions.clone();
            let tasks = list_tasks.get().cloned();
            async move {
                let agent = required_agent(&params, "agent_session_list")?;
                let cwd = message_cwd(&params);
                let cursor = params
                    .get("cursor")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string);
                let timeout_secs = message_timeout_secs(&params);
                prepare_agent(&sessions, agent, &ctx).await?;
                match tokio::time::timeout(
                    Duration::from_secs(timeout_secs),
                    sessions.list_sessions(agent, cwd, cursor),
                )
                .await
                {
                    Ok(Ok(list)) => tokio::task::spawn_blocking(move || {
                        let list = annotate_worktrees(list);
                        match tasks {
                            Some(tasks) => tasks.annotate_sessions(list),
                            None => list,
                        }
                    })
                    .await
                    .map_err(|err| err.to_string().into()),
                    Ok(Err(err)) => Err(agent_error_for(&sessions, agent, err).await),
                    Err(_) => Err("Timeout listing ACP agent sessions".to_string().into()),
                }
            }
        });

        let delete_sessions = sessions.clone();
        peer.handle("agent_session_delete", move |params, _ctx| {
            let sessions = delete_sessions.clone();
            async move {
                let (agent, session_id) = required_agent_session(&params, "agent_session_delete")?;
                let timeout_secs = message_timeout_secs(&params);
                match tokio::time::timeout(
                    Duration::from_secs(timeout_secs),
                    sessions.delete_session(agent, session_id),
                )
                .await
                {
                    Ok(Ok(())) => {
                        Ok(json!({ "agent": agent, "sessionId": session_id, "deleted": true }))
                    }
                    Ok(Err(err)) => Err(err.to_string()),
                    Err(_) => Err("Timeout deleting ACP agent session".to_string()),
                }
            }
        });

        let unread_sessions = sessions.clone();
        peer.handle("agent_session_set_unread", move |params, _ctx| {
            let sessions = unread_sessions.clone();
            async move {
                let (agent, session_id) =
                    required_agent_session(&params, "agent_session_set_unread")?;
                let unread = params
                    .get("unread")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| {
                        "Missing unread boolean for agent_session_set_unread".to_string()
                    })?;
                sessions.set_session_unread(agent, session_id, unread);
                Ok(json!({ "ok": true }))
            }
        });

        let fork_sessions = sessions.clone();
        peer.handle_rpc("agent_session_fork", move |params, _ctx| {
            let sessions = fork_sessions.clone();
            async move {
                let (agent, session_id) = required_agent_session(&params, "agent_session_fork")?;
                let message_id = required_str(&params, "messageId", "agent_session_fork")?;
                let cwd = message_cwd(&params);
                let timeout_secs = message_timeout_secs(&params);
                match tokio::time::timeout(
                    Duration::from_secs(timeout_secs),
                    sessions.fork_session(agent, session_id, cwd, message_id),
                )
                .await
                {
                    Ok(Ok(forked)) => Ok(json!({
                        "agent": agent,
                        "sessionId": forked.session_id,
                        "title": forked.title,
                        "updatedAt": forked.updated_at,
                    })),
                    Ok(Err(err)) => Err(agent_error_for(&sessions, agent, err).await),
                    Err(_) => Err("Timeout forking ACP agent session".to_string().into()),
                }
            }
        });

        let close_sessions = sessions.clone();
        peer.handle("agent_session_close", move |params, _ctx| {
            let sessions = close_sessions.clone();
            async move {
                let (agent, session_id) = required_agent_session(&params, "agent_session_close")?;
                let closed = sessions.close_session(agent, session_id).await;
                Ok(json!({ "agent": agent, "sessionId": session_id, "closed": closed }))
            }
        });

        let cancel_sessions = sessions.clone();
        peer.handle("agent_prompt_cancel", move |params, _ctx| {
            let sessions = cancel_sessions.clone();
            async move {
                let (agent, session_id) = required_agent_session(&params, "agent_prompt_cancel")?;
                // With `childSessionId`, only that subagent's current work.
                let cancelled = match params.get("childSessionId").and_then(Value::as_str) {
                    Some(child) => sessions.cancel_child(agent, session_id, child).await,
                    None => sessions.cancel(agent, session_id).await,
                };
                Ok(json!({ "agent": agent, "sessionId": session_id, "cancelled": cancelled }))
            }
        });

        let active_sessions = sessions.clone();
        peer.handle("agent_active_sessions", move |_params, _ctx| {
            let sessions = active_sessions.clone();
            async move {
                let active = sessions.active_sessions().await;
                let user_inputs = sessions.pending_user_inputs().await;
                Ok(json!({ "sessions": active, "userInputs": user_inputs }))
            }
        });

        let user_input_sessions = sessions.clone();
        peer.handle("agent_user_input_respond", move |params, _ctx| {
            let sessions = user_input_sessions.clone();
            async move {
                let method = "agent_user_input_respond";
                let (agent, session_id) = required_agent_session(&params, method)?;
                let request_id = required_str(&params, "requestId", method)?;
                let response = params
                    .get("response")
                    .cloned()
                    .ok_or_else(|| format!("{method} requires response"))?;
                if sessions
                    .answer_user_input(agent, session_id, request_id, response)
                    .await
                {
                    Ok(json!({}))
                } else {
                    Err("The request is no longer pending".to_string())
                }
            }
        });

        let prompt_sessions = sessions.clone();
        let prompt_subscriber = subscriber;
        let prompt_push = push.clone();
        peer.handle_rpc("agent_prompt", move |params, _ctx| {
            let push = prompt_push.clone();
            let sessions = prompt_sessions.clone();
            let subscriber = prompt_subscriber.clone();
            async move {
                let agent = required_agent(&params, "agent_prompt")?;
                // The prompt may be empty when the content lives in
                // attachments.
                let prompt = params
                    .get("prompt")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let timeout_secs = message_timeout_secs(&params);
                let attachments = message_attachments(&params)?;
                if prompt.is_empty() && attachments.is_empty() {
                    return Err("agent_prompt requires a non-empty prompt or attachments"
                        .to_string()
                        .into());
                }
                let session_id = required_session_id(&params, "agent_prompt")?;
                let voice_chat = message_voice_chat(&params);
                let client_message_id =
                    non_empty_str(&params, "clientMessageId").map(str::to_string);

                let handle = match sessions
                    .start_prompt(
                        agent,
                        session_id,
                        PromptOptions {
                            prompt,
                            attachments,
                            voice_chat,
                            client_message_id,
                            timeout_secs,
                            originator_peer_id: Some(peer_id),
                            subscriber: Some(subscriber),
                        },
                    )
                    .await
                {
                    Ok(handle) => handle,
                    Err(err) => return Err(agent_error_for(&sessions, agent, err).await),
                };

                if let Some(push) = push {
                    let agent = agent.to_string();
                    let session_id = session_id.to_string();
                    tokio::spawn(async move {
                        if let Ok(done) = handle.completion.await
                            && !done.cancelled
                            && done.result.is_ok()
                        {
                            push(PushKind::ResponseComplete, &agent, &session_id);
                        }
                    });
                }

                Ok(json!({ "ok": true, "agent": agent, "sessionId": session_id }))
            }
        });

        let auth_sessions = sessions.clone();
        let auth_mgr = self.auths.clone();
        let auth_peers = self.peers.clone();
        let auth_push = push.clone();
        peer.handle("auth_start", move |params, _ctx| {
            let sessions = auth_sessions.clone();
            let auths = auth_mgr.clone();
            let peers = auth_peers.clone();
            let push = auth_push.clone();
            async move {
                let id = required_str(&params, "id", "auth_start")?.to_string();
                let target_obj = params
                    .get("target")
                    .and_then(Value::as_object)
                    .ok_or_else(|| "auth_start: missing target object".to_string())?;
                let target_val = Value::Object(target_obj.clone());
                let target = match required_str(&target_val, "type", "auth_start")? {
                    "agent" => {
                        let agent = required_agent(&target_val, "auth_start")?.to_string();
                        let method_id = non_empty_str(&target_val, "methodId").map(str::to_string);
                        let api_key = non_empty_str(&target_val, "apiKey").map(str::to_string);
                        crate::remote_auth::AuthTarget::Agent {
                            agent,
                            method_id,
                            api_key,
                        }
                    }
                    "command" => {
                        let command: Vec<String> = target_val
                            .get("command")
                            .and_then(Value::as_array)
                            .ok_or_else(|| "auth_start: missing command array".to_string())?
                            .iter()
                            .map(|v| {
                                v.as_str().map(str::to_string).ok_or_else(|| {
                                    "auth_start: command elements must be strings".to_string()
                                })
                            })
                            .collect::<Result<Vec<_>, _>>()?;
                        let cwd = non_empty_str(&target_val, "cwd").map(str::to_string);
                        crate::remote_auth::AuthTarget::Command { command, cwd }
                    }
                    other => {
                        return Err(format!("auth_start: unknown target type '{other}'"));
                    }
                };
                let resume = match params.get("resume").and_then(Value::as_object) {
                    Some(obj) => {
                        let resume_val = Value::Object(obj.clone());
                        let agent = required_agent(&resume_val, "auth_start")?.to_string();
                        let session_id =
                            required_session_id(&resume_val, "auth_start")?.to_string();
                        let prompt = required_str(&resume_val, "prompt", "auth_start")?.to_string();
                        let on_complete = push.map(|push| {
                            Arc::new(move |agent: &str, session_id: &str| {
                                push(PushKind::ResponseComplete, agent, session_id);
                            }) as Arc<dyn Fn(&str, &str) + Send + Sync>
                        });
                        Some(crate::remote_auth::AuthResume {
                            agent,
                            session_id,
                            prompt,
                            on_complete,
                        })
                    }
                    None => None,
                };
                let allow_browser = render_skills::restricted_features(&HashMap::from([(
                    "live-screen".to_string(),
                    "desktop".to_string(),
                )]))
                .is_empty();
                let notify: crate::remote_auth::AuthNotifier = Arc::new(move |update| {
                    let payload = serde_json::to_value(update).unwrap_or(Value::Null);
                    let list: Vec<Peer> = peers
                        .lock()
                        .expect("lock poisoned")
                        .values()
                        .map(|entry| entry.peer.clone())
                        .collect();
                    for peer in list {
                        peer.notify("auth_state", payload.clone());
                    }
                });
                let state = auths
                    .start(sessions, id, target, resume, allow_browser, notify)
                    .await
                    .map_err(|err| err.to_string())?;
                serde_json::to_value(state).map_err(|err| err.to_string())
            }
        });

        let cancel_auth_mgr = self.auths.clone();
        peer.handle("auth_cancel", move |params, _ctx| {
            let auths = cancel_auth_mgr.clone();
            async move {
                let id = required_str(&params, "id", "auth_cancel")?;
                let cancelled = auths.cancel(id);
                Ok(json!({ "id": id, "cancelled": cancelled }))
            }
        });

        self.attach_tasks(peer);

        let mode_sessions = sessions.clone();
        peer.handle("agent_session_set_mode", move |params, _ctx| {
            let sessions = mode_sessions.clone();
            async move {
                let (agent, session_id) =
                    required_agent_session(&params, "agent_session_set_mode")?;
                let mode_id = required_str(&params, "modeId", "agent_session_set_mode")?;
                sessions
                    .set_mode(agent, session_id, mode_id)
                    .await
                    .map(|_| json!({}))
                    .map_err(|err| err.to_string())
            }
        });

        let config_sessions = sessions.clone();
        peer.handle("agent_session_set_config_option", move |params, _ctx| {
            let sessions = config_sessions.clone();
            async move {
                let method = "agent_session_set_config_option";
                let (agent, session_id) = required_agent_session(&params, method)?;
                let config_id = required_str(&params, "configId", method)?;
                let value = required_str(&params, "value", method)?;
                sessions
                    .set_config_option(agent, session_id, config_id, value)
                    .await
                    .map_err(|err| err.to_string())
            }
        });
    }
}

fn non_empty_str<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
}

fn required_str<'a>(params: &'a Value, field: &str, method: &str) -> Result<&'a str, String> {
    non_empty_str(params, field).ok_or_else(|| format!("{method} requires a string {field}"))
}

fn required_f64(params: &Value, field: &str, method: &str) -> Result<f64, String> {
    params
        .get(field)
        .and_then(Value::as_f64)
        .ok_or_else(|| format!("{method} requires a number {field}"))
}

/// An agent failure for the app. ACP `AuthRequired` gets the `auth_required`
/// code, so the app can tell the user to sign in to the agent on this computer.
#[cfg(test)]
pub(crate) fn agent_error(err: anyhow::Error) -> RpcError {
    RpcError {
        code: acp_agent::anyhow_error_code(&err),
        message: err.to_string(),
        data: None,
    }
}

/// Like [`agent_error`], attaching the agent's advertised ACP `authMethods`
/// when `code` is `auth_required`.
async fn agent_error_for(
    sessions: &AgentSessionManager,
    agent: &str,
    err: anyhow::Error,
) -> RpcError {
    let code = acp_agent::classify_anyhow_error(agent, &err).await;
    let mut rpc_err = RpcError {
        code,
        message: err.to_string(),
        data: None,
    };
    if rpc_err.code == Some(RpcErrorCode::AuthRequired) {
        let auth_methods = sessions.auth_methods(agent).await;
        if !auth_methods.is_empty() {
            rpc_err.data = Some(json!({ "authMethods": auth_methods }));
        }
    }
    rpc_err
}

/// First `agent_status` frame, so agents that start quickly show nothing.
const AGENT_STATUS_DELAY: Duration = Duration::from_secs(2);
/// Repeated while the agent starts; each frame restarts the client's timeout.
const AGENT_STATUS_INTERVAL: Duration = Duration::from_secs(5);
/// Upper bound for installing and starting an agent, which `timeoutSeconds`
/// doesn't cover.
const AGENT_PREPARE_TIMEOUT: Duration = Duration::from_secs(600);

/// Starts `agent` before a call that needs it, streaming `agent_status`
/// frames while it installs or starts.
async fn prepare_agent(
    sessions: &AgentSessionManager,
    agent: &str,
    ctx: &CallCtx,
) -> Result<(), RpcError> {
    let status = sessions.agent_status(agent);
    let prepare = tokio::time::timeout(AGENT_PREPARE_TIMEOUT, sessions.prepare(agent));
    tokio::pin!(prepare);
    let mut ticks = tokio::time::interval_at(
        tokio::time::Instant::now() + AGENT_STATUS_DELAY,
        AGENT_STATUS_INTERVAL,
    );
    loop {
        tokio::select! {
            result = &mut prepare => {
                return match result {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(err)) => Err(agent_error_for(sessions, agent, err).await),
                    Err(_) => Err("Timeout starting ACP agent".to_string().into()),
                };
            }
            _ = ticks.tick() => {
                if let Some(status) = *status.borrow() {
                    ctx.emit(json!({ "event": "agent_status", "status": status }));
                }
            }
        }
    }
}

fn required_agent<'a>(params: &'a Value, method: &str) -> Result<&'a str, String> {
    required_str(params, "agent", method)
}

fn required_session_id<'a>(params: &'a Value, method: &str) -> Result<&'a str, String> {
    required_str(params, "sessionId", method)
}

fn required_agent_session<'a>(
    params: &'a Value,
    method: &str,
) -> Result<(&'a str, &'a str), String> {
    Ok((
        required_agent(params, method)?,
        required_session_id(params, method)?,
    ))
}

fn message_cwd(params: &Value) -> Option<PathBuf> {
    non_empty_str(params, "cwd").map(PathBuf::from)
}

async fn session_context(params: &Value, skills: &PeerSkills) -> Result<SessionContext, String> {
    Ok(SessionContext {
        config_values: Vec::new(),
        system_prompt: message_panel_system_prompt(params).await?,
        skills: skills.lock().expect("lock poisoned").clone(),
        input_timeout: None,
        auto_approve: false,
        task_push: None,
    })
}

/// Target JSON byte budget per batched `agent_session_open` replay frame.
/// Keeps replay to 1–2 reliable Relay messages for typical sessions while
/// staying well below the 10 MiB frame limit even with large tool outputs.
const OPEN_REPLAY_BATCH_BYTES: usize = 256 * 1024;

fn emit_open_events(ctx: &CallCtx, events: &[acp_agent::SequencedEvent]) {
    emit_open_events_with_limit(events, OPEN_REPLAY_BATCH_BYTES, |batch| ctx.emit(batch));
}

fn emit_open_events_with_limit(
    events: &[acp_agent::SequencedEvent],
    max_bytes: usize,
    mut emit: impl FnMut(Value),
) {
    let mut batch = Vec::new();
    let mut batch_bytes = 0usize;
    for event in events {
        let value = serde_json::to_value(event).unwrap_or(Value::Null);
        let size = serde_json::to_string(&value).map_or(0, |s| s.len()) + 1;
        if !batch.is_empty() && batch_bytes + size > max_bytes {
            emit(json!({ "events": std::mem::take(&mut batch) }));
            batch_bytes = 0;
        }
        batch_bytes += size;
        batch.push(value);
    }
    if !batch.is_empty() {
        emit(json!({ "events": batch }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp_agent::{AgentEvent, SequencedEvent};

    fn text_event(seq: u64, text: &str) -> SequencedEvent {
        SequencedEvent {
            seq,
            event: AgentEvent::SessionUpdate {
                update: json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": text }
                }),
                child_session_id: None,
            },
        }
    }

    #[test]
    fn emit_open_events_packs_and_splits_by_byte_budget() {
        let events = vec![
            text_event(1, "hello"),
            text_event(2, "world"),
            text_event(3, &"x".repeat(300)),
            text_event(4, "tail"),
        ];
        let mut frames = Vec::new();
        emit_open_events_with_limit(&events, 260, |frame| frames.push(frame));

        // Events 1+2 fit together; event 3 exceeds budget on its own and gets
        // its own 1-element batch; event 4 lands in the final batch.
        let seqs: Vec<Vec<u64>> = frames
            .iter()
            .map(|frame| {
                frame["events"]
                    .as_array()
                    .expect("batch events array")
                    .iter()
                    .map(|item| item["seq"].as_u64().unwrap())
                    .collect()
            })
            .collect();
        assert_eq!(seqs, vec![vec![1, 2], vec![3], vec![4]]);
    }

    #[test]
    fn emit_open_events_emits_nothing_for_empty_log() {
        let mut frames = Vec::new();
        emit_open_events_with_limit(&[], OPEN_REPLAY_BATCH_BYTES, |frame| frames.push(frame));
        assert!(frames.is_empty());
    }
}
