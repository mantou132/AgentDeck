use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use agent_client_protocol::{
    Agent,
    schema::{
        MaybeUndefined,
        v1::{
            ContentBlock, ContentChunk, DeleteSessionRequest, ForkSessionRequest, IdleStopReason,
            ListSessionsRequest, PromptRequest, SessionId, SessionUpdate, StateUpdate, TextContent,
        },
    },
};
use anyhow::{Context, Result};
use serde::Serialize;
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::peer::RpcErrorCode;

mod catalog;
mod error_classifier;
mod login;
mod meta;
pub(crate) mod process;
pub(crate) mod provision;
mod runtime;
mod session;
mod types;

#[cfg(test)]
mod lifecycle_tests;

pub use catalog::{allowed_agents, custom_agent_list, init_allowed_agents};
#[cfg(test)]
pub(crate) use error_classifier::anyhow_error_code;
pub(crate) use error_classifier::{classify_acp_error, classify_anyhow_error};
pub(crate) use login::{AgentLoginPlan, prepare_agent_login, run_agent_login};
pub use login::{login_agent, logout_agent, open_agent};
pub(crate) use meta::SessionMetaStore;
use provision::prepare_agent_command;
pub(crate) use provision::{find_command_file, inspect_managed_binary, user_path_entries};
use runtime::{AcpRuntime, AgentConnection, StartedSessionMeta};
use session::{SessionExit, run_session_actor};
pub use types::*;

fn resolve_cwd(cwd: Option<PathBuf>) -> Result<PathBuf> {
    match cwd {
        Some(cwd) => Ok(cwd),
        None => std::env::current_dir().context("failed to resolve current directory"),
    }
}

fn ensure_new_session_cwd(cwd: Option<PathBuf>) -> Result<Option<PathBuf>> {
    let Some(cwd) = cwd else {
        return Ok(None);
    };
    std::fs::create_dir_all(&cwd)
        .with_context(|| format!("failed to create session directory: {}", cwd.display()))?;
    Ok(Some(cwd))
}

fn ensure_loaded_session_cwd(cwd: Option<PathBuf>) -> Result<Option<PathBuf>> {
    let cwd = resolve_cwd(cwd)?;
    if !cwd.exists() {
        anyhow::bail!("session directory does not exist: {}", cwd.display());
    }
    if !cwd.is_dir() {
        anyhow::bail!("session cwd is not a directory: {}", cwd.display());
    }
    Ok(Some(cwd))
}

/// Unique epoch string per live `SessionActor` instance, incorporating process
/// boot time so daemon restarts never collide with previous epochs.
fn next_epoch() -> String {
    static BOOT_ID: OnceLock<u128> = OnceLock::new();
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let boot = *BOOT_ID.get_or_init(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
    });
    let id = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{boot}-{id}")
}

type SessionMap = Arc<Mutex<HashMap<AgentSessionKey, AgentSession>>>;

const SHUTDOWN_SESSIONS_TIMEOUT: Duration = Duration::from_secs(2);
const RUNTIME_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const DEFAULT_SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const DEFAULT_RETAINED_IDLE_SESSIONS: usize = 3;
const DEFAULT_RETAINED_IDLE_TIMEOUT: Duration = Duration::from_secs(2 * 60 * 60);

/// `codex-acp` holds a cross-process writer lock on an open thread, so it is
/// excluded from extended idle retention to avoid blocking desktop access.
pub(super) fn supports_idle_retention(agent: &str) -> bool {
    agent != "codex-acp"
}

/// Shared LRU retention policy for recently active idle sessions.
#[derive(Clone)]
pub(super) struct IdleRetention {
    sessions: SessionMap,
    max_retained: usize,
    retained_timeout: Duration,
    notify: Arc<tokio::sync::Notify>,
}

impl IdleRetention {
    pub(super) fn notify_idle_changed(&self) {
        self.notify.notify_waiters();
    }

    pub(super) async fn should_retain(
        &self,
        agent: &str,
        session_id: &str,
        idle_since: tokio::time::Instant,
    ) -> bool {
        if self.max_retained == 0
            || !supports_idle_retention(agent)
            || idle_since.elapsed() >= self.retained_timeout
        {
            return false;
        }
        let sessions = self.sessions.lock().await;
        let newer_idle = sessions
            .iter()
            .filter(|(key, session)| {
                if !supports_idle_retention(&key.agent)
                    || (key.agent == agent && key.session_id == session_id)
                {
                    return false;
                }
                match session.status.borrow().idle_since {
                    Some(other_since) => {
                        other_since > idle_since
                            || (other_since == idle_since
                                && (key.agent.as_str(), key.session_id.as_str())
                                    > (agent, session_id))
                    }
                    None => false,
                }
            })
            .count();
        newer_idle < self.max_retained
    }
}

#[derive(Clone)]
pub struct AgentSessionManager {
    sessions: SessionMap,
    /// Created on first use so agents added by the fetched registry can launch.
    runtimes: Arc<std::sync::Mutex<HashMap<String, AcpRuntime>>>,
    observer: Option<Arc<dyn SessionObserver>>,
    meta: Arc<SessionMetaStore>,
    idle_timeout: Duration,
    max_retained_idle: usize,
    retained_idle_timeout: Duration,
    idle_notify: Arc<tokio::sync::Notify>,
    shutting_down: CancellationToken,
}

/// Handle to a session actor.
#[derive(Clone)]
struct AgentSession {
    tx: mpsc::Sender<SessionCommand>,
    child_tx: mpsc::UnboundedSender<ChildUpdate>,
    status: watch::Receiver<SessionStatus>,
    closing: CancellationToken,
    stopped: watch::Receiver<bool>,
}

