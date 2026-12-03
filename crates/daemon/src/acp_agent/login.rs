//! `agentdeckd login <agent>`: signs into a managed or custom ACP agent on
//! this computer by reusing the daemon's provisioned binary / package and
//! following the agent's ACP `authMethods`.

use std::{
    collections::{HashMap, HashSet},
    io::{self, IsTerminal, Write},
    path::Path,
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};

use agent_client_protocol::{
    AcpAgent, Agent, Client, ConnectionTo,
    schema::{
        ProtocolVersion,
        v1::{
            AuthMethod, AuthenticateRequest, ClientCapabilities as AcpClientCapabilities,
            Implementation, InitializeRequest, LogoutRequest, Meta,
        },
    },
};
use anyhow::{Context, Result};
use serde::Serialize;
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

use super::{AgentSessionManager, catalog, prepare_agent_command};
use crate::screen_capture::list_browser_tabs;

const REMOTE_LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const TAB_POLL_INTERVAL: Duration = Duration::from_millis(500);
const TAB_POLL_TIMEOUT: Duration = Duration::from_secs(20);
const NO_BROWSER_DEVICE_CODE_WAIT: Duration = Duration::from_secs(5);

/// Progress update for a remote login initiated from the App, returned by
/// `agent_login_start` and broadcast via `agent_login_state`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum LoginStateUpdate {
    Pending {
        agent: String,
    },
    Browser {
        agent: String,
        target: String,
        url: String,
    },
    DeviceCode {
        agent: String,
        url: String,
        code: String,
    },
    Cli {
        agent: String,
        command: String,
    },
    Succeeded {
        agent: String,
    },
    Failed {
        agent: String,
        error: String,
    },
    Cancelled {
        agent: String,
    },
}

impl LoginStateUpdate {
    fn cli(agent: &str) -> Self {
        Self::Cli {
            agent: agent.to_string(),
            command: format!("agentdeckd login {agent}"),
        }
    }
}

pub type LoginNotifier = Arc<dyn Fn(LoginStateUpdate) + Send + Sync>;

enum RemotePlan {
    Authenticate(String),
    ApiKey { method_id: String, meta: Meta },
    Terminal(LoginCommand),
    CliOnly,
}

/// Manages at most one in-flight remote login per agent so devices can sign in
/// via Device Code (in-app), `browser4agent` live-screen, or fall back to
/// `agentdeckd login <agent>`.
#[derive(Clone, Default)]
pub struct RemoteLoginManager {
    active: Arc<Mutex<HashMap<String, (u64, CancellationToken)>>>,
    next_id: Arc<std::sync::atomic::AtomicU64>,
}

impl RemoteLoginManager {
    pub fn cancel(&self, agent: &str) -> bool {
        let Some((_, token)) = self.active.lock().expect("lock poisoned").remove(agent) else {
            return false;
        };
        token.cancel();
        true
    }

    pub fn cancel_all(&self) {
        let tokens: Vec<CancellationToken> = self
            .active
            .lock()
            .expect("lock poisoned")
            .drain()
            .map(|(_, (_, token))| token)
            .collect();
        tokens.iter().for_each(CancellationToken::cancel);
    }

    fn register(&self, agent: &str) -> (u64, CancellationToken) {
        let id = self
            .next_id
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            + 1;
        let token = CancellationToken::new();
        if let Some((_, prev)) = self
            .active
            .lock()
            .expect("lock poisoned")
            .insert(agent.to_string(), (id, token.clone()))
        {
            prev.cancel();
        }
        (id, token)
    }

    fn finish(&self, agent: &str, id: u64) {
        let mut active = self.active.lock().expect("lock poisoned");
        if active.get(agent).is_some_and(|(cur_id, _)| *cur_id == id) {
            active.remove(agent);
        }
    }

