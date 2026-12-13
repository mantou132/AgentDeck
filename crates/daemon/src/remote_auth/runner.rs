//! Shared remote authorization watchers and process runner used by both ACP
//! agent login (`acp_agent::login::remote`) and generic CLI / plugin / MCP
//! authorization (`RemoteAuthManager`).

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use anyhow::{Result, bail};
use serde::Serialize;
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;
use ts_rs::TS;

use crate::{
    acp_agent::{
        AgentLoginPlan, AgentSessionManager, PromptOptions, prepare_agent_login,
        process::{ProcessTreeGuard, prepare_process_group},
        provision, run_agent_login,
    },
    remote_auth::{
        AuthHandoff, BrowserInterceptor, extract_auth_url, extract_device_code,
        is_localhost_url_host, route_auth_url, url_needs_host_localhost,
    },
    screen_capture::{close_browser_tab, list_browser_tabs},
};

pub const REMOTE_AUTH_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const RESUME_PROMPT_IDLE_TIMEOUT_SECS: u64 = 1800;
const TAB_POLL_INTERVAL: Duration = Duration::from_millis(500);
const TAB_POLL_TIMEOUT: Duration = Duration::from_secs(20);
const URL_FILE_POLL_INTERVAL: Duration = Duration::from_millis(150);
const NO_BROWSER_DEVICE_CODE_WAIT: Duration = Duration::from_secs(5);
const DEVICE_CODE_GRACE: Duration = Duration::from_millis(300);
const MAX_ARGV_LEN: usize = 64;
const MAX_CMD_BYTES: usize = 4096;

/// Intermediate interactive handoff captured while an authorization flow runs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthProgress {
    Browser { target: String, url: String },
    Url { url: String },
    DeviceCode { url: String, code: String },
}

pub type AuthProgressNotifier = Arc<dyn Fn(AuthProgress) + Send + Sync>;

/// Terminal outcome of `run_auth_process`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandRunOutcome {
    Succeeded,
    Cancelled,
    CliFallback,
    Failed(String),
}

/// Target for a unified remote authorization run.
#[derive(Debug, Clone)]
pub enum AuthTarget {
    /// Sign in an ACP agent (restarts the agent runtime on success).
    Agent {
        agent: String,
        method_id: Option<String>,
        api_key: Option<String>,
    },
    /// Run a non-interactive CLI / plugin / MCP authorization command.
    Command {
        command: Vec<String>,
        cwd: Option<String>,
    },
}

/// Session prompt automatically dispatched by the daemon once authorization
/// succeeds.
pub struct AuthResume {
    pub agent: String,
    pub session_id: String,
    pub prompt: String,
    pub on_complete: Option<Arc<dyn Fn(&str, &str) + Send + Sync>>,
}

/// Progress update for any remote authorization (ACP agent login or CLI tool
/// auth), returned by `auth_start` and broadcast via `auth_state`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, TS)]
#[serde(tag = "status", rename_all = "snake_case")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub enum AuthStateUpdate {
    Pending {
        id: String,
    },
    Browser {
        id: String,
        target: String,
        url: String,
    },
    Url {
        id: String,
        url: String,
    },
    DeviceCode {
        id: String,
        url: String,
        code: String,
    },
    Cli {
        id: String,
        command: String,
    },
    Succeeded {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        agent: Option<String>,
    },
    Failed {
        id: String,
        error: String,
    },
    Cancelled {
        id: String,
    },
}

pub type AuthNotifier = Arc<dyn Fn(AuthStateUpdate) + Send + Sync>;

/// Unified manager for all in-flight remote authorizations (ACP agent logins
/// and CLI tool auths), keyed by request `id`.
#[derive(Clone, Default)]
pub struct RemoteAuthManager {
    active: Arc<Mutex<HashMap<String, (u64, CancellationToken)>>>,
    next_id: Arc<AtomicU64>,
}