impl AgentSession {
    async fn wait_closed(&self) {
        let mut stopped = self.stopped.clone();
        let _ = stopped.wait_for(|stopped| *stopped).await;
    }
}

/// Published by the actor for lock-free queries (`active_sessions`,
/// `pending_user_inputs`, concurrent open checks, idle-restart checks).
#[derive(Clone, Default)]
struct SessionStatus {
    ready: bool,
    /// A prompt turn runs, until the agent ends it.
    busy: bool,
    has_control_tasks: bool,
    has_subscribers: bool,
    cwd: Option<String>,
    title: Option<String>,
    updated_at: Option<String>,
    /// Unanswered requests, kept so a reloaded or reconnected device can show
    /// them again.
    pending_inputs: Vec<UserInput>,
    idle_since: Option<tokio::time::Instant>,
}

impl SessionStatus {
    /// Whether the session is running active work that must not be interrupted
    /// by a deferred runtime restart.
    fn is_active_work(&self) -> bool {
        !self.ready || self.busy || !self.pending_inputs.is_empty() || self.has_control_tasks
    }
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct AgentSessionKey {
    agent: String,
    session_id: String,
}

impl AgentSessionKey {
    fn new(agent: &str, session_id: &str) -> Self {
        Self {
            agent: agent.to_string(),
            session_id: session_id.to_string(),
        }
    }
}

struct PromptTurn {
    prompt: String,
    attachments: Vec<Attachment>,
    voice_chat: bool,
    client_message_id: Option<String>,
    originator_peer_id: Option<u64>,
    subscriber: Option<SessionSubscriber>,
    idle_timeout: Duration,
    accepted: oneshot::Sender<Result<()>>,
    completion: oneshot::Sender<PromptCompletion>,
}

enum SessionCommand {
    Prompt(PromptTurn),
    Cancel,
    Subscribe {
        subscriber: Option<SessionSubscriber>,
        since_epoch: Option<String>,
        since_seq: u64,
        reply: oneshot::Sender<OpenedSession>,
    },
    Unsubscribe {
        peer_id: u64,
    },
    UnsubscribeAll,
    SetMode {
        mode_id: String,
        reply: oneshot::Sender<Result<(), String>>,
    },
    SetConfig {
        config_id: String,
        value: String,
        reply: oneshot::Sender<Result<serde_json::Value, String>>,
    },
    /// A permission request or question from the agent; dropping `answer`
    /// cancels it.
    UserInput {
        input: UserInput,
        answer: oneshot::Sender<serde_json::Value>,
    },
    AnswerUserInput {
        request_id: String,
        response: serde_json::Value,
        reply: oneshot::Sender<bool>,
    },
    /// Cancel a subagent's current work; `false` when it doesn't allow it.
    CancelChild {
        session_id: String,
        reply: oneshot::Sender<bool>,
    },
    Suggestion(String),
}

enum StartOutcome {
    Created(CreatedSession),
    Opened(OpenedSession),
}

impl AgentSessionManager {
    #[cfg(test)]
    pub fn new(observer: Option<Arc<dyn SessionObserver>>) -> Self {
        Self::with_meta(observer, SessionMetaStore::in_memory())
    }