    pub async fn start(
        &self,
        sessions: Arc<AgentSessionManager>,
        agent: &str,
        method_id: Option<&str>,
        api_key: Option<&str>,
        allow_browser: bool,
        notify: LoginNotifier,
    ) -> Result<LoginStateUpdate> {
        if agent == "free" {
            return Ok(LoginStateUpdate::Succeeded {
                agent: agent.to_string(),
            });
        }
        sessions.prepare(agent).await?;
        let methods = sessions.raw_auth_methods(agent).await;

        let agent_id = agent.to_string();
        let command = tokio::task::spawn_blocking(move || {
            prepare_agent_command(catalog::agent_candidate(&agent_id)?, &|| {})
        })
        .await
        .context("agent preparation task failed")??;
        let prepared = split_prepared_command(&command)?;

        let plan = if methods.is_empty() {
            (agent == "cursor")
                .then(|| fallback_cli_login(agent, &prepared))
                .flatten()
                .map_or(RemotePlan::CliOnly, RemotePlan::Terminal)
        } else {
            let selected = find_auth_method(&methods, method_id)?;
            if let Some(cmd) = resolve_terminal_login(&prepared, selected) {
                RemotePlan::Terminal(cmd)
            } else if needs_api_key(selected) {
                let key = api_key
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .context("This auth method requires an API key")?;
                let meta = api_key_auth_meta(selected, key)
                    .context("failed to build api-key auth metadata")?;
                RemotePlan::ApiKey {
                    method_id: selected.id().0.to_string(),
                    meta,
                }
            } else if let AuthMethod::Agent(a) = selected {
                RemotePlan::Authenticate(a.id.0.to_string())
            } else {
                RemotePlan::CliOnly
            }
        };

        if let RemotePlan::ApiKey { method_id, meta } = plan {
            sessions.authenticate(agent, &method_id, Some(meta)).await?;
            return Ok(LoginStateUpdate::Succeeded {
                agent: agent.to_string(),
            });
        }

        let before_tabs = if allow_browser {
            list_browser_tabs()
                .await
                .map(|tabs| tabs.into_iter().map(|tab| tab.id).collect::<HashSet<i64>>())
        } else {
            None
        };

        match plan {
            RemotePlan::CliOnly => Ok(LoginStateUpdate::cli(agent)),
            RemotePlan::ApiKey { .. } => unreachable!("handled above"),
            RemotePlan::Authenticate(method) => {
                let Some(before_tabs) = before_tabs else {
                    return Ok(LoginStateUpdate::cli(agent));
                };
                self.spawn(agent, move |agent, token| async move {
                    run_remote_authenticate(sessions, &agent, &method, before_tabs, token, notify)
                        .await;
                });
                Ok(LoginStateUpdate::Pending {
                    agent: agent.to_string(),
                })
            }
            RemotePlan::Terminal(cmd) => {
                self.spawn(agent, move |agent, token| async move {
                    run_remote_terminal(sessions, &agent, cmd, before_tabs, token, notify).await;
                });
                Ok(LoginStateUpdate::Pending {
                    agent: agent.to_string(),
                })
            }
        }
    }

    fn spawn<F, Fut>(&self, agent: &str, work: F)
    where
        F: FnOnce(String, CancellationToken) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let (id, token) = self.register(agent);
        let mgr = self.clone();
        let agent = agent.to_string();
        tokio::spawn(async move {
            work(agent.clone(), token).await;
            mgr.finish(&agent, id);
        });
    }
}

fn find_auth_method<'a>(
    methods: &'a [AuthMethod],
    requested: Option<&str>,
) -> Result<&'a AuthMethod> {
    if let Some(requested) = requested {
        return methods
            .iter()
            .find(|method| auth_method_id(method) == Some(requested))
            .with_context(|| {
                let available: Vec<&str> = methods.iter().filter_map(auth_method_id).collect();
                format!(
                    "Unknown auth method `{requested}`. Available: {}",
                    available.join(", ")
                )
            });
    }
    if methods.len() == 1 {
        return Ok(&methods[0]);
    }
    let available: Vec<&str> = methods.iter().filter_map(auth_method_id).collect();
    anyhow::bail!(
        "Multiple auth methods available ({}); specify `methodId`",
        available.join(", ")
    );
}

fn spawn_tab_watcher(
    agent: &str,
    before_tabs: HashSet<i64>,
    cancel: CancellationToken,
    guided: Arc<std::sync::atomic::AtomicBool>,
    notify: LoginNotifier,
) -> tokio::task::JoinHandle<()> {
    let agent = agent.to_string();
    tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + TAB_POLL_TIMEOUT;
        while tokio::time::Instant::now() < deadline {
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(TAB_POLL_INTERVAL) => {}
            }
            if let Some(tabs) = list_browser_tabs().await
                && let Some(tab) = tabs.into_iter().find(|tab| {
                    !before_tabs.contains(&tab.id)
                        && (tab.url.starts_with("http://") || tab.url.starts_with("https://"))
                })
            {
                if !guided.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    notify(LoginStateUpdate::Browser {
                        agent,
                        target: format!("browser:{}", tab.id),
                        url: tab.url,
                    });
                }
                return;
            }
        }
    })
}

fn spawn_pipe_watcher<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
    agent: &str,
    guided: Arc<std::sync::atomic::AtomicBool>,
    output_buf: Arc<Mutex<String>>,
    notify: LoginNotifier,
) -> tokio::task::JoinHandle<()> {
    let agent = agent.to_string();
    tokio::spawn(async move {
        let mut chunk = [0u8; 2048];
        while let Ok(n) = reader.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            let snapshot = {
                let mut buf = output_buf.lock().expect("lock poisoned");
                if buf.len() < 16 * 1024 {
                    buf.push_str(&String::from_utf8_lossy(&chunk[..n]));
                }
                buf.clone()
            };
            if !guided.load(std::sync::atomic::Ordering::Acquire)
                && let Some((url, code)) = extract_device_code(&snapshot)
                && !guided.swap(true, std::sync::atomic::Ordering::AcqRel)
            {
                notify(LoginStateUpdate::DeviceCode {
                    agent: agent.clone(),
                    url,
                    code,
                });
            }
        }
    })
}