impl RemoteAuthManager {
    pub fn cancel(&self, id: &str) -> bool {
        let Some((_, token)) = self.active.lock().expect("lock poisoned").remove(id) else {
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

    fn register(&self, id: &str) -> (u64, CancellationToken) {
        let run_id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let token = CancellationToken::new();
        if let Some((_, prev)) = self
            .active
            .lock()
            .expect("lock poisoned")
            .insert(id.to_string(), (run_id, token.clone()))
        {
            prev.cancel();
        }
        (run_id, token)
    }

    fn finish(&self, id: &str, run_id: u64) {
        let mut active = self.active.lock().expect("lock poisoned");
        if active.get(id).is_some_and(|(cur, _)| *cur == run_id) {
            active.remove(id);
        }
    }

    pub async fn start(
        &self,
        sessions: Arc<AgentSessionManager>,
        id: String,
        target: AuthTarget,
        resume: Option<AuthResume>,
        allow_browser: bool,
        notify: AuthNotifier,
    ) -> Result<AuthStateUpdate> {
        match target {
            AuthTarget::Agent {
                agent,
                method_id,
                api_key,
            } => {
                let plan = prepare_agent_login(
                    &sessions,
                    &agent,
                    method_id.as_deref(),
                    api_key.as_deref(),
                )
                .await?;
                match plan {
                    AgentLoginPlan::ImmediateSuccess => Ok(AuthStateUpdate::Succeeded {
                        id,
                        agent: Some(agent),
                    }),
                    AgentLoginPlan::CliOnly => Ok(AuthStateUpdate::Cli {
                        id,
                        command: format!("agentdeckd agent login {agent}"),
                    }),
                    AgentLoginPlan::Pending(pending) => {
                        let before_tabs = snapshot_browser_tabs(allow_browser).await;
                        let (run_id, token) = self.register(&id);
                        let mgr = self.clone();
                        let task_id = id.clone();
                        tokio::spawn(async move {
                            let on_progress = make_progress_notifier(&task_id, notify.clone());
                            let outcome = run_agent_login(
                                sessions.clone(),
                                &agent,
                                pending,
                                before_tabs,
                                token,
                                on_progress,
                            )
                            .await;
                            let fallback_cmd = format!("agentdeckd agent login {agent}");
                            let succeeded = matches!(outcome, CommandRunOutcome::Succeeded);
                            notify(outcome_to_update(
                                &task_id,
                                outcome,
                                fallback_cmd,
                                Some(agent),
                            ));
                            if succeeded && let Some(resume) = resume {
                                dispatch_resume(&sessions, resume).await;
                            }
                            mgr.finish(&task_id, run_id);
                        });
                        Ok(AuthStateUpdate::Pending { id })
                    }
                }
            }
            AuthTarget::Command { command, cwd } => {
                validate_auth_command(&command, cwd.as_deref())?;
                let before_tabs = snapshot_browser_tabs(allow_browser).await;
                let (run_id, token) = self.register(&id);
                let mgr = self.clone();
                let task_id = id.clone();
                tokio::spawn(async move {
                    let fallback_cmd = format_shell_command(&command);
                    let on_progress = make_progress_notifier(&task_id, notify.clone());
                    let outcome = run_auth_process(
                        &command[0],
                        &command[1..],
                        &[],
                        cwd.as_deref(),
                        before_tabs,
                        token,
                        on_progress,
                    )
                    .await;
                    let succeeded = matches!(outcome, CommandRunOutcome::Succeeded);
                    notify(outcome_to_update(&task_id, outcome, fallback_cmd, None));
                    if succeeded && let Some(resume) = resume {
                        dispatch_resume(&sessions, resume).await;
                    }
                    mgr.finish(&task_id, run_id);
                });
                Ok(AuthStateUpdate::Pending { id })
            }
        }
    }
}

fn make_progress_notifier(id: &str, notify: AuthNotifier) -> AuthProgressNotifier {
    let id = id.to_string();
    Arc::new(move |progress| {
        let update = match progress {
            AuthProgress::Browser { target, url } => AuthStateUpdate::Browser {
                id: id.clone(),
                target,
                url,
            },
            AuthProgress::Url { url } => AuthStateUpdate::Url {
                id: id.clone(),
                url,
            },
            AuthProgress::DeviceCode { url, code } => AuthStateUpdate::DeviceCode {
                id: id.clone(),
                url,
                code,
            },
        };
        notify(update);
    })
}

fn outcome_to_update(
    id: &str,
    outcome: CommandRunOutcome,
    fallback_cmd: String,
    agent: Option<String>,
) -> AuthStateUpdate {
    match outcome {
        CommandRunOutcome::Succeeded => AuthStateUpdate::Succeeded {
            id: id.to_string(),
            agent,
        },
        CommandRunOutcome::Cancelled => AuthStateUpdate::Cancelled { id: id.to_string() },
        CommandRunOutcome::CliFallback => AuthStateUpdate::Cli {
            id: id.to_string(),
            command: fallback_cmd,
        },
        CommandRunOutcome::Failed(error) => AuthStateUpdate::Failed {
            id: id.to_string(),
            error,
        },
    }
}

async fn dispatch_resume(sessions: &AgentSessionManager, resume: AuthResume) {
    let result = sessions
        .start_prompt(
            &resume.agent,
            &resume.session_id,
            PromptOptions {
                prompt: resume.prompt,
                attachments: Vec::new(),
                voice_chat: false,
                client_message_id: None,
                timeout_secs: RESUME_PROMPT_IDLE_TIMEOUT_SECS,
                originator_peer_id: None,
                subscriber: None,
            },
        )
        .await;
    match result {
        Ok(handle) => {
            if let Some(on_complete) = resume.on_complete {
                let agent = resume.agent;
                let session_id = resume.session_id;
                tokio::spawn(async move {
                    if let Ok(done) = handle.completion.await
                        && !done.cancelled
                        && done.result.is_ok()
                    {
                        on_complete(&agent, &session_id);
                    }
                });
            }
        }
        Err(err) => {
            tracing::warn!(
                "Authorization succeeded but failed to resume session {}/{}: {err}",
                resume.agent,
                resume.session_id
            );
        }
    }
}

pub async fn snapshot_browser_tabs(allow_browser: bool) -> Option<HashSet<i64>> {
    if allow_browser {
        list_browser_tabs()
            .await
            .map(|tabs| tabs.into_iter().map(|tab| tab.id).collect())
    } else {
        None
    }
}

pub fn validate_auth_command(argv: &[String], cwd: Option<&str>) -> Result<()> {
    if argv.is_empty() {
        bail!("auth command must not be empty");
    }
    if argv.len() > MAX_ARGV_LEN {
        bail!("auth command has too many arguments");
    }
    if argv[0].trim().is_empty() {
        bail!("auth command program must not be empty");
    }
    let total_bytes: usize = argv.iter().map(String::len).sum();
    if total_bytes > MAX_CMD_BYTES {
        bail!("auth command is too long");
    }
    for arg in argv {
        if arg.contains('\0') {
            bail!("auth command contains invalid NUL byte");
        }
    }
    if let Some(dir) = cwd {
        if dir.contains('\0') {
            bail!("cwd contains invalid NUL byte");
        }
        let path = Path::new(dir);
        if !path.is_absolute() {
            bail!("cwd must be an absolute path");
        }
        if !path.is_dir() {
            bail!("cwd does not exist or is not a directory");
        }
    }
    Ok(())
}

pub fn format_shell_command(argv: &[String]) -> String {
    argv.iter()
        .map(|arg| {
            if !arg.is_empty()
                && arg.chars().all(|c| {
                    c.is_ascii_alphanumeric()
                        || matches!(c, '-' | '_' | '.' | '/' | ':' | '=' | '@' | '+')
                })
            {
                arg.clone()
            } else {
                format!("'{}'", arg.replace('\'', "'\\''"))
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Clone)]
struct UrlDispatchCtx {
    allow_browser: bool,
    cancel: CancellationToken,
    cli_fallback: CancellationToken,
    guided: Arc<AtomicBool>,
    url_handled: Arc<AtomicBool>,
    opened_tab_id: Arc<Mutex<Option<i64>>>,
    output_buf: Option<Arc<Mutex<String>>>,
    notify: AuthProgressNotifier,
}

fn dispatch_captured_url(url: String, ctx: &UrlDispatchCtx) {
    if ctx.guided.load(Ordering::Acquire) || ctx.url_handled.swap(true, Ordering::AcqRel) {
        return;
    }
    let needs_localhost = url_needs_host_localhost(&url);
    tracing::debug!(
        "Captured auth URL (localhost_callback={}, allow_browser={}): {}",
        needs_localhost,
        ctx.allow_browser,
        url.split(['?', '#']).next().unwrap_or(&url)
    );
    if needs_localhost {
        if !ctx.allow_browser {
            ctx.cli_fallback.cancel();
            return;
        }
        let ctx = ctx.clone();
        tokio::spawn(async move {
            match route_auth_url(url, ctx.allow_browser, &ctx.cancel).await {
                Some(AuthHandoff::Browser {
                    tab_id,
                    target,
                    url,
                }) => {
                    if !ctx.guided.swap(true, Ordering::AcqRel) {
                        *ctx.opened_tab_id.lock().expect("lock poisoned") = Some(tab_id);
                        (ctx.notify)(AuthProgress::Browser { target, url });
                    } else if *ctx.opened_tab_id.lock().expect("lock poisoned") != Some(tab_id) {
                        close_browser_tab(tab_id).await;
                    }
                }
                Some(AuthHandoff::Unavailable { .. }) => {
                    if !ctx.guided.load(Ordering::Acquire) {
                        ctx.cli_fallback.cancel();
                    }
                }
                Some(AuthHandoff::Url { url }) => {
                    if !ctx.guided.swap(true, Ordering::AcqRel) {
                        (ctx.notify)(AuthProgress::Url { url });
                    }
                }
                None => {}
            }
        });
    } else if let Some(output_buf) = ctx.output_buf.clone() {
        // Wait briefly in case a Device Code arrives on the next line/chunk.
        let ctx = ctx.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = ctx.cancel.cancelled() => return,
                _ = tokio::time::sleep(DEVICE_CODE_GRACE) => {}
            }
            if ctx.guided.load(Ordering::Acquire) {
                return;
            }
            let latest = output_buf.lock().expect("lock poisoned").clone();
            if let Some((dc_url, code)) = extract_device_code(&latest) {
                if !ctx.guided.swap(true, Ordering::AcqRel) {
                    (ctx.notify)(AuthProgress::DeviceCode { url: dc_url, code });
                }
            } else if !ctx.guided.swap(true, Ordering::AcqRel) {
                (ctx.notify)(AuthProgress::Url { url });
            }
        });
    } else if !ctx.guided.swap(true, Ordering::AcqRel) {
        (ctx.notify)(AuthProgress::Url { url });
    }
}

fn inspect_pipe_output(text: &str, ctx: &UrlDispatchCtx) {
    if ctx.guided.load(Ordering::Acquire) {
        return;
    }
    if let Some((url, code)) = extract_device_code(text) {
        if !ctx.guided.swap(true, Ordering::AcqRel) {
            (ctx.notify)(AuthProgress::DeviceCode { url, code });
        }
        return;
    }
    if let Some(url) = extract_auth_url(text) {
        dispatch_captured_url(url, ctx);
    }
}

fn spawn_pipe_watcher<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    mut reader: R,
    output_buf: Arc<Mutex<String>>,
    ctx: UrlDispatchCtx,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut chunk = [0u8; 2048];
        while let Ok(n) = reader.read(&mut chunk).await {
            if n == 0 {
                let final_buf = output_buf.lock().expect("lock poisoned").clone();
                inspect_pipe_output(&final_buf, &ctx);
                break;
            }
            let snapshot = {
                let mut buf = output_buf.lock().expect("lock poisoned");
                if buf.len() < 16 * 1024 {
                    buf.push_str(&String::from_utf8_lossy(&chunk[..n]));
                }
                buf.clone()
            };
            if let Some(end) = snapshot.rfind('\n') {
                inspect_pipe_output(&snapshot[..end], &ctx);
            }
        }
    })
}