    pub(crate) fn with_meta(
        observer: Option<Arc<dyn SessionObserver>>,
        meta: Arc<SessionMetaStore>,
    ) -> Self {
        Self {
            sessions: Arc::default(),
            runtimes: Arc::default(),
            observer,
            meta,
            idle_timeout: DEFAULT_SESSION_IDLE_TIMEOUT,
            max_retained_idle: DEFAULT_RETAINED_IDLE_SESSIONS,
            retained_idle_timeout: DEFAULT_RETAINED_IDLE_TIMEOUT,
            idle_notify: Arc::new(tokio::sync::Notify::new()),
            shutting_down: CancellationToken::new(),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_idle_timeout(mut self, idle_timeout: Duration) -> Self {
        self.idle_timeout = idle_timeout;
        self.retained_idle_timeout = idle_timeout;
        self
    }

    #[cfg(test)]
    pub(crate) fn with_idle_retention(
        mut self,
        max_retained: usize,
        retained_timeout: Duration,
    ) -> Self {
        self.max_retained_idle = max_retained;
        self.retained_idle_timeout = retained_timeout;
        self
    }

    fn runtime(&self, agent: &str) -> AcpRuntime {
        let on_update_ready: Option<provision::OnUpdateReady> =
            tokio::runtime::Handle::try_current().ok().map(|handle| {
                let manager = self.clone();
                Arc::new(move |updated_agent: &str| {
                    let manager = manager.clone();
                    let updated_agent = updated_agent.to_string();
                    handle.spawn(async move {
                        manager.on_agent_updated(&updated_agent).await;
                    });
                }) as provision::OnUpdateReady
            });
        self.runtimes
            .lock()
            .expect("runtimes lock poisoned")
            .entry(agent.to_string())
            .or_insert_with(|| {
                AcpRuntime::new(
                    agent.to_string(),
                    self.sessions.clone(),
                    on_update_ready,
                    self.shutting_down.child_token(),
                )
            })
            .clone()
    }

    /// Start `agent` if it isn't running; `status` reports the progress
    /// meanwhile.
    pub async fn prepare(&self, agent: &str) -> Result<()> {
        self.runtime(agent).connection().await.map(drop)
    }

    pub fn agent_status(&self, agent: &str) -> watch::Receiver<Option<AgentStatus>> {
        self.runtime(agent).status.subscribe()
    }

    /// Authentication methods advertised by `agent` during `initialize`, if it
    /// is currently connected.
    pub async fn auth_methods(&self, agent: &str) -> Vec<AuthMethodInfo> {
        let runtime = self
            .runtimes
            .lock()
            .expect("runtimes lock poisoned")
            .get(agent)
            .cloned();
        match runtime {
            Some(runtime) => runtime.auth_methods().await,
            None => Vec::new(),
        }
    }

    pub(crate) async fn raw_auth_methods(
        &self,
        agent: &str,
    ) -> Vec<agent_client_protocol::schema::v1::AuthMethod> {
        let runtime = self
            .runtimes
            .lock()
            .expect("runtimes lock poisoned")
            .get(agent)
            .cloned();
        match runtime {
            Some(runtime) => runtime.raw_auth_methods().await,
            None => Vec::new(),
        }
    }

    /// Run ACP `authenticate(method_id)` on `agent`'s active connection.
    pub async fn authenticate(
        &self,
        agent: &str,
        method_id: &str,
        meta: Option<agent_client_protocol::schema::v1::Meta>,
    ) -> Result<()> {
        self.runtime(agent)
            .authenticate(method_id.to_string(), meta)
            .await
    }

    /// Stop `agent`'s persistent subprocess and close its sessions so the next
    /// call starts fresh (e.g. after a terminal login wrote new credentials).
    pub async fn restart_runtime(&self, agent: &str) {
        let matching: Vec<AgentSession> = {
            let sessions = self.sessions.lock().await;
            sessions
                .iter()
                .filter(|(key, _)| key.agent == agent)
                .map(|(_, session)| session.clone())
                .collect()
        };
        for session in matching {
            session.closing.cancel();
            session.wait_closed().await;
        }
        let runtime = self
            .runtimes
            .lock()
            .expect("runtimes lock poisoned")
            .remove(agent);
        if let Some(runtime) = runtime {
            runtime.shutdown().await;
        }
    }

    /// Mark `agent`'s runtime to stop as soon as none of its sessions have
    /// active work, so the next operation lazily launches a fresh process.
    /// No-op if `agent` is not currently running or connecting.
    pub async fn request_restart_when_idle(&self, agent: &str) {
        let runtime = self
            .runtimes
            .lock()
            .expect("runtimes lock poisoned")
            .get(agent)
            .cloned();
        let Some(runtime) = runtime else {
            return;
        };
        {
            let mut state = runtime.state.lock().await;
            if state.connection.is_none() && !state.connecting {
                return;
            }
            state.restart_pending = true;
        }
        self.try_recycle_runtime(agent).await;
    }

    /// Recycle every running process-level skill agent (`opencode`, `free`,
    /// `codebuddy-code`, `github-copilot-cli`, `grok-build`) once idle.
    pub async fn restart_process_skill_agents_when_idle(&self) {
        let agents: Vec<String> = self
            .runtimes
            .lock()
            .expect("runtimes lock poisoned")
            .keys()
            .filter(|id| catalog::skill_delivery(id) == catalog::SkillDelivery::ProcessArgs)
            .cloned()
            .collect();
        for agent in agents {
            self.request_restart_when_idle(&agent).await;
        }
    }

    /// Called when a background managed-binary or npx update finishes writing
    /// its new manifest; recycles every running agent sharing that install
    /// (e.g. `opencode` and `free`) once idle.
    pub(super) async fn on_agent_updated(&self, updated_agent: &str) {
        let agents: Vec<String> = self
            .runtimes
            .lock()
            .expect("runtimes lock poisoned")
            .keys()
            .filter(|id| *id == updated_agent || catalog::managed_binary_agent(id) == updated_agent)
            .cloned()
            .collect();
        for agent in agents {
            self.request_restart_when_idle(&agent).await;
        }
    }

    /// If `agent` has a pending restart and all of its sessions are idle, close
    /// those sessions, notify subscribed clients via `agent_session_recycled`,
    /// and stop the subprocess (without immediately respawning).
    async fn try_recycle_runtime(&self, agent: &str) {
        if self.shutting_down.is_cancelled() {
            return;
        }
        let runtime = self
            .runtimes
            .lock()
            .expect("runtimes lock poisoned")
            .get(agent)
            .cloned();
        let Some(runtime) = runtime else {
            return;
        };

        // Lock order: `sessions` then `runtime.state` (never reversed).
        let (matching, restarting_tx) = {
            let sessions = self.sessions.lock().await;
            let mut state = runtime.state.lock().await;
            if !state.restart_pending || state.restarting.is_some() {
                return;
            }
            let Some(connection) = state.connection.as_ref() else {
                // Still connecting or already disconnected.
                if !state.connecting {
                    state.restart_pending = false;
                }
                return;
            };
            let load_supported = connection.capabilities.load_session;
            let mut matching = Vec::new();
            for (key, session) in sessions.iter() {
                if key.agent != agent {
                    continue;
                }
                let status = session.status.borrow();
                if status.is_active_work() {
                    return;
                }
                if !load_supported && status.has_subscribers {
                    return;
                }
                matching.push((
                    key.session_id.clone(),
                    session.clone(),
                    status.has_subscribers,
                ));
            }
            state.restart_pending = false;
            let (restarting_tx, restarting_rx) = watch::channel(false);
            state.restarting = Some(restarting_rx);
            for (_, session, _) in &matching {
                session.closing.cancel();
            }
            (matching, restarting_tx)
        };

        tracing::info!(
            "Recycling idle {} ACP runtime ({} session(s) closed)",
            agent,
            matching.len()
        );
        for (_, session, _) in &matching {
            session.wait_closed().await;
        }
        if let Some(observer) = &self.observer {
            for (session_id, _, had_subscribers) in &matching {
                if *had_subscribers {
                    observer.on_session_recycled(agent, session_id);
                }
            }
        }
        runtime.finish_recycle(restarting_tx).await;
    }

    pub async fn create_session(
        &self,
        agent: &str,
        cwd: Option<PathBuf>,
        context: SessionContext,
        subscriber: Option<SessionSubscriber>,
    ) -> Result<CreatedSession> {
        let cwd = ensure_new_session_cwd(cwd)?;
        match self
            .start_session(agent, cwd, None, context, subscriber)
            .await?
        {
            StartOutcome::Created(ready) => Ok(ready),
            StartOutcome::Opened(_) => unreachable!("create_session never returns Opened"),
        }
    }

    /// The client skips redundant set requests for choices already active at
    /// creation.
    pub fn remember_initial_config(&self, created: &CreatedSession, selected: &serde_json::Value) {
        let Some(selected) = selected.as_object().filter(|values| !values.is_empty()) else {
            return;
        };
        let confirmed = selected.iter().filter_map(|(id, value)| {
            let value = value.as_str()?;
            let active = created
                .config_options
                .as_ref()
                .and_then(|options| options.as_array())
                .and_then(|options| options.iter().find(|option| option["id"] == *id))
                .map(|option| &option["currentValue"])
                .or_else(|| {
                    created
                        .modes
                        .as_ref()
                        .filter(|_| id == "mode")
                        .map(|modes| &modes["currentModeId"])
                });
            (active?.as_str()? == value).then_some((id.as_str(), value))
        });
        self.meta
            .set_config_values(&created.agent, &created.session_id, confirmed);
    }

    /// Idempotently open and subscribe to a session. If a live actor already
    /// exists, attaches the subscriber and replays coalesced events (either
    /// incrementally when `since_epoch` matches and `since_seq <= seq`, or
    /// full replay otherwise). Otherwise loads the session from ACP.
    #[allow(clippy::too_many_arguments)]
    pub async fn open_session(
        &self,
        agent: &str,
        session_id: &str,
        cwd: Option<PathBuf>,
        context: SessionContext,
        subscriber: Option<SessionSubscriber>,
        since_epoch: Option<String>,
        since_seq: u64,
    ) -> Result<OpenedSession> {
        let cwd = ensure_loaded_session_cwd(cwd)?;
        let key = AgentSessionKey::new(agent, session_id);
        loop {
            let existing = {
                let sessions = self.sessions.lock().await;
                if self.shutting_down.is_cancelled() {
                    anyhow::bail!("Daemon is shutting down");
                }
                sessions.get(&key).cloned()
            };
            if let Some(session) = existing {
                if session.closing.is_cancelled() {
                    session.wait_closed().await;
                    continue;
                }
                let (reply, reply_rx) = oneshot::channel();
                let sent = session
                    .tx
                    .send(SessionCommand::Subscribe {
                        subscriber: subscriber.clone(),
                        since_epoch: since_epoch.clone(),
                        since_seq,
                        reply,
                    })
                    .await;
                if sent.is_ok()
                    && let Ok(opened) = reply_rx.await
                {
                    return Ok(opened);
                }
                // The actor closed while we tried to subscribe. Only loop to
                // reload if it had already been ready (e.g. reclaimed idle);
                // if an in-flight load failed, propagate an error instead of
                // triggering a second failing load.
                let was_ready = session.status.borrow().ready;
                session.wait_closed().await;
                if was_ready {
                    continue;
                }
                anyhow::bail!("ACP agent session stopped before it was ready");
            }

            // Try to claim and load from ACP.
            match self
                .start_session(
                    agent,
                    cwd.clone(),
                    Some(SessionId::from(session_id.to_string())),
                    context.clone(),
                    subscriber.clone(),
                )
                .await
            {
                Ok(StartOutcome::Opened(opened)) => return Ok(opened),
                Ok(StartOutcome::Created(_)) => {
                    unreachable!("open_session load never returns Created")
                }
                Err(err) if err.downcast_ref::<AlreadyActive>().is_some() => {
                    // Another caller claimed the slot right before us; loop to
                    // subscribe to it.
                    continue;
                }
                Err(err) => return Err(err),
            }
        }
    }

    async fn start_session(
        &self,
        agent: &str,
        cwd: Option<PathBuf>,
        load: Option<SessionId>,
        context: SessionContext,
        subscriber: Option<SessionSubscriber>,
    ) -> Result<StartOutcome> {
        if self.shutting_down.is_cancelled() {
            anyhow::bail!("Daemon is shutting down");
        }
        let cwd = resolve_cwd(cwd)?;
        let (tx, rx) = mpsc::channel(32);
        let (child_tx, child_rx) = mpsc::unbounded_channel();
        let (status_tx, status) = watch::channel(SessionStatus {
            cwd: Some(cwd.to_string_lossy().into_owned()),
            ..SessionStatus::default()
        });
        let (stopped_tx, stopped) = watch::channel(false);
        let handle = AgentSession {
            tx,
            child_tx,
            status,
            closing: CancellationToken::new(),
            stopped,
        };
        // A timed-out create/load must not leave a detached actor behind.
        let close_on_drop = handle.closing.clone().drop_guard();
        let creating = load.is_none();
        if let Some(session_id) = &load {
            let key = AgentSessionKey::new(agent, &session_id.to_string());
            let mut sessions = self.sessions.lock().await;
            if self.shutting_down.is_cancelled() {
                anyhow::bail!("Daemon is shutting down");
            }
            if sessions.contains_key(&key) {
                return Err(anyhow::Error::new(AlreadyActive));
            }
            sessions.insert(key, handle.clone());
        }

        let (ready_tx, ready_rx) = oneshot::channel();
        let runtime = self.runtime(agent);
        let epoch = next_epoch();
        let retention = IdleRetention {
            sessions: self.sessions.clone(),
            max_retained: self.max_retained_idle,
            retained_timeout: self.retained_idle_timeout,
            notify: self.idle_notify.clone(),
        };
        let on_idle_check: Arc<dyn Fn() + Send + Sync> = {
            let manager = self.clone();
            let agent = agent.to_string();
            Arc::new(move || {
                let manager = manager.clone();
                let agent = agent.clone();
                tokio::spawn(async move {
                    manager.try_recycle_runtime(&agent).await;
                });
            })
        };
        let actor = run_session_actor(
            cwd,
            load,
            context,
            subscriber,
            epoch,
            self.idle_timeout,
            retention,
            on_idle_check,
            self.observer.clone(),
            self.meta.clone(),
            runtime.clone(),
            rx,
            child_rx,
            status_tx,
            ready_tx,
            handle.closing.clone(),
        );
        let sessions = self.sessions.clone();
        let observer = self.observer.clone();
        let actor_handle = handle.clone();
        let manager_on_exit = self.clone();
        let agent_on_exit = agent.to_string();
        tokio::spawn(async move {
            let exit = actor.await;
            {
                let mut sessions = sessions.lock().await;
                let key = sessions
                    .iter()
                    .find(|(_, session)| session.tx.same_channel(&actor_handle.tx))
                    .map(|(key, _)| key.clone());
                if let Some(key) = key {
                    sessions.remove(&key);
                    runtime.forget_children(&key.session_id);
                    // Only unexpected runtime/connection failures broadcast
                    // `agent_session_ended`. Explicit close and idle
                    // reclamation exit quietly.
                    if exit == SessionExit::Failed
                        && let Some(observer) = observer
                    {
                        observer.on_session_ended(&key.agent, &key.session_id);
                    }
                }
                // Under the lock, so registering a created session sees it.
                stopped_tx.send_replace(true);
            }
            manager_on_exit.try_recycle_runtime(&agent_on_exit).await;
        });

        // Readiness is bounded by the caller's timeout, not here.
        let outcome = match ready_rx.await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(err)) => return Err(err),
            Err(_) => anyhow::bail!("ACP agent session stopped before it was ready"),
        };
        if creating {
            let session_id = match &outcome {
                StartOutcome::Created(ready) => ready.session_id.clone(),
                StartOutcome::Opened(opened) => opened.session_id.clone(),
            };
            // The agent assigned the session id.
            let mut sessions = self.sessions.lock().await;
            if self.shutting_down.is_cancelled() {
                anyhow::bail!("Daemon is shutting down");
            }
            if *handle.stopped.borrow() {
                anyhow::bail!("ACP agent session stopped before it was ready");
            }
            sessions.insert(AgentSessionKey::new(agent, &session_id), handle);
        }
        close_on_drop.disarm();
        Ok(outcome)
    }

