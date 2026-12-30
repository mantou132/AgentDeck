//! Per-agent ACP subprocess runtime and shared connection lifecycle.

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use agent_client_protocol::{
    Agent, Client, Handled, JsonRpcNotification,
    schema::ProtocolVersion,
    v1::{
        ActiveSession, ConnectionTo,
        schema::{
            AgentCapabilities, AuthMethod, AuthenticateRequest,
            ClientCapabilities as AcpClientCapabilities, CreateElicitationRequest,
            CreateElicitationResponse, ElicitationAction, ElicitationCapabilities,
            ElicitationFormCapabilities, ElicitationScope, Implementation,
            InitialSessionConfigOption, InitializeRequest, LoadSessionRequest, Meta,
            NewSessionRequest, PermissionOptionId, RequestPermissionOutcome,
            RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome,
            SessionConfigValueId, SessionId, SessionNotification, SessionOptionsRequest,
            SessionUpdate, SubagentCapabilities,
        },
    },
};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, mpsc, oneshot, watch};
use tokio_util::sync::CancellationToken;

use super::{
    AgentSession, AgentSessionKey, AgentStatus, AuthMethodInfo, ChildUpdate,
    RUNTIME_SHUTDOWN_TIMEOUT, SessionCommand, SessionContext, SessionMap, UserInput, catalog,
    prepare_agent_command, process::ManagedAcpAgent, provision::OnUpdateReady, to_json,
};
use crate::render_skills;

/// Shared `anyhow::Error` wrapper whose `source()` points into the underlying
/// error chain so callers (e.g. `anyhow_error_code`) can still downcast to
/// `agent_client_protocol::Error`.
#[derive(Debug)]
struct SharedError(Arc<anyhow::Error>);

impl std::fmt::Display for SharedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(&self.0, f)
    }
}

impl std::error::Error for SharedError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.0.as_ref().as_ref())
    }
}

/// Raw Claude Agent SDK message forwarded by claude-agent-acp when the session
/// opts in through `_meta.claudeCode.emitRawSDKMessages`.
#[derive(Debug, Clone, Serialize, Deserialize, JsonRpcNotification)]
#[notification(method = "_claude/sdkMessage")]
struct ClaudeSdkMessage {
    #[serde(rename = "sessionId")]
    session_id: String,
    message: serde_json::Value,
}

/// An initialized ACP connection and the capabilities the agent advertised.
#[derive(Clone)]
pub(super) struct AgentConnection {
    pub(super) connection: ConnectionTo<Agent>,
    pub(super) capabilities: Arc<AgentCapabilities>,
    pub(super) auth_methods: Arc<Vec<AuthMethodInfo>>,
    pub(super) raw_auth_methods: Arc<Vec<AuthMethod>>,
    pub(super) steering_supported: bool,
    pub(super) generation: u64,
}

/// Lazily starts one ACP subprocess and shares its connection across sessions.
/// A failed connection is discarded and started again on the next API call.
pub(super) struct RuntimeState {
    pub(super) connection: Option<AgentConnection>,
    pub(super) connecting: bool,
    pub(super) generation: u64,
    waiters: Vec<oneshot::Sender<Result<AgentConnection, Arc<anyhow::Error>>>>,
    task: Option<tokio::task::JoinHandle<()>>,
    /// Cancels the current connection/subprocess without retiring `AcpRuntime`.
    connection_cancel: Option<CancellationToken>,
    /// Set when a skill change or background update wants this runtime recycled
    /// once its sessions are idle.
    pub(super) restart_pending: bool,
    /// Present while an idle recycle is stopping the current subprocess; new
    /// `connection()` calls wait on it before spawning a replacement.
    pub(super) restarting: Option<watch::Receiver<bool>>,
}

pub(super) struct StartedSessionMeta {
    pub(super) config_values: Vec<(String, String)>,
    pub(super) config_options_submitted: bool,
    pub(super) session_id: String,
    pub(super) title: Option<String>,
    pub(super) updated_at: Option<String>,
    pub(super) modes: Option<serde_json::Value>,
    pub(super) config_options: Option<serde_json::Value>,
    pub(super) disconnects: watch::Receiver<u64>,
    pub(super) generation: u64,
    pub(super) close_supported: bool,
    pub(super) list_supported: bool,
    pub(super) steering_supported: bool,
    pub(super) auth_methods: Arc<Vec<AuthMethodInfo>>,
}