async fn run_remote_authenticate(
    sessions: Arc<AgentSessionManager>,
    agent: &str,
    method_id: &str,
    before_tabs: HashSet<i64>,
    cancel: CancellationToken,
    notify: LoginNotifier,
) {
    let guided = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let tab_task = spawn_tab_watcher(
        agent,
        before_tabs,
        cancel.child_token(),
        guided,
        notify.clone(),
    );
    let outcome = tokio::select! {
        _ = cancel.cancelled() => LoginStateUpdate::Cancelled { agent: agent.to_string() },
        result = tokio::time::timeout(REMOTE_LOGIN_TIMEOUT, sessions.authenticate(agent, method_id, None)) => match result {
            Ok(Ok(())) => LoginStateUpdate::Succeeded { agent: agent.to_string() },
            Ok(Err(err)) => LoginStateUpdate::Failed { agent: agent.to_string(), error: err.to_string() },
            Err(_) => LoginStateUpdate::Failed { agent: agent.to_string(), error: "Login timed out".to_string() },
        }
    };
    tab_task.abort();
    notify(outcome);
}

async fn run_remote_terminal(
    sessions: Arc<AgentSessionManager>,
    agent: &str,
    cmd: LoginCommand,
    before_tabs: Option<HashSet<i64>>,
    cancel: CancellationToken,
    notify: LoginNotifier,
) {
    let mut command = tokio::process::Command::new(&cmd.program);
    command
        .args(&cmd.args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in &cmd.env {
        command.env(key, value);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            notify(LoginStateUpdate::Failed {
                agent: agent.to_string(),
                error: format!("Failed to start login command: {err}"),
            });
            return;
        }
    };

    let guided = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let output_buf = Arc::new(Mutex::new(String::new()));
    let mut watchers = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        watchers.push(spawn_pipe_watcher(
            stdout,
            agent,
            guided.clone(),
            output_buf.clone(),
            notify.clone(),
        ));
    }
    if let Some(stderr) = child.stderr.take() {
        watchers.push(spawn_pipe_watcher(
            stderr,
            agent,
            guided.clone(),
            output_buf.clone(),
            notify.clone(),
        ));
    }
    if let Some(before_tabs) = before_tabs.clone() {
        watchers.push(spawn_tab_watcher(
            agent,
            before_tabs,
            cancel.child_token(),
            guided.clone(),
            notify.clone(),
        ));
    }

    let no_browser_fallback = async {
        if before_tabs.is_some() {
            std::future::pending::<()>().await;
        }
        tokio::time::sleep(NO_BROWSER_DEVICE_CODE_WAIT).await;
        if guided.load(std::sync::atomic::Ordering::Acquire) {
            std::future::pending::<()>().await;
        }
    };

    let outcome = tokio::select! {
        _ = cancel.cancelled() => {
            let _ = child.kill().await;
            LoginStateUpdate::Cancelled { agent: agent.to_string() }
        }
        _ = no_browser_fallback => {
            let _ = child.kill().await;
            LoginStateUpdate::cli(agent)
        }
        result = tokio::time::timeout(REMOTE_LOGIN_TIMEOUT, child.wait()) => match result {
            Ok(Ok(status)) if status.success() => {
                sessions.restart_runtime(agent).await;
                LoginStateUpdate::Succeeded { agent: agent.to_string() }
            }
            Ok(Ok(status)) => {
                let error = output_buf
                    .lock()
                    .expect("lock poisoned")
                    .lines()
                    .rev()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("Login exited with status {status}"));
                LoginStateUpdate::Failed { agent: agent.to_string(), error }
            }
            Ok(Err(err)) => LoginStateUpdate::Failed { agent: agent.to_string(), error: err.to_string() },
            Err(_) => {
                let _ = child.kill().await;
                LoginStateUpdate::Failed { agent: agent.to_string(), error: "Login timed out".to_string() }
            }
        }
    };

    for task in watchers {
        task.abort();
    }
    notify(outcome);
}

/// Extracts a non-localhost Device Code verification `(url, code)` pair from
/// CLI output (e.g. `https://github.com/login/device` + `ABCD-1234`), so the
/// user can complete login directly in their phone's browser.
fn extract_device_code(text: &str) -> Option<(String, String)> {
    let url = text
        .split_whitespace()
        .map(|token| {
            token.trim_matches(|ch: char| {
                matches!(
                    ch,
                    '"' | '\'' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | '.' | ';'
                )
            })
        })
        .find(|token| {
            (token.starts_with("https://") || token.starts_with("http://"))
                && !token.contains("://localhost")
                && !token.contains("://127.0.0.1")
                && !token.contains("://[::1]")
        })?
        .to_string();

    let code = text
        .split_whitespace()
        .map(|token| {
            token.trim_matches(|ch: char| {
                matches!(
                    ch,
                    '"' | '\'' | '(' | ')' | '[' | ']' | ':' | ',' | '.' | '`' | '*'
                )
            })
        })
        .find(|token| is_device_code(token))?
        .to_string();

    Some((url, code))
}