    /// Start a prompt turn on an active session and return immediately once
    /// accepted by the actor. Events stream to all subscribed peers; the
    /// returned `PromptHandle::completion` resolves when the turn finishes.
    pub async fn start_prompt(
        &self,
        agent: &str,
        session_id: &str,
        options: PromptOptions,
    ) -> Result<PromptHandle> {
        let (accepted, accepted_rx) = oneshot::channel();
        let (completion, completion_rx) = oneshot::channel();
        self.send_command(
            agent,
            session_id,
            SessionCommand::Prompt(PromptTurn {
                prompt: options.prompt,
                attachments: options.attachments,
                voice_chat: options.voice_chat,
                client_message_id: options.client_message_id,
                originator_peer_id: options.originator_peer_id,
                subscriber: options.subscriber,
                idle_timeout: Duration::from_secs(options.timeout_secs),
                accepted,
                completion,
            }),
        )
        .await?;
        match accepted_rx.await {
            Ok(Ok(())) => Ok(PromptHandle {
                completion: completion_rx,
            }),
            Ok(Err(err)) => Err(err),
            Err(_) => anyhow::bail!("ACP agent session closed before accepting prompt"),
        }
    }

    /// Remove `peer_id` from a session's subscribers without closing or
    /// cancelling the session.
    pub async fn unsubscribe_session(&self, agent: &str, session_id: &str, peer_id: u64) {
        let key = AgentSessionKey::new(agent, session_id);
        let session = self.sessions.lock().await.get(&key).cloned();
        if let Some(session) = session {
            let _ = session
                .tx
                .send(SessionCommand::Unsubscribe { peer_id })
                .await;
        }
    }