#[derive(Clone)]
pub(super) struct AcpRuntime {
    pub(super) agent: String,
    pub(super) state: Arc<Mutex<RuntimeState>>,
    /// The manager's live sessions, to route agent requests to their actor.
    sessions: SessionMap,
    /// Subagent session → the root session whose actor owns it, nested
    /// subagents included. Filled on the connection's dispatch loop before
    /// any child traffic is routed.
    children: Arc<std::sync::Mutex<HashMap<String, String>>>,
    disconnects: watch::Sender<u64>,
    /// `None` once connected or stopped.
    pub(super) status: watch::Sender<Option<AgentStatus>>,
    on_update_ready: Option<OnUpdateReady>,
    manager_shutting_down: CancellationToken,
    shutdown: CancellationToken,
}

impl AcpRuntime {
    pub(super) fn new(
        agent: String,
        sessions: SessionMap,
        on_update_ready: Option<OnUpdateReady>,
        manager_shutting_down: CancellationToken,
    ) -> Self {
        let (disconnects, _) = watch::channel(0);
        let (status, _) = watch::channel(None);
        Self {
            agent,
            state: Arc::new(Mutex::new(RuntimeState {
                connection: None,
                connecting: false,
                generation: 0,
                waiters: Vec::new(),
                task: None,
                connection_cancel: None,
                restart_pending: false,
                restarting: None,
            })),
            sessions,
            children: Arc::default(),
            disconnects,
            status,
            on_update_ready,
            manager_shutting_down,
            shutdown: CancellationToken::new(),
        }
    }

    fn directories(
        capabilities: &AgentCapabilities,
        skills: &render_skills::SkillSelection,
    ) -> Vec<PathBuf> {
        if capabilities
            .session_capabilities
            .additional_directories
            .is_some()
        {
            render_skills::skill_directories(skills)
        } else {
            Vec::new()
        }
    }

    pub(super) async fn session_options(
        &self,
        cwd: PathBuf,
        skills: &render_skills::SkillSelection,
    ) -> Result<serde_json::Value> {
        let AgentConnection {
            connection,
            capabilities,
            ..
        } = self.connection().await?;
        if capabilities.session_capabilities.options.is_none() {
            return Ok(serde_json::Value::Null);
        }
        let request = SessionOptionsRequest::new(cwd)
            .additional_directories(Self::directories(&capabilities, skills));
        let response = connection
            .send_request_to(Agent, request)
            .block_task()
            .await?;
        Ok(to_json(response))
    }

    pub(super) async fn connection(&self) -> Result<AgentConnection> {
        let (reply_tx, reply_rx) = oneshot::channel();
        loop {
            let mut state = self.state.lock().await;
            if self.manager_shutting_down.is_cancelled() || self.shutdown.is_cancelled() {
                anyhow::bail!("ACP runtime is shutting down");
            }
            if let Some(mut restarting) = state.restarting.clone() {
                drop(state);
                let _ = restarting.wait_for(|done| *done).await;
                continue;
            }
            if let Some(connection) = &state.connection {
                return Ok(connection.clone());
            }
            state.waiters.push(reply_tx);
            if !state.connecting {
                state.connecting = true;
                state.generation += 1;
                let generation = state.generation;
                let cancel = self.shutdown.child_token();
                state.connection_cancel = Some(cancel.clone());
                state.task = Some(self.spawn_connection(generation, cancel));
            }
            break;
        }
        match reply_rx.await {
            Ok(Ok(connection)) => Ok(connection),
            Ok(Err(err)) => Err(anyhow::Error::new(SharedError(err))),
            Err(_) => anyhow::bail!("ACP runtime stopped while connecting"),
        }
    }

    pub(super) async fn auth_methods(&self) -> Vec<AuthMethodInfo> {
        self.state
            .lock()
            .await
            .connection
            .as_ref()
            .map(|conn| (*conn.auth_methods).clone())
            .unwrap_or_default()
    }

    pub(super) async fn raw_auth_methods(&self) -> Vec<AuthMethod> {
        self.state
            .lock()
            .await
            .connection
            .as_ref()
            .map(|conn| (*conn.raw_auth_methods).clone())
            .unwrap_or_default()
    }