fn is_device_code(token: &str) -> bool {
    let parts: Vec<&str> = token.split('-').collect();
    if !(2..=3).contains(&parts.len()) {
        return false;
    }
    let has_upper_or_digit = parts.iter().all(|part| {
        (3..=5).contains(&part.len())
            && part
                .chars()
                .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit())
    });
    has_upper_or_digit && token.chars().any(|ch| ch.is_ascii_uppercase())
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PreparedCommand {
    env: Vec<(String, String)>,
    program: String,
    /// Leading wrapper args such as `cmd /D /C <script>` or `npx -y <pkg>`
    /// that must stay before any subcommand args.
    prefix_args: Vec<String>,
    /// Agent-specific ACP arguments (e.g. `acp`, `--acp`).
    acp_args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LoginCommand {
    env: Vec<(String, String)>,
    program: String,
    args: Vec<String>,
}

enum ProbeOutcome {
    /// Authenticate inside the already-connected ACP session (`authenticate`).
    Authenticated,
    /// Run a separate interactive command in the foreground terminal.
    RunTerminal(LoginCommand),
    /// No `authMethods` were advertised; try stripping ACP flags as a fallback.
    Fallback,
}

/// Sign into `agent` interactively in the current terminal.
pub async fn login_agent(agent: &str, method: Option<&str>) -> Result<()> {
    if agent == "free" {
        println!("The built-in `free` agent does not require signing in.");
        return Ok(());
    }

    catalog::refresh_registry();
    let agent_id = agent.to_string();
    let command = tokio::task::spawn_blocking(move || {
        prepare_agent_command(catalog::agent_candidate(&agent_id)?, &|| {
            println!("Installing {agent_id}...");
        })
    })
    .await
    .context("agent preparation task failed")??;

    let prepared = split_prepared_command(&command)?;
    let acp_agent =
        AcpAgent::from_args(command).context("failed to configure ACP agent command")?;

    let method_owned = method.map(str::to_string);
    let prepared_for_probe = prepared.clone();
    let agent_name = agent.to_string();

    let outcome = Client
        .builder()
        .name("agentdeck-login")
        .connect_with(acp_agent, |connection: ConnectionTo<Agent>| async move {
            let capabilities = AcpClientCapabilities::new().meta(
                [("terminal-auth".to_string(), serde_json::Value::Bool(true))]
                    .into_iter()
                    .collect::<Meta>(),
            );
            let request = InitializeRequest::new(ProtocolVersion::V1)
                .client_capabilities(capabilities)
                .client_info(
                    Implementation::new("agentdeck", env!("CARGO_PKG_VERSION")).title("AgentDeck"),
                );
            let response = connection.send_request(request).block_task().await?;

            if response.auth_methods.is_empty() {
                return Ok(ProbeOutcome::Fallback);
            }

            let selected = select_auth_method(&response.auth_methods, method_owned.as_deref())
                .map_err(|err| {
                    agent_client_protocol::Error::internal_error().data(err.to_string())
                })?;

            if let Some(cmd) = resolve_terminal_login(&prepared_for_probe, selected) {
                return Ok(ProbeOutcome::RunTerminal(cmd));
            }

            let (id, name) = match selected {
                AuthMethod::Agent(a) => (a.id.clone(), a.name.as_str()),
                AuthMethod::Terminal(t) => (t.id.clone(), t.name.as_str()),
                _ => {
                    return Err(agent_client_protocol::Error::internal_error()
                        .data("Unsupported ACP auth method"));
                }
            };
            let mut auth_req = AuthenticateRequest::new(id);
            if needs_api_key(selected) {
                let key = prompt_api_key(name).map_err(|err| {
                    agent_client_protocol::Error::internal_error().data(err.to_string())
                })?;
                if let Some(meta) = api_key_auth_meta(selected, &key) {
                    auth_req = auth_req.meta(meta);
                }
            }
            println!("Signing in to {agent_name} via {name}...");
            connection
                .send_request_to(Agent, auth_req)
                .block_task()
                .await?;
            Ok(ProbeOutcome::Authenticated)
        })
        .await
        .context("failed to connect to ACP agent for login")?;

    match outcome {
        ProbeOutcome::Authenticated => {
            println!("Signed in to {agent}.");
            Ok(())
        }
        ProbeOutcome::RunTerminal(cmd) => run_foreground(agent, &cmd),
        ProbeOutcome::Fallback => {
            if let Some(cmd) = fallback_cli_login(agent, &prepared) {
                run_foreground(agent, &cmd)
            } else {
                anyhow::bail!(
                    "{agent} did not advertise any login method. Please sign in using its own CLI \
                     or app."
                );
            }
        }
    }
}

enum LogoutOutcome {
    LoggedOut,
    RunTerminal(LoginCommand),
    Unsupported,
}

/// Sign out of `agent` on this computer. Uses ACP `logout` when advertised,
/// else derives a terminal logout command from `terminal-auth` or strips the
/// ACP flag on general CLI agents.
pub async fn logout_agent(agent: &str) -> Result<()> {
    if agent == "free" {
        println!("The built-in `free` agent does not have a login session.");
        return Ok(());
    }

    catalog::refresh_registry();
    let agent_id = agent.to_string();
    let command = tokio::task::spawn_blocking(move || {
        prepare_agent_command(catalog::agent_candidate(&agent_id)?, &|| {
            println!("Installing {agent_id}...");
        })
    })
    .await
    .context("agent preparation task failed")??;

    let prepared = split_prepared_command(&command)?;
    let acp_agent =
        AcpAgent::from_args(command).context("failed to configure ACP agent command")?;
    let prepared_for_probe = prepared.clone();
    let agent_for_probe = agent.to_string();

    let outcome = Client
        .builder()
        .name("agentdeck-logout")
        .connect_with(acp_agent, |connection: ConnectionTo<Agent>| async move {
            let capabilities = AcpClientCapabilities::new().meta(
                [("terminal-auth".to_string(), serde_json::Value::Bool(true))]
                    .into_iter()
                    .collect::<Meta>(),
            );
            let request = InitializeRequest::new(ProtocolVersion::V1)
                .client_capabilities(capabilities)
                .client_info(
                    Implementation::new("agentdeck", env!("CARGO_PKG_VERSION")).title("AgentDeck"),
                );
            let response = connection.send_request(request).block_task().await?;

            if response.agent_capabilities.auth.logout.is_some() {
                connection
                    .send_request_to(Agent, LogoutRequest::new())
                    .block_task()
                    .await?;
                return Ok(LogoutOutcome::LoggedOut);
            }

            if let Some(cmd) = derive_terminal_logout(&prepared_for_probe, &response.auth_methods) {
                return Ok(LogoutOutcome::RunTerminal(cmd));
            }
            if let Some(cmd) = fallback_cli_logout(&agent_for_probe, &prepared_for_probe) {
                return Ok(LogoutOutcome::RunTerminal(cmd));
            }
            Ok(LogoutOutcome::Unsupported)
        })
        .await
        .context("failed to connect to ACP agent for logout")?;

    match outcome {
        LogoutOutcome::LoggedOut => {
            println!("Signed out of {agent}.");
            Ok(())
        }
        LogoutOutcome::RunTerminal(cmd) => run_foreground(agent, &cmd),
        LogoutOutcome::Unsupported => {
            anyhow::bail!(
                "{agent} does not advertise logout support. Please sign out using its own CLI or \
                 app."
            );
        }
    }
}

/// Launch `agent`'s interactive CLI in the current terminal using the daemon's
/// managed binary / package, forwarding any extra `args`. Fails cleanly for
/// ACP-only adapters that do not bundle an interactive CLI.
pub async fn open_agent(agent: &str, args: &[String]) -> Result<()> {
    catalog::refresh_registry();
    let agent_id = agent.to_string();
    let command = tokio::task::spawn_blocking(move || {
        prepare_agent_command(catalog::agent_candidate(&agent_id)?, &|| {
            println!("Installing {agent_id}...");
        })
    })
    .await
    .context("agent preparation task failed")??;

    let prepared = split_prepared_command(&command)?;
    let Some(cmd) = resolve_open_command(agent, &prepared, args) else {
        anyhow::bail!(
            "{agent} is an ACP-only adapter and does not include an interactive CLI. Use \
             `agentdeckd login {agent}` to sign in."
        );
    };
    run_foreground(agent, &cmd)
}

fn run_foreground(agent: &str, cmd: &LoginCommand) -> Result<()> {
    let mut command = Command::new(&cmd.program);
    command
        .args(&cmd.args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    for (key, value) in &cmd.env {
        command.env(key, value);
    }
    let status = command.status().with_context(|| {
        format!(
            "failed to launch login command for {agent}: {}",
            cmd.program
        )
    })?;
    if !status.success() {
        anyhow::bail!("{agent} login exited with status {status}");
    }
    Ok(())
}

fn is_env_override(arg: &str) -> bool {
    let Some((key, _)) = arg.split_once('=') else {
        return false;
    };
    !key.is_empty()
        && key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

/// Splits `prepare_agent_command`'s `[ENV=val..., program, args...]` output
/// into env overrides, executable, wrapper prefix (e.g. `npx -y pkg`), and
/// trailing ACP flags.
fn split_prepared_command(command: &[String]) -> Result<PreparedCommand> {
    let mut env = Vec::new();
    let mut index = 0;
    while index < command.len() && is_env_override(&command[index]) {
        if let Some((k, v)) = command[index].split_once('=') {
            env.push((k.to_string(), v.to_string()));
        }
        index += 1;
    }
    let program = command
        .get(index)
        .cloned()
        .context("prepared agent command is empty")?;
    let rest = &command[index + 1..];

    let program_name = Path::new(&program)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();

    // Keep launcher prefixes (`npx -y <pkg>`, `uvx <pkg>`, `cmd /D /C <bat>`)
    // intact so terminal-auth or fallback subcommands target the package
    // itself.
    let prefix_len = if program_name == "cmd" || program_name == "cmd.exe" {
        if rest.len() >= 3
            && rest[0].eq_ignore_ascii_case("/d")
            && rest[1].eq_ignore_ascii_case("/c")
        {
            3
        } else {
            0
        }
    } else if program_name == "npx" || program_name == "npx.cmd" {
        rest.iter()
            .position(|arg| !arg.starts_with('-'))
            .map_or(0, |pos| pos + 1)
    } else if program_name == "uvx" || program_name == "uvx.exe" {
        rest.iter()
            .position(|arg| !arg.starts_with('-'))
            .map_or(0, |pos| pos + 1)
    } else {
        0
    };

    Ok(PreparedCommand {
        env,
        program,
        prefix_args: rest[..prefix_len].to_vec(),
        acp_args: rest[prefix_len..].to_vec(),
    })
}

fn auth_method_id(method: &AuthMethod) -> Option<&str> {
    match method {
        AuthMethod::Agent(a) => Some(a.id.0.as_ref()),
        AuthMethod::Terminal(t) => Some(t.id.0.as_ref()),
        _ => None,
    }
}

fn auth_method_label(method: &AuthMethod) -> (&str, Option<&str>) {
    match method {
        AuthMethod::Agent(a) => (a.name.as_str(), a.description.as_deref()),
        AuthMethod::Terminal(t) => (t.name.as_str(), t.description.as_deref()),
        _ => ("Unknown", None),
    }
}

fn select_auth_method<'a>(
    methods: &'a [AuthMethod],
    requested: Option<&str>,
) -> Result<&'a AuthMethod> {
    if requested.is_some() || methods.len() == 1 {
        return find_auth_method(methods, requested);
    }
    if !io::stdin().is_terminal() {
        return find_auth_method(methods, None);
    }
    println!("Select a login method:");
    for (index, method) in methods.iter().enumerate() {
        let (name, description) = auth_method_label(method);
        let id = auth_method_id(method).unwrap_or_default();
        match description.map(str::trim).filter(|d| !d.is_empty()) {
            Some(desc) => println!("  {}. {} ({}) — {}", index + 1, name, id, desc),
            None => println!("  {}. {} ({})", index + 1, name, id),
        }
    }
    print!("Choice [1]: ");
    io::stdout().flush().ok();
    let mut line = String::new();
    io::stdin()
        .read_line(&mut line)
        .context("failed to read selection")?;
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(&methods[0]);
    }
    let choice: usize = trimmed
        .parse()
        .with_context(|| format!("invalid selection: `{trimmed}`"))?;
    methods
        .get(choice.saturating_sub(1))
        .filter(|_| choice >= 1)
        .with_context(|| format!("selection out of range: {choice}"))
}