    /// Remove `peer_id` from every active session (called when a peer
    /// disconnects or reconnects on a fresh socket).
    pub async fn unsubscribe_peer(&self, peer_id: u64) {
        let sessions: Vec<AgentSession> = self.sessions.lock().await.values().cloned().collect();
        for session in sessions {
            let _ = session
                .tx
                .send(SessionCommand::Unsubscribe { peer_id })
                .await;
        }
    }

    /// Clear all subscribers across every active session (called when the host
    /// loses its relay connection).
    pub async fn unsubscribe_all_peers(&self) {
        let sessions: Vec<AgentSession> = self.sessions.lock().await.values().cloned().collect();
        for session in sessions {
            let _ = session.tx.send(SessionCommand::UnsubscribeAll).await;
        }
    }

    /// Sessions with a prompt currently running, for populating client session
    /// lists and reconnecting clients.
    pub async fn active_sessions(&self) -> Vec<ActiveSessionInfo> {
        self.sessions
            .lock()
            .await
            .iter()
            .filter_map(|(key, session)| {
                let status = session.status.borrow();
                status.busy.then(|| ActiveSessionInfo {
                    agent: key.agent.clone(),
                    session_id: key.session_id.clone(),
                    cwd: status.cwd.clone(),
                    title: status.title.clone(),
                    updated_at: status.updated_at.clone(),
                })
            })
            .collect()
    }