    pub(super) async fn authenticate(&self, method_id: String, meta: Option<Meta>) -> Result<()> {
        let AgentConnection { connection, .. } = self.connection().await?;
        let mut request = AuthenticateRequest::new(method_id);
        if let Some(meta) = meta {
            request = request.meta(meta);
        }
        connection
            .send_request_to(Agent, request)
            .block_task()
            .await?;
        Ok(())
    }

    fn spawn_connection(
        &self,
        generation: u64,
        cancel: CancellationToken,
    ) -> tokio::task::JoinHandle<()> {
        let runtime = self.clone();
        tokio::spawn(async move {
            let result = runtime.serve_connection(generation, cancel.clone()).await;
            let error = result
                .err()
                .unwrap_or_else(|| anyhow::anyhow!("ACP agent connection stopped"));
            if !cancel.is_cancelled() && !runtime.manager_shutting_down.is_cancelled() {
                tracing::warn!("{error:#}");
            }
            runtime.connection_stopped(generation, error).await;
        })
    }

    async fn serve_connection(&self, generation: u64, cancel: CancellationToken) -> Result<()> {
        self.status.send_replace(Some(AgentStatus::Starting));
        catalog::refresh_registry();
        let agent = self.agent.clone();
        let status = self.status.clone();
        let on_update_ready = self.on_update_ready.clone();
        let prepared = tokio::task::spawn_blocking(move || {
            prepare_agent_command(catalog::agent_candidate(&agent)?, on_update_ready, &|| {
                status.send_replace(Some(AgentStatus::Installing));
            })
        })
        .await
        .context("ACP runtime preparation task failed")??;
        if self.manager_shutting_down.is_cancelled() || cancel.is_cancelled() {
            return Ok(());
        }
        self.status.send_replace(Some(AgentStatus::Starting));
        tracing::info!(
            "Starting {} ACP agent: {}",
            self.agent,
            prepared.command.join(" ")
        );
        // Held until the agent exits so its installed version stays on disk.
        let _managed = prepared.managed;
        // `from_args` treats leading `NAME=value` args as env overrides for the
        // spawned subprocess.
        let acp_agent = ManagedAcpAgent::from_args(prepared.command)?;
        self.connect_agent_with_cancel(generation, acp_agent, cancel)
            .await
    }

    #[cfg(test)]
    pub(super) async fn connect_agent(
        &self,
        generation: u64,
        agent: impl agent_client_protocol::ConnectTo<Client>,
    ) -> Result<()> {
        let cancel = self.shutdown.child_token();
        self.state.lock().await.connection_cancel = Some(cancel.clone());
        self.connect_agent_with_cancel(generation, agent, cancel)
            .await
    }