fn needs_api_key(method: &AuthMethod) -> bool {
    method
        .meta()
        .is_some_and(|meta| meta.contains_key("api-key"))
}

/// Builds `_meta` for an ACP `authenticate` call when the auth method
/// advertises `_meta["api-key"]`, preserving any existing fields (such as
/// `provider`) and attaching `apiKey`.
fn api_key_auth_meta(method: &AuthMethod, api_key: &str) -> Option<Meta> {
    let existing = method.meta()?.get("api-key")?;
    let mut obj = existing.as_object().cloned().unwrap_or_default();
    obj.insert(
        "apiKey".to_string(),
        serde_json::Value::String(api_key.to_string()),
    );
    Some(
        [("api-key".to_string(), serde_json::Value::Object(obj))]
            .into_iter()
            .collect(),
    )
}

fn prompt_api_key(label: &str) -> Result<String> {
    if !io::stdin().is_terminal() {
        anyhow::bail!("Cannot prompt for {label}: stdin is not a terminal");
    }
    print!("Enter {label}: ");
    io::stdout().flush().ok();
    let mut line = String::new();
    io::stdin()
        .read_line(&mut line)
        .context("failed to read API key")?;
    let key = line.trim().to_string();
    if key.is_empty() {
        anyhow::bail!("API key cannot be empty");
    }
    Ok(key)
}