    /// Unanswered user input requests of all sessions.
    pub async fn pending_user_inputs(&self) -> Vec<UserInput> {
        self.sessions
            .lock()
            .await
            .values()
            .flat_map(|session| session.status.borrow().pending_inputs.clone())
            .collect()
    }

    /// Answer a pending user input request: `{ optionId }` for a permission
    /// (without it the tool call is cancelled), an ACP
    /// `CreateElicitationResponse` for a form elicitation. `false` when it is
    /// no longer pending.
    pub async fn answer_user_input(
        &self,
        agent: &str,
        session_id: &str,
        request_id: &str,
        response: serde_json::Value,
    ) -> bool {
        let (reply, reply_rx) = oneshot::channel();
        let command = SessionCommand::AnswerUserInput {
            request_id: request_id.to_string(),
            response,
            reply,
        };
        self.send_command(agent, session_id, command).await.is_ok()
            && reply_rx.await.unwrap_or(false)
    }

    /// Cancel the in-flight prompt of a session. The turn settles with the
    /// partial answer and a `turn_ended` event carrying the cancel reason.
    pub async fn cancel(&self, agent: &str, session_id: &str) -> bool {
        let key = AgentSessionKey::new(agent, session_id);
        let Some(session) = self.sessions.lock().await.get(&key).cloned() else {
            return false;
        };
        session.tx.send(SessionCommand::Cancel).await.is_ok()
    }

    /// Cancel a subagent's current work (`session/cancel` on the child), when
    /// it advertises `cancel`; its pending requests settle cancelled.
    pub async fn cancel_child(
        &self,
        agent: &str,
        session_id: &str,
        child_session_id: &str,
    ) -> bool {
        let (reply, reply_rx) = oneshot::channel();
        let command = SessionCommand::CancelChild {
            session_id: child_session_id.to_string(),
            reply,
        };
        self.send_command(agent, session_id, command).await.is_ok()
            && reply_rx.await.unwrap_or(false)
    }

    /// Switch the session mode (`session/set_mode`), e.g. plan mode.
    pub async fn set_mode(&self, agent: &str, session_id: &str, mode_id: &str) -> Result<()> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.send_command(
            agent,
            session_id,
            SessionCommand::SetMode {
                mode_id: mode_id.to_string(),
                reply: reply_tx,
            },
        )
        .await?;
        match reply_rx.await {
            Ok(Ok(())) => {
                self.meta
                    .set_config_values(agent, session_id, [("mode", mode_id)]);
                Ok(())
            }
            Ok(Err(err)) => anyhow::bail!(err),
            Err(_) => anyhow::bail!("ACP agent session closed before responding"),
        }
    }