fn spawn_url_file_watcher(
    url_file: std::path::PathBuf,
    ctx: UrlDispatchCtx,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = ctx.cancel.cancelled() => return,
                _ = tokio::time::sleep(URL_FILE_POLL_INTERVAL) => {}
            }
            if ctx.guided.load(Ordering::Acquire) || ctx.url_handled.load(Ordering::Acquire) {
                return;
            }
            if let Ok(content) = std::fs::read_to_string(&url_file)
                && let Some(end) = content.rfind('\n')
                && let Some(line) = content[..end].lines().map(str::trim).find(|line| {
                    (line.starts_with("https://") || line.starts_with("http://"))
                        && !is_localhost_url_host(line)
                })
            {
                dispatch_captured_url(line.to_string(), &ctx);
                return;
            }
        }
    })
}

fn spawn_tab_watcher(
    before_tabs: HashSet<i64>,
    ctx: UrlDispatchCtx,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let deadline = tokio::time::Instant::now() + TAB_POLL_TIMEOUT;
        while tokio::time::Instant::now() < deadline {
            tokio::select! {
                _ = ctx.cancel.cancelled() => return,
                _ = tokio::time::sleep(TAB_POLL_INTERVAL) => {}
            }
            if ctx.guided.load(Ordering::Acquire) || ctx.url_handled.load(Ordering::Acquire) {
                return;
            }
            if let Some(tabs) = list_browser_tabs().await
                && !ctx.url_handled.load(Ordering::Acquire)
                && let Some(tab) = tabs.into_iter().find(|tab| {
                    !before_tabs.contains(&tab.id)
                        && (tab.url.starts_with("http://") || tab.url.starts_with("https://"))
                })
            {
                if !ctx.guided.swap(true, Ordering::AcqRel) {
                    *ctx.opened_tab_id.lock().expect("lock poisoned") = Some(tab.id);
                    (ctx.notify)(AuthProgress::Browser {
                        target: format!("browser:{}", tab.id),
                        url: tab.url,
                    });
                }
                return;
            }
        }
    })
}