fn parse_meta_terminal_auth(
    meta: Option<&Meta>,
) -> Option<(String, Vec<String>, HashMap<String, String>)> {
    let terminal = meta?.get("terminal-auth")?;
    let command = terminal
        .get("command")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())?
        .to_string();
    let args = terminal
        .get("args")
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(serde_json::Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let env = terminal
        .get("env")
        .and_then(serde_json::Value::as_object)
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();
    Some((command, args, env))
}

/// Resolves a terminal login command from either ACP `AuthMethod::Terminal` or
/// `_meta["terminal-auth"]`, substituting the provisioned binary when the
/// advertised command is a short name matching it.
fn resolve_terminal_login(prepared: &PreparedCommand, method: &AuthMethod) -> Option<LoginCommand> {
    let mut env = prepared.env.clone();
    match method {
        AuthMethod::Terminal(terminal) => {
            for (k, v) in &terminal.env {
                env.push((k.clone(), v.clone()));
            }
            let mut args = prepared.prefix_args.clone();
            if !terminal.args.is_empty() {
                args.extend(terminal.args.iter().cloned());
            } else if let Some((_, meta_args, meta_env)) =
                parse_meta_terminal_auth(terminal.meta.as_ref())
            {
                args.extend(meta_args);
                env.extend(meta_env);
            }
            Some(LoginCommand {
                env,
                program: prepared.program.clone(),
                args,
            })
        }
        AuthMethod::Agent(agent) => {
            let (command, meta_args, meta_env) = parse_meta_terminal_auth(agent.meta.as_ref())?;
            env.extend(meta_env);
            let is_short_name = !command.contains('/') && !command.contains('\\');
            let prepared_stem = Path::new(&prepared.program)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            if is_short_name && prepared_stem.eq_ignore_ascii_case(&command) {
                let mut args = prepared.prefix_args.clone();
                args.extend(meta_args);
                Some(LoginCommand {
                    env,
                    program: prepared.program.clone(),
                    args,
                })
            } else {
                Some(LoginCommand {
                    env,
                    program: command,
                    args: meta_args,
                })
            }
        }
        _ => None,
    }
}

fn has_acp_flag(args: &[String]) -> bool {
    args.iter()
        .any(|arg| matches!(arg.as_str(), "acp" | "--acp" | "--acp=true"))
        || args
            .windows(2)
            .any(|pair| pair[0] == "agent" && pair[1] == "stdio")
}