    /// Set a session config option (`session/set_config_option`). Returns the
    /// refreshed config options reported by the agent.
    pub async fn set_config_option(
        &self,
        agent: &str,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<serde_json::Value> {
        let response = self
            .apply_config_option(agent, session_id, config_id, value)
            .await?;
        if response["configOptions"].as_array().is_some_and(|options| {
            options
                .iter()
                .any(|option| option["id"] == config_id && option["currentValue"] == value)
        }) {
            self.meta
                .set_config_values(agent, session_id, [(config_id, value)]);
        }
        Ok(response)
    }

    /// Scheduled runs apply their task snapshot without creating user
    /// preferences.
    pub async fn apply_config_option(
        &self,
        agent: &str,
        session_id: &str,
        config_id: &str,
        value: &str,
    ) -> Result<serde_json::Value> {
        let (reply_tx, reply_rx) = oneshot::channel();
        self.send_command(
            agent,
            session_id,
            SessionCommand::SetConfig {
                config_id: config_id.to_string(),
                value: value.to_string(),
                reply: reply_tx,
            },
        )
        .await?;
        match reply_rx.await {
            Ok(Ok(response)) => Ok(response),
            Ok(Err(err)) => anyhow::bail!(err),
            Err(_) => anyhow::bail!("ACP agent session closed before responding"),
        }
    }

    async fn session(&self, agent: &str, session_id: &str) -> Result<AgentSession> {
        let key = AgentSessionKey::new(agent, session_id);
        self.sessions
            .lock()
            .await
            .get(&key)
            .filter(|session| !session.closing.is_cancelled())
            .cloned()
            .with_context(|| format!("Unknown {agent} ACP session: {session_id}"))
    }

    async fn send_command(
        &self,
        agent: &str,
        session_id: &str,
        command: SessionCommand,
    ) -> Result<()> {
        let session = self.session(agent, session_id).await?;
        session
            .tx
            .send(command)
            .await
            .context("ACP agent session is closed")
    }

    pub async fn close_session(&self, agent: &str, session_id: &str) -> bool {
        let key = AgentSessionKey::new(agent, session_id);
        let Some(session) = self.sessions.lock().await.get(&key).cloned() else {
            return false;
        };
        // Keep it registered until the actor has released its ACP handle and
        // permission state. Concurrent close/open calls wait for the same
        // cleanup.
        session.closing.cancel();
        session.wait_closed().await;
        true
    }

    /// Gracefully close all active ACP sessions and shut down agent runtimes.
    pub async fn shutdown(&self) {
        self.shutting_down.cancel();

        let sessions: Vec<AgentSession> = {
            let sessions = self.sessions.lock().await;
            sessions.values().cloned().collect()
        };
        if !sessions.is_empty() {
            tracing::info!("Closing {} active ACP session(s)...", sessions.len());
            let mut closing = tokio::task::JoinSet::new();
            for session in sessions {
                session.closing.cancel();
                closing.spawn(async move {
                    session.wait_closed().await;
                });
            }
            if tokio::time::timeout(SHUTDOWN_SESSIONS_TIMEOUT, async {
                while closing.join_next().await.is_some() {}
            })
            .await
            .is_err()
            {
                tracing::warn!("Timed out closing active ACP sessions during shutdown");
            }
        }

        let runtimes: Vec<AcpRuntime> = {
            self.runtimes
                .lock()
                .expect("runtimes lock poisoned")
                .values()
                .cloned()
                .collect()
        };
        if !runtimes.is_empty() {
            let mut stopping = tokio::task::JoinSet::new();
            for runtime in runtimes {
                stopping.spawn(async move {
                    runtime.shutdown().await;
                });
            }
            while stopping.join_next().await.is_some() {}
        }
    }

    /// List sessions persisted by an ACP agent (`session/list`). This does not
    /// create live actors, so remote clients can discover a session first and
    /// explicitly load it afterwards.
    pub async fn list_sessions(
        &self,
        agent: &str,
        cwd: Option<PathBuf>,
        cursor: Option<String>,
    ) -> Result<serde_json::Value> {
        let AgentConnection {
            connection,
            capabilities,
            ..
        } = self.runtime(agent).connection().await?;
        if (agent == "opencode" && login::opencode_needs_login().await)
            || (agent == "pi-acp" && login::pi_needs_login())
        {
            return Err(agent_client_protocol::Error::auth_required().into());
        }
        let session_skills_supported = match catalog::skill_delivery(agent) {
            catalog::SkillDelivery::ProcessArgs | catalog::SkillDelivery::WatchedMount => true,
            catalog::SkillDelivery::SessionDirectories => capabilities
                .session_capabilities
                .additional_directories
                .is_some(),
        };
        let session_fork_supported = capabilities.session_capabilities.fork.is_some()
            && matches!(agent, "claude-acp" | "codex-acp");
        let mut list = if capabilities.session_capabilities.list.is_none() {
            self.meta.list_sessions(agent, cwd.as_deref())
        } else {
            let mut request = ListSessionsRequest::new();
            if let Some(cwd) = cwd {
                request = request.cwd(cwd);
            }
            if let Some(cursor) = cursor {
                request = request.cursor(cursor);
            }
            // Codex ACP defaults to 50 rows and supports up to 100 per page.
            if agent == "codex-acp" {
                request = request.meta(serde_json::Map::from_iter([(
                    "jetbrains".to_string(),
                    serde_json::json!({ "air": { "list": { "limit": 1000 } } }),
                )]));
            }
            let response = connection
                .send_request_to(Agent, request)
                .block_task()
                .await?;
            self.meta.annotate_list(agent, to_json(response))
        };
        if let Some(object) = list.as_object_mut() {
            object.insert(
                "sessionSkillsSupported".to_string(),
                serde_json::Value::Bool(session_skills_supported),
            );
            object.insert(
                "sessionForkSupported".to_string(),
                serde_json::Value::Bool(session_fork_supported),
            );
        }
        Ok(list)
    }

    pub async fn delete_session(&self, agent: &str, session_id: &str) -> Result<()> {
        // Release any live actor (and running turn) before asking the agent to
        // delete storage.
        self.close_session(agent, session_id).await;
        self.meta.mark_deleted(agent, session_id);
        match self.runtime(agent).connection().await {
            Ok(AgentConnection {
                connection,
                capabilities,
                ..
            }) if capabilities.session_capabilities.delete.is_some() => {
                if let Err(err) = connection
                    .send_request_to(
                        Agent,
                        DeleteSessionRequest::new(SessionId::from(session_id.to_string())),
                    )
                    .block_task()
                    .await
                {
                    tracing::warn!("ACP session/delete failed for {agent}/{session_id}: {err}");
                }
            }
            Ok(_) => {}
            Err(err) => {
                tracing::warn!(
                    "Skipping ACP session/delete for {agent}/{session_id} (agent unavailable): \
                     {err}"
                );
            }
        }
        if let Some(observer) = &self.observer {
            observer.on_session_deleted(agent, session_id);
        }
        Ok(())
    }

    /// Persist `unread` state for a session and broadcast the change to all
    /// connected devices. Works without loading an ACP actor.
    pub fn set_session_unread(&self, agent: &str, session_id: &str, unread: bool) {
        self.meta.set_unread(agent, session_id, unread);
        if let Some(observer) = &self.observer {
            observer.on_session_unread(agent, session_id, unread);
        }
    }

    /// Fork a persisted session (`session/fork`) up to and including the agent
    /// message `message_id`. Like list and delete this creates no live actor;
    /// the client loads the new session afterwards.
    pub async fn fork_session(
        &self,
        agent: &str,
        session_id: &str,
        cwd: Option<PathBuf>,
        message_id: &str,
    ) -> Result<ForkedSession> {
        let AgentConnection {
            connection,
            capabilities,
            ..
        } = self.runtime(agent).connection().await?;
        if capabilities.session_capabilities.fork.is_none() {
            anyhow::bail!("{agent} does not support forking sessions");
        }
        let parent_title = {
            let key = AgentSessionKey::new(agent, session_id);
            let live_title = self
                .sessions
                .lock()
                .await
                .get(&key)
                .and_then(|session| session.status.borrow().title.clone());
            live_title.or_else(|| self.meta.get(agent, session_id).title)
        };
        let resolved_cwd = resolve_cwd(cwd)?;
        let cwd_str = resolved_cwd.to_string_lossy().into_owned();
        let request = ForkSessionRequest::new(
            SessionId::from(session_id.to_string()),
            resolved_cwd,
        )
        .meta(serde_json::Map::from_iter([(
            // ACP has no fork point yet; claude-agent-acp reads the one
            // JetBrains AIR sends.
            "jetbrains".to_string(),
            serde_json::json!({ "air": { "fork": { "version": 1, "messageId": message_id } } }),
        )]));
        let response = connection
            .send_request_to(Agent, request)
            .block_task()
            .await?;
        let forked_id = response.session_id.to_string();
        let title = parent_title.map(|t| format!("{t} (fork)"));
        let updated_at = meta::now_iso();
        let recorded = self.meta.record_created(
            agent,
            &forked_id,
            capabilities
                .session_capabilities
                .list
                .is_none()
                .then_some(cwd_str.as_str()),
            title.as_deref(),
            &updated_at,
        );
        Ok(ForkedSession {
            session_id: forked_id,
            title: recorded.title,
            updated_at: recorded.updated_at.unwrap_or(updated_at),
        })
    }
}

#[derive(Debug)]
struct AlreadyActive;

impl std::fmt::Display for AlreadyActive {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ACP session is already active")
    }
}