    async fn connect_agent_with_cancel(
        &self,
        generation: u64,
        agent: impl agent_client_protocol::ConnectTo<Client>,
        cancel: CancellationToken,
    ) -> Result<()> {
        let permission_runtime = self.clone();
        let elicitation_runtime = self.clone();
        let suggestion_runtime = self.clone();
        let child_runtime = self.clone();
        let runtime = self.clone();

        Client
            .v1()
            .name("agentdeck")
            .on_receive_request(
                async move |request: RequestPermissionRequest, responder, connection| {
                    let runtime = permission_runtime.clone();
                    connection.spawn(async move {
                        let session_id = request.session_id.to_string();
                        let payload = serde_json::json!({
                            "agent": runtime.agent,
                            "sessionId": session_id,
                            "toolCall": to_json(request.tool_call),
                            "options": to_json(request.options),
                        });
                        let option_id = runtime
                            .wait_user_input(&session_id, UserInput::Permission(payload))
                            .await
                            .and_then(|response| {
                                response.get("optionId")?.as_str().map(str::to_string)
                            });
                        let outcome = match option_id {
                            Some(option_id) => RequestPermissionOutcome::Selected(
                                SelectedPermissionOutcome::new(PermissionOptionId::from(option_id)),
                            ),
                            None => RequestPermissionOutcome::Cancelled,
                        };
                        responder.respond(RequestPermissionResponse::new(outcome))
                    })
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: CreateElicitationRequest, responder, connection| {
                    let runtime = elicitation_runtime.clone();
                    connection.spawn(async move {
                        // Only form mode is advertised, and its requests are
                        // session-scoped.
                        let ElicitationScope::Session(scope) = request.scope() else {
                            return responder.respond(CreateElicitationResponse::new(
                                ElicitationAction::Cancel,
                            ));
                        };
                        let session_id = scope.session_id.to_string();
                        let mut payload = to_json(&request);
                        payload["agent"] = runtime.agent.clone().into();
                        let response = runtime
                            .wait_user_input(&session_id, UserInput::Elicitation(payload))
                            .await
                            .and_then(|response| serde_json::from_value(response).ok())
                            .unwrap_or_else(|| {
                                CreateElicitationResponse::new(ElicitationAction::Cancel)
                            });
                        responder.respond(response)
                    })
                },
                agent_client_protocol::on_receive_request!(),
            )
            // Registered before session routing, so it also sees the suggestion
            // that arrives after the turn while no prompt reads session updates.
            .on_receive_notification(
                async move |notification: ClaudeSdkMessage, _connection| {
                    if let Some(suggestion) = prompt_suggestion(&notification.message) {
                        // Never wait for the actor here: this handler runs on
                        // the connection's dispatch loop, which the actor may
                        // be waiting on.
                        if let Some(tx) = suggestion_runtime
                            .session_tx(&notification.session_id)
                            .await
                        {
                            let _ = tx.try_send(SessionCommand::Suggestion(suggestion));
                        }
                    }
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            // Registered before session routing: subagent sessions have no
            // `ActiveSession`, so their updates go to the root session's actor.
            .on_receive_notification(
                async move |notification: SessionNotification, connection| {
                    Ok(match child_runtime.route_child(notification).await {
                        None => Handled::Yes,
                        Some(notification) => Handled::No {
                            message: (notification, connection),
                            retry: false,
                        },
                    })
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .connect_with(agent, |connection: ConnectionTo<Agent>| async move {
                // Form elicitation lets Claude ask the user
                // (`AskUserQuestion`); `subagents` asks for child sessions in
                // the ACP Subagent Sessions RFD form. OpenCode ignores the
                // standard field and only reports child sessions when its own
                // `_meta` key is set. `terminal-auth` asks agents such as
                // Claude and OpenCode to advertise their terminal login args.
                let capabilities = AcpClientCapabilities::new()
                    .elicitation(
                        ElicitationCapabilities::new().form(ElicitationFormCapabilities::new()),
                    )
                    .subagents(SubagentCapabilities::new())
                    .meta(
                        [
                            (
                                "opencode/child-session-updates".to_string(),
                                serde_json::Value::Bool(true),
                            ),
                            ("terminal-auth".to_string(), serde_json::Value::Bool(true)),
                        ]
                        .into_iter()
                        .collect::<Meta>(),
                    );
                let request = InitializeRequest::new(ProtocolVersion::V1)
                    .client_capabilities(capabilities)
                    .client_info(
                        Implementation::new("agentdeck", env!("CARGO_PKG_VERSION"))
                            .title("AgentDeck"),
                    );
                let response = tokio::select! {
                    response = connection.send_request(request).block_task() => response?,
                    _ = cancel.cancelled() => return Ok(()),
                };
                if response.protocol_version != ProtocolVersion::V1 {
                    return Err(agent_client_protocol::Error::internal_error().data(format!(
                        "Unsupported ACP protocol version: {:?}",
                        response.protocol_version
                    )));
                }
                let auth_methods = parse_auth_methods(&response.auth_methods);
                tracing::info!(
                    "ACP agent capabilities: {:?}, auth_methods: {:?}",
                    response.agent_capabilities,
                    auth_methods
                );
                let steering_supported = response
                    .meta
                    .as_ref()
                    .and_then(|meta| meta.get("steering"))
                    .and_then(|steering| steering.get("supported"))
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false);
                let agent_connection = AgentConnection {
                    connection: connection.clone(),
                    capabilities: Arc::new(response.agent_capabilities),
                    auth_methods: Arc::new(auth_methods),
                    raw_auth_methods: Arc::new(response.auth_methods),
                    steering_supported,
                    generation,
                };
                runtime.connection_ready(generation, agent_connection).await;
                // The SDK can keep a connect_with foreground task alive after
                // EOF. End ours explicitly so the runtime discards the dead
                // connection.
                tokio::select! {
                    _ = connection.incoming_closed() => Err(
                        agent_client_protocol::Error::internal_error()
                            .data("ACP agent connection closed"),
                    ),
                    _ = cancel.cancelled() => Ok(()),
                }
            })
            .await
            .context("ACP agent connection failed")
    }

    async fn connection_ready(&self, generation: u64, connection: AgentConnection) {
        let waiters = {
            let mut state = self.state.lock().await;
            if state.generation != generation {
                return;
            }
            state.connection = Some(connection.clone());
            self.status.send_replace(None);
            std::mem::take(&mut state.waiters)
        };
        for waiter in waiters {
            let _ = waiter.send(Ok(connection.clone()));
        }
    }

    pub(super) async fn connection_stopped(&self, generation: u64, error: anyhow::Error) {
        let waiters = {
            let mut state = self.state.lock().await;
            if state.generation != generation {
                return;
            }
            state.connection = None;
            state.connecting = false;
            state.task = None;
            state.connection_cancel = None;
            self.status.send_replace(None);
            std::mem::take(&mut state.waiters)
        };
        let error = Arc::new(error);
        for waiter in waiters {
            let _ = waiter.send(Err(error.clone()));
        }
        self.disconnects.send_replace(generation);
    }

    /// Stop the current subprocess while keeping `AcpRuntime` reusable for the
    /// next `connection()` call. Callers must have already set
    /// `state.restarting` and closed any live sessions before calling this.
    pub(super) async fn finish_recycle(&self, restarting_tx: watch::Sender<bool>) {
        let (waiters, task) = {
            let mut state = self.state.lock().await;
            if let Some(cancel) = state.connection_cancel.take() {
                cancel.cancel();
            }
            state.connection = None;
            state.connecting = false;
            self.status.send_replace(None);
            (std::mem::take(&mut state.waiters), state.task.take())
        };
        let error = Arc::new(anyhow::anyhow!("ACP runtime is restarting"));
        for waiter in waiters {
            let _ = waiter.send(Err(error.clone()));
        }
        if let Some(mut task) = task
            && tokio::time::timeout(RUNTIME_SHUTDOWN_TIMEOUT, &mut task)
                .await
                .is_err()
        {
            tracing::warn!("Timed out recycling {} ACP runtime; aborting", self.agent);
            task.abort();
            let _ = task.await;
        }
        {
            let mut state = self.state.lock().await;
            state.restarting = None;
        }
        let _ = restarting_tx.send(true);
    }

    pub(super) async fn shutdown(&self) {
        self.shutdown.cancel();
        let (waiters, task) = {
            let mut state = self.state.lock().await;
            if let Some(cancel) = state.connection_cancel.take() {
                cancel.cancel();
            }
            state.connection = None;
            state.connecting = false;
            state.restart_pending = false;
            self.status.send_replace(None);
            (std::mem::take(&mut state.waiters), state.task.take())
        };
        let error = Arc::new(anyhow::anyhow!("ACP runtime is shutting down"));
        for waiter in waiters {
            let _ = waiter.send(Err(error.clone()));
        }
        if let Some(mut task) = task {
            if tokio::time::timeout(RUNTIME_SHUTDOWN_TIMEOUT, &mut task)
                .await
                .is_err()
            {
                tracing::warn!(
                    "Timed out shutting down {} ACP runtime; aborting",
                    self.agent
                );
                task.abort();
                let _ = task.await;
            }
        }
    }

    /// Start or load an ACP session and run `serve` with the active handle.
    /// Using `run_until` for `session/new` preserves the raw ACP error (e.g.
    /// `AuthRequired`) instead of `start_session()`'s internal error wrapper.
    /// `closing` cancels waiting for the session to open; once `serve` begins,
    /// `serve` handles `closing` itself so graceful shutdown runs.
    pub(super) async fn run_session<T, F>(
        &self,
        cwd: PathBuf,
        load: Option<SessionId>,
        context: SessionContext,
        closing: CancellationToken,
        serve: F,
    ) -> Result<Option<T>>
    where
        T: Send,
        F: for<'runner> AsyncFnOnce(ActiveSession<'runner, Agent>, StartedSessionMeta) -> T + Send,
    {
        let AgentConnection {
            connection,
            capabilities,
            auth_methods,
            steering_supported,
            generation,
            ..
        } = tokio::select! {
            result = self.connection() => result?,
            _ = closing.cancelled() => return Ok(None),
        };
        // Agents ignore `_meta` keys they don't know, so no per-agent check.
        let mut meta = context
            .system_prompt
            .as_deref()
            .map(system_prompt_meta)
            .unwrap_or_default();
        meta.insert("claudeCode".to_string(), claude_code_meta());
        let directories = Self::directories(&capabilities, &context.skills);
        let config_options_submitted = capabilities.session_capabilities.options.is_some()
            && !context.config_values.is_empty();
        let config_options = if config_options_submitted {
            context
                .config_values
                .iter()
                .map(|(id, value)| {
                    InitialSessionConfigOption::new(
                        id.clone(),
                        SessionConfigValueId::from(value.clone()),
                    )
                })
                .collect()
        } else {
            Vec::new()
        };
        let close_supported = capabilities.session_capabilities.close.is_some();
        let list_supported = capabilities.session_capabilities.list.is_some();
        let disconnects = self.disconnects.subscribe();
        let started = move |session_id: String, meta: Option<Meta>, modes, options| {
            let (title, updated_at) = session_metadata_from_meta(meta.as_ref());
            StartedSessionMeta {
                session_id,
                title,
                updated_at,
                modes,
                config_options: options,
                config_values: context.config_values,
                config_options_submitted,
                disconnects,
                generation,
                close_supported,
                list_supported,
                steering_supported,
                auth_methods,
            }
        };
        match load {
            Some(session_id) => {
                if !capabilities.load_session {
                    anyhow::bail!("{} does not support loading sessions", self.agent);
                }
                let request = LoadSessionRequest::new(session_id.clone(), cwd)
                    .additional_directories(directories)
                    .config_options(config_options)
                    .meta(meta);
                let restored = tokio::select! {
                    result = connection.load_session_from(request).block_task().start_session() => result?,
                    _ = closing.cancelled() => return Ok(None),
                };
                let (session, response) = (restored.session, restored.response);
                let started = started(
                    session.session_id().to_string(),
                    response.meta,
                    response.modes.map(to_json),
                    response.config_options.map(to_json),
                );
                Ok(Some(serve(session, started).await))
            }
            None => {
                let request = NewSessionRequest::new(cwd)
                    .additional_directories(directories)
                    .config_options(config_options)
                    .meta(meta);
                let entered = Arc::new(AtomicBool::new(false));
                let entered_in_op = entered.clone();
                let run = connection
                    .build_session_from(request)
                    .block_task()
                    .run_until(async move |setup| {
                        let session = setup.session;
                        let response = setup.response;
                        entered_in_op.store(true, Ordering::Release);
                        let started = started(
                            session.session_id().to_string(),
                            response.meta,
                            response.modes.map(to_json),
                            response.config_options.map(to_json),
                        );
                        Ok(serve(session, started).await)
                    });
                let cancel_before_start = async {
                    closing.cancelled().await;
                    if entered.load(Ordering::Acquire) {
                        std::future::pending::<()>().await;
                    }
                };
                tokio::select! {
                    result = run => Ok(Some(result?)),
                    _ = cancel_before_start => Ok(None),
                }
            }
        }
    }

    async fn session(&self, session_id: &str) -> Option<AgentSession> {
        let key = AgentSessionKey::new(&self.agent, session_id);
        self.sessions.lock().await.get(&key).cloned()
    }

    async fn session_tx(&self, session_id: &str) -> Option<mpsc::Sender<SessionCommand>> {
        Some(self.session(session_id).await?.tx)
    }

    /// The root session owning a subagent session; `None` for other sessions.
    fn root_of(&self, session_id: &str) -> Option<String> {
        let children = self.children.lock().expect("children lock poisoned");
        children.get(session_id).cloned()
    }

    /// Record the child a `subagent_update` announces, then hand a subagent
    /// session's notification to its root actor. Returns the notification when
    /// it belongs to a root session, for its `ActiveSession`.
    async fn route_child(&self, notification: SessionNotification) -> Option<SessionNotification> {
        let session_id = notification.session_id.to_string();
        let root = {
            let mut children = self.children.lock().expect("children lock poisoned");
            let root = children.get(&session_id).cloned();
            if let SessionUpdate::SubagentUpdate(update) = &notification.update {
                let owner = root.clone().unwrap_or_else(|| session_id.clone());
                children
                    .entry(update.session_id.to_string())
                    .or_insert(owner);
            }
            root
        };
        let Some(root) = root else {
            return Some(notification);
        };
        // Unbounded and never awaited: this runs on the dispatch loop, which
        // the actor may be waiting on.
        if let Some(session) = self.session(&root).await {
            let _ = session.child_tx.send(ChildUpdate {
                session_id,
                update: notification.update,
            });
        }
        None
    }

    /// Drop the subagents of a session whose actor stopped.
    pub(super) fn forget_children(&self, root: &str) {
        let mut children = self.children.lock().expect("children lock poisoned");
        children.retain(|_, owner| owner != root);
    }

    /// Show a request on the session's device and wait until a device answers
    /// it through `answer_user_input`; delivery is not the answer, so a device
    /// that reloaded can still answer. A subagent's request is shown with its
    /// root session and `childSessionId`. `None` when it is cancelled: no turn
    /// runs, the turn is cancelled or ends, the subagent is cancelled, or the
    /// session closes.
    async fn wait_user_input(
        &self,
        session_id: &str,
        mut input: UserInput,
    ) -> Option<serde_json::Value> {
        let root = self.root_of(session_id);
        let params = input.params_mut();
        if let Some(root) = &root {
            params["sessionId"] = root.clone().into();
            params["childSessionId"] = session_id.into();
        } else {
            params["sessionId"] = session_id.into();
        }
        let tx = self
            .session_tx(root.as_deref().unwrap_or(session_id))
            .await?;
        let (answer, answer_rx) = oneshot::channel();
        tx.send(SessionCommand::UserInput { input, answer })
            .await
            .ok()?;
        answer_rx.await.ok()
    }
}

fn terminal_auth_command(meta: Option<&Meta>) -> Option<String> {
    let terminal = meta?.get("terminal-auth")?;
    let command = terminal
        .get("command")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let mut parts = vec![command.to_string()];
    if let Some(args) = terminal.get("args").and_then(serde_json::Value::as_array) {
        for arg in args {
            if let Some(arg) = arg
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                parts.push(arg.to_string());
            }
        }
    }
    Some(parts.join(" "))
}

fn auth_method_input(meta: Option<&Meta>) -> Option<String> {
    meta?.get("api-key").map(|_| "api_key".to_string())
}

fn parse_auth_methods(methods: &[AuthMethod]) -> Vec<AuthMethodInfo> {
    methods
        .iter()
        .filter_map(|method| match method {
            AuthMethod::Agent(agent) => Some(AuthMethodInfo {
                id: agent.id.0.to_string(),
                name: agent.name.clone(),
                description: agent
                    .description
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string),
                command: terminal_auth_command(agent.meta.as_ref()),
                input: auth_method_input(agent.meta.as_ref()),
            }),
            AuthMethod::Terminal(terminal) => Some(AuthMethodInfo {
                id: terminal.id.0.to_string(),
                name: terminal.name.clone(),
                description: terminal
                    .description
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_string),
                command: terminal_auth_command(terminal.meta.as_ref()),
                input: auth_method_input(terminal.meta.as_ref()),
            }),
            _ => None,
        })
        .collect()
}