/// Resolves an interactive CLI command for `agentdeckd open <agent> [args...]`.
fn resolve_open_command(
    agent: &str,
    prepared: &PreparedCommand,
    extra_args: &[String],
) -> Option<LoginCommand> {
    if has_acp_flag(&prepared.acp_args) {
        let mut args = prepared.prefix_args.clone();
        args.extend(extra_args.iter().cloned());
        return Some(LoginCommand {
            env: prepared.env.clone(),
            program: prepared.program.clone(),
            args,
        });
    }
    // `claude-agent-acp` bundles the full Claude Code CLI behind `--cli`.
    if agent == "claude-acp" {
        let mut args = prepared.prefix_args.clone();
        args.push("--cli".to_string());
        args.extend(extra_args.iter().cloned());
        return Some(LoginCommand {
            env: prepared.env.clone(),
            program: prepared.program.clone(),
            args,
        });
    }
    None
}

/// Fallback when an agent advertises no `authMethods`: if it is a general CLI
/// launched with an ACP flag (`acp`, `--acp`, `--acp=true`, `agent stdio`),
/// strip the ACP flag and launch it interactively.
fn fallback_cli_login(agent: &str, prepared: &PreparedCommand) -> Option<LoginCommand> {
    if !has_acp_flag(&prepared.acp_args) {
        return None;
    }
    let mut args = prepared.prefix_args.clone();
    if agent == "cursor" {
        args.push("login".to_string());
    }
    Some(LoginCommand {
        env: prepared.env.clone(),
        program: prepared.program.clone(),
        args,
    })
}

/// Derives a terminal logout command from an agent's `terminal-auth` login
/// args by replacing `"login"` with `"logout"` and dropping trailing
/// login-only flags (e.g. `["--cli", "auth", "login", "--claudeai"]` →
/// `["--cli", "auth", "logout"]`).
fn derive_terminal_logout(
    prepared: &PreparedCommand,
    methods: &[AuthMethod],
) -> Option<LoginCommand> {
    for method in methods {
        let mut cmd = resolve_terminal_login(prepared, method)?;
        let Some(pos) = cmd.args.iter().position(|arg| arg == "login") else {
            continue;
        };
        cmd.args[pos] = "logout".to_string();
        cmd.args.truncate(pos + 1);
        return Some(cmd);
    }
    None
}