impl std::error::Error for AlreadyActive {}

/// Serialize a session update for the client, dropping image bytes from tool
/// output. Tool images (e.g. screenshots the agent read) arrive twice, in
/// `content` and `rawOutput`, at up to ~1MB each; the client does not render
/// them, and on load they clog the ordered Relay queue so later replies time
/// out.
fn update_to_json(update: SessionUpdate) -> serde_json::Value {
    let mut update = to_json(update);
    if matches!(
        update
            .get("sessionUpdate")
            .and_then(serde_json::Value::as_str),
        Some("tool_call" | "tool_call_update")
    ) {
        // Codex ACP duplicates the generated image in rawOutput.result.
        if let Some(result) = update.pointer("/rawOutput/result").and_then(|v| v.as_str())
            && let Some(blocks) = update.get("content").and_then(|v| v.as_array())
            && blocks.iter().any(|block| {
                block.pointer("/content/type").and_then(|v| v.as_str()) == Some("image")
                    && block.pointer("/content/data").and_then(|v| v.as_str()) == Some(result)
            })
            && let Some(output) = update["rawOutput"].as_object_mut()
        {
            output.remove("result");
        }
        for key in ["content", "rawOutput"] {
            if let Some(value) = update.get_mut(key) {
                omit_image_data(value);
            }
        }
    }
    update
}

/// Remove base64 payloads from both the ACP (`{type, data, mimeType}`) and the
/// Claude (`{type, source: {data, media_type}}`) image shapes.
fn omit_image_data(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            if map.get("type").and_then(serde_json::Value::as_str) == Some("image") {
                map.remove("data");
                if let Some(serde_json::Value::Object(source)) = map.get_mut("source") {
                    source.remove("data");
                }
                return;
            }
            map.values_mut().for_each(omit_image_data);
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(omit_image_data),
        _ => {}
    }
}

fn to_json(value: impl Serialize) -> serde_json::Value {
    serde_json::to_value(value).unwrap_or_else(|err| {
        serde_json::json!({
            "serializationError": err.to_string()
        })
    })
}

#[cfg(test)]
mod tests {
    use super::{runtime::system_prompt_meta, update_to_json};

    #[test]
    fn rpc_error_codes_serialize_as_snake_case() {
        use crate::peer::RpcErrorCode;
        for (code, wire) in [
            (RpcErrorCode::AuthRequired, "auth_required"),
            (RpcErrorCode::SessionNotFound, "session_not_found"),
            (RpcErrorCode::QuotaExceeded, "quota_exceeded"),
        ] {
            assert_eq!(serde_json::to_value(code).unwrap(), serde_json::json!(wire));
        }
    }

    #[test]
    fn system_prompt_meta_targets_standard_and_antigravity_keys() {
        let meta = system_prompt_meta("mobile context");
        assert_eq!(
            meta["systemPrompt"],
            serde_json::json!({ "append": "mobile context" })
        );
        assert_eq!(
            meta["antigravity"],
            serde_json::json!({ "systemPrompt": { "append": "mobile context" } })
        );
    }

    #[test]
    fn generated_images_keep_paths_without_duplicate_bytes() {
        for result in ["AAAA", "other"] {
            let update = serde_json::from_value(serde_json::json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": "image",
                "content": [{ "type": "content", "content": {
                    "type": "image", "data": "AAAA", "mimeType": "image/png", "uri": "/tmp/art.png"
                }}],
                "rawOutput": { "savedPath": "/tmp/art.png", "result": result }
            }))
            .unwrap();
            let json = update_to_json(update);
            assert_eq!(json["content"][0]["content"]["uri"], "/tmp/art.png");
            assert_eq!(json["rawOutput"]["savedPath"], "/tmp/art.png");
            assert_eq!(
                json["rawOutput"]["result"].as_str(),
                (result != "AAAA").then_some(result)
            );
        }
    }

    #[test]
    fn tool_updates_omit_image_data() {
        let update = serde_json::from_value(serde_json::json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "t1",
            "content": [{ "type": "content", "content": { "type": "image", "data": "AAAA", "mimeType": "image/png" } }],
            "rawOutput": [{ "type": "image", "source": { "type": "base64", "data": "AAAA", "media_type": "image/png" } }],
        }))
        .unwrap();
        let json = update_to_json(update);
        assert_eq!(
            json["content"][0]["content"],
            serde_json::json!({ "type": "image", "mimeType": "image/png" })
        );
        assert_eq!(
            json["rawOutput"][0],
            serde_json::json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png" } })
        );
    }
}