/// Shared watcher lifecycle for remote authorization runs (ACP `Authenticate`,
/// ACP `Terminal`, and generic CLI auth).
pub struct AuthWatchers {
    allow_browser: bool,
    guided: Arc<AtomicBool>,
    opened_tab_id: Arc<Mutex<Option<i64>>>,
    cli_fallback: CancellationToken,
    watcher_cancel: CancellationToken,
    dispatch_ctx: UrlDispatchCtx,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl AuthWatchers {
    pub fn new(
        before_tabs: Option<HashSet<i64>>,
        interceptor: Option<&BrowserInterceptor>,
        output_buf: Option<Arc<Mutex<String>>>,
        cancel: &CancellationToken,
        notify: AuthProgressNotifier,
    ) -> Self {
        let allow_browser = before_tabs.is_some();
        let guided = Arc::new(AtomicBool::new(false));
        let url_handled = Arc::new(AtomicBool::new(false));
        let opened_tab_id = Arc::new(Mutex::new(None));
        let cli_fallback = CancellationToken::new();
        let watcher_cancel = cancel.child_token();
        let dispatch_ctx = UrlDispatchCtx {
            allow_browser,
            cancel: watcher_cancel.clone(),
            cli_fallback: cli_fallback.clone(),
            guided: guided.clone(),
            url_handled,
            opened_tab_id: opened_tab_id.clone(),
            output_buf,
            notify,
        };

        let mut tasks = Vec::new();
        if let Some(interceptor) = interceptor {
            tasks.push(spawn_url_file_watcher(
                interceptor.url_file().to_path_buf(),
                dispatch_ctx.clone(),
            ));
        }
        if let Some(before_tabs) = before_tabs {
            tasks.push(spawn_tab_watcher(before_tabs, dispatch_ctx.clone()));
        }

        Self {
            allow_browser,
            guided,
            opened_tab_id,
            cli_fallback,
            watcher_cancel,
            dispatch_ctx,
            tasks,
        }
    }

    pub fn watch_pipe<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
        &mut self,
        reader: R,
        output_buf: Arc<Mutex<String>>,
    ) {
        self.tasks.push(spawn_pipe_watcher(
            reader,
            output_buf,
            self.dispatch_ctx.clone(),
        ));
    }