/// Fallback when an agent advertises neither ACP `logout` nor a terminal login
/// command. Only targets CLIs known to accept a `logout` subcommand — passing
/// `"logout"` blindly to arbitrary CLIs treats it as an initial chat prompt.
fn fallback_cli_logout(agent: &str, prepared: &PreparedCommand) -> Option<LoginCommand> {
    if !has_acp_flag(&prepared.acp_args) || agent != "cursor" {
        return None;
    }
    let mut args = prepared.prefix_args.clone();
    args.push("logout".to_string());
    Some(LoginCommand {
        env: prepared.env.clone(),
        program: prepared.program.clone(),
        args,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_binary_npx_and_env_commands() {
        let cmd = vec![
            "PATH=/opt/homebrew/bin:/usr/bin".to_string(),
            "/managed/opencode".to_string(),
            "acp".to_string(),
        ];
        assert_eq!(
            split_prepared_command(&cmd).unwrap(),
            PreparedCommand {
                env: vec![("PATH".into(), "/opt/homebrew/bin:/usr/bin".into())],
                program: "/managed/opencode".into(),
                prefix_args: vec![],
                acp_args: vec!["acp".into()],
            }
        );

        let npx = vec![
            "PATH=/usr/bin".to_string(),
            "/usr/local/bin/npx".to_string(),
            "-y".to_string(),
            "@github/copilot@1.0.117".to_string(),
            "--acp".to_string(),
        ];
        assert_eq!(
            split_prepared_command(&npx).unwrap(),
            PreparedCommand {
                env: vec![("PATH".into(), "/usr/bin".into())],
                program: "/usr/local/bin/npx".into(),
                prefix_args: vec!["-y".into(), "@github/copilot@1.0.117".into()],
                acp_args: vec!["--acp".into()],
            }
        );
    }

    #[test]
    fn resolves_terminal_auth_reusing_managed_binary() {
        let claude: AuthMethod = serde_json::from_value(serde_json::json!({
            "id": "claude-ai-login",
            "name": "Claude Subscription",
            "type": "terminal",
            "args": ["--cli", "auth", "login", "--claudeai"]
        }))
        .unwrap();
        let prepared = PreparedCommand {
            env: vec![("PATH".into(), "/usr/bin".into())],
            program: "/managed/claude-agent-acp".into(),
            prefix_args: vec![],
            acp_args: vec![],
        };
        assert_eq!(
            resolve_terminal_login(&prepared, &claude).unwrap(),
            LoginCommand {
                env: vec![("PATH".into(), "/usr/bin".into())],
                program: "/managed/claude-agent-acp".into(),
                args: vec![
                    "--cli".into(),
                    "auth".into(),
                    "login".into(),
                    "--claudeai".into(),
                ],
            }
        );

        let opencode: AuthMethod = serde_json::from_value(serde_json::json!({
            "id": "opencode-login",
            "name": "Login with opencode",
            "_meta": {
                "terminal-auth": {
                    "command": "opencode",
                    "args": ["auth", "login"]
                }
            }
        }))
        .unwrap();
        let prepared = PreparedCommand {
            env: vec![],
            program: "/managed/opencode".into(),
            prefix_args: vec![],
            acp_args: vec!["acp".into()],
        };
        assert_eq!(
            resolve_terminal_login(&prepared, &opencode).unwrap(),
            LoginCommand {
                env: vec![],
                program: "/managed/opencode".into(),
                args: vec!["auth".into(), "login".into()],
            }
        );
    }

    #[test]
    fn fallback_strips_acp_flag_for_cli_agents() {
        let cursor = PreparedCommand {
            env: vec![],
            program: "/managed/cursor-agent".into(),
            prefix_args: vec![],
            acp_args: vec!["acp".into()],
        };
        assert_eq!(
            fallback_cli_login("cursor", &cursor),
            Some(LoginCommand {
                env: vec![],
                program: "/managed/cursor-agent".into(),
                args: vec!["login".into()],
            })
        );

        let pure_acp = PreparedCommand {
            env: vec![],
            program: "/managed/agy_acp_server.par".into(),
            prefix_args: vec![],
            acp_args: vec![],
        };
        assert_eq!(fallback_cli_login("antigravity-acp", &pure_acp), None);
        assert_eq!(fallback_cli_logout("antigravity-acp", &pure_acp), None);
    }

    #[test]
    fn derives_logout_from_terminal_auth_and_cli_fallback() {
        let claude: AuthMethod = serde_json::from_value(serde_json::json!({
            "id": "claude-ai-login",
            "name": "Claude Subscription",
            "type": "terminal",
            "args": ["--cli", "auth", "login", "--claudeai"]
        }))
        .unwrap();
        let prepared = PreparedCommand {
            env: vec![],
            program: "/managed/claude-agent-acp".into(),
            prefix_args: vec![],
            acp_args: vec![],
        };
        assert_eq!(
            derive_terminal_logout(&prepared, &[claude]).unwrap(),
            LoginCommand {
                env: vec![],
                program: "/managed/claude-agent-acp".into(),
                args: vec!["--cli".into(), "auth".into(), "logout".into()],
            }
        );

        let cursor = PreparedCommand {
            env: vec![],
            program: "/managed/cursor-agent".into(),
            prefix_args: vec![],
            acp_args: vec!["acp".into()],
        };
        assert_eq!(
            fallback_cli_logout("cursor", &cursor),
            Some(LoginCommand {
                env: vec![],
                program: "/managed/cursor-agent".into(),
                args: vec!["logout".into()],
            })
        );

        let codebuddy = PreparedCommand {
            env: vec![],
            program: "/usr/local/bin/npx".into(),
            prefix_args: vec!["-y".into(), "@tencent-ai/codebuddy-code@2.187.0".into()],
            acp_args: vec!["--acp".into()],
        };
        assert_eq!(fallback_cli_logout("codebuddy-code", &codebuddy), None);
    }

    #[test]
    fn resolves_open_command_for_cli_and_claude_and_rejects_acp_only() {
        let opencode = PreparedCommand {
            env: vec![],
            program: "/managed/opencode".into(),
            prefix_args: vec![],
            acp_args: vec!["acp".into()],
        };
        assert_eq!(
            resolve_open_command("opencode", &opencode, &["models".into()]),
            Some(LoginCommand {
                env: vec![],
                program: "/managed/opencode".into(),
                args: vec!["models".into()],
            })
        );

        let claude = PreparedCommand {
            env: vec![],
            program: "/managed/claude-agent-acp".into(),
            prefix_args: vec![],
            acp_args: vec![],
        };
        assert_eq!(
            resolve_open_command("claude-acp", &claude, &["--version".into()]),
            Some(LoginCommand {
                env: vec![],
                program: "/managed/claude-agent-acp".into(),
                args: vec!["--cli".into(), "--version".into()],
            })
        );

        let codex = PreparedCommand {
            env: vec![],
            program: "/usr/local/bin/npx".into(),
            prefix_args: vec!["-y".into(), "@agentclientprotocol/codex-acp@2.12.1".into()],
            acp_args: vec![],
        };
        assert_eq!(resolve_open_command("codex-acp", &codex, &[]), None);
    }

    #[test]
    fn extracts_device_code_and_ignores_localhost_urls() {
        let output = "Open https://github.com/login/device and enter code ABCD-1234 to continue.";
        assert_eq!(
            extract_device_code(output),
            Some((
                "https://github.com/login/device".to_string(),
                "ABCD-1234".to_string()
            ))
        );

        let local_only = "Visit http://localhost:1455/auth/callback with code ABCD-1234";
        assert_eq!(extract_device_code(local_only), None);
    }

    #[test]
    fn builds_api_key_auth_meta_preserving_provider() {
        let method: AuthMethod = serde_json::from_value(serde_json::json!({
            "id": "api-key:deepseek-official",
            "name": "DeepSeek API key",
            "_meta": {
                "api-key": { "provider": "deepseek-official" }
            }
        }))
        .unwrap();
        assert!(needs_api_key(&method));
        let meta = api_key_auth_meta(&method, "sk-test-123").unwrap();
        assert_eq!(
            meta["api-key"],
            serde_json::json!({ "provider": "deepseek-official", "apiKey": "sk-test-123" })
        );
    }
}