pub(super) fn session_metadata_from_meta(
    meta: Option<&serde_json::Map<String, serde_json::Value>>,
) -> (Option<String>, Option<String>) {
    let string = |key| {
        meta.and_then(|meta| meta.get(key))
            .and_then(serde_json::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    (string("title"), string("updatedAt"))
}

pub(super) fn system_prompt_meta(prompt: &str) -> serde_json::Map<String, serde_json::Value> {
    let append = serde_json::json!({ "append": prompt });
    serde_json::Map::from_iter([
        ("systemPrompt".to_string(), append.clone()),
        (
            "antigravity".to_string(),
            serde_json::json!({ "systemPrompt": append }),
        ),
    ])
}

/// Enable Claude's next-prompt suggestions and forward only those raw SDK
/// messages; claude-agent-acp drops them otherwise. Turn off the bundled
/// `dataviz` skill, which answers chart requests in place of AgentDeck's.
fn claude_code_meta() -> serde_json::Value {
    serde_json::json!({
        "options": {
            "promptSuggestions": true,
            "settings": { "skillOverrides": { "dataviz": "off" } },
        },
        "emitRawSDKMessages": [{ "type": "prompt_suggestion" }],
    })
}

fn prompt_suggestion(message: &serde_json::Value) -> Option<String> {
    if message.get("type")?.as_str()? != "prompt_suggestion" {
        return None;
    }
    message
        .get("suggestion")?
        .as_str()
        .map(str::trim)
        .filter(|suggestion| !suggestion.is_empty())
        .map(str::to_string)
}