    pub async fn wait_cli_fallback(&self) {
        let no_browser_timer = async {
            if self.allow_browser {
                std::future::pending::<()>().await;
            }
            tokio::time::sleep(NO_BROWSER_DEVICE_CODE_WAIT).await;
            if self.guided.load(Ordering::Acquire) {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            _ = self.cli_fallback.cancelled() => {}
            _ = no_browser_timer => {}
        }
    }

    pub async fn cleanup(self) {
        self.watcher_cancel.cancel();
        for task in self.tasks {
            task.abort();
        }
        let tab_id = self.opened_tab_id.lock().expect("lock poisoned").take();
        if let Some(tab_id) = tab_id {
            close_browser_tab(tab_id).await;
        }
    }
}

/// Runs an authorization CLI command with `BrowserInterceptor`, pipe/URL/tab
/// watchers, process-group cleanup, cancellation, and timeout handling.
pub async fn run_auth_process(
    program: &str,
    args: &[String],
    env: &[(String, String)],
    cwd: Option<&str>,
    before_tabs: Option<HashSet<i64>>,
    cancel: CancellationToken,
    notify: AuthProgressNotifier,
) -> CommandRunOutcome {
    let interceptor = BrowserInterceptor::create();
    let (resolved_program, spawn_args) = provision::resolve_program_for_spawn(program, args);
    let mut command = tokio::process::Command::new(&resolved_program);
    command
        .args(&spawn_args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    prepare_process_group(&mut command);
    let mut effective_env = env.to_vec();
    if !effective_env
        .iter()
        .any(|(key, _)| key.eq_ignore_ascii_case("PATH"))
        && let Ok(joined) = std::env::join_paths(provision::user_path_entries())
    {
        effective_env.push(("PATH".to_string(), joined.to_string_lossy().into_owned()));
    }
    for (key, value) in &effective_env {
        command.env(key, value);
    }
    if let Some(ref interceptor) = interceptor {
        interceptor.apply(&mut command, &effective_env);
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            return CommandRunOutcome::Failed(format!("Failed to start auth command: {err}"));
        }
    };
    let mut tree_guard = ProcessTreeGuard::for_child(&child);

    let output_buf = Arc::new(Mutex::new(String::new()));
    let mut watchers = AuthWatchers::new(
        before_tabs,
        interceptor.as_ref(),
        Some(output_buf.clone()),
        &cancel,
        notify,
    );
    if let Some(stdout) = child.stdout.take() {
        watchers.watch_pipe(stdout, output_buf.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        watchers.watch_pipe(stderr, output_buf.clone());
    }

    let outcome = tokio::select! {
        _ = cancel.cancelled() => {
            tree_guard.terminate();
            let _ = child.kill().await;
            CommandRunOutcome::Cancelled
        }
        _ = watchers.wait_cli_fallback() => {
            tree_guard.terminate();
            let _ = child.kill().await;
            CommandRunOutcome::CliFallback
        }
        result = tokio::time::timeout(REMOTE_AUTH_TIMEOUT, child.wait()) => match result {
            Ok(Ok(status)) if status.success() => CommandRunOutcome::Succeeded,
            Ok(Ok(status)) => {
                let error = output_buf
                    .lock()
                    .expect("lock poisoned")
                    .lines()
                    .rev()
                    .map(str::trim)
                    .find(|line| !line.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("Auth command exited with status {status}"));
                CommandRunOutcome::Failed(error)
            }
            Ok(Err(err)) => CommandRunOutcome::Failed(err.to_string()),
            Err(_) => {
                tree_guard.terminate();
                let _ = child.kill().await;
                CommandRunOutcome::Failed("Authorization timed out".to_string())
            }
        }
    };

    tree_guard.terminate();
    watchers.cleanup().await;
    drop(interceptor);
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_command_args() {
        assert!(validate_auth_command(&[], None).is_err());
        assert!(validate_auth_command(&["".into()], None).is_err());
        assert!(validate_auth_command(&["gh".into(), "a\0b".into()], None).is_err());
        assert!(
            validate_auth_command(&["gh".into(), "auth".into()], Some("relative/path")).is_err()
        );
        assert!(
            validate_auth_command(&["gh".into(), "auth".into(), "refresh".into()], None).is_ok()
        );
    }

    #[test]
    fn formats_shell_command_safely() {
        assert_eq!(
            format_shell_command(&[
                "gh".into(),
                "auth".into(),
                "refresh".into(),
                "-s".into(),
                "workflow".into()
            ]),
            "gh auth refresh -s workflow"
        );
        assert_eq!(
            format_shell_command(&["cmd".into(), "hello world".into()]),
            "cmd 'hello world'"
        );
    }
}
