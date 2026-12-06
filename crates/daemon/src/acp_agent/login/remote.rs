//! Remote login orchestration (`RemoteLoginManager`): intercepts login URLs
//! from CLI output and browser-opener shims, routes host-localhost OAuth flows
//! through `browser4agent` live-screen (closing the tab on exit) and non-local
//! flows directly to the mobile app, and restarts the agent runtime on success.

use std::{
    collections::{HashMap, HashSet},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};

use agent_client_protocol::{
    AcpAgent, Agent, Client, ConnectionTo,
    schema::{
        ProtocolVersion,
        v1::{
            AuthMethod, AuthenticateRequest, ClientCapabilities as AcpClientCapabilities,
            Implementation, InitializeRequest, Meta,
        },
    },
};
use anyhow::{Context, Result};
use serde::Serialize;
use tokio::io::AsyncReadExt;
use tokio_util::sync::CancellationToken;

use super::command::{
    LoginCommand, api_key_auth_meta, fallback_cli_login, find_auth_method, is_env_override,
    needs_api_key, resolve_terminal_login, split_prepared_command,
};
use crate::{
    acp_agent::{AgentSessionManager, catalog, prepare_agent_command, provision},
    screen_capture::{close_browser_tab, list_browser_tabs, open_browser_tab},
};

const BROWSER_INTERCEPTOR_ENV: &str = "AGENTDECK_BROWSER_INTERCEPTOR";
const LOGIN_URL_FILE_ENV: &str = "AGENTDECK_LOGIN_URL_FILE";

/// Runs in place of the daemon when `agentdeckd` is invoked via `BROWSER` by a
/// login subprocess on Windows: records any `http://` / `https://` argument to
/// `AGENTDECK_LOGIN_URL_FILE` and returns an exit code immediately.
pub fn maybe_run_browser_interceptor() -> Option<i32> {
    if std::env::var_os(BROWSER_INTERCEPTOR_ENV).as_deref() != Some(std::ffi::OsStr::new("1")) {
        return None;
    }
    let url_file = std::env::var_os(LOGIN_URL_FILE_ENV).map(std::path::PathBuf::from);
    let args: Vec<String> = std::env::args().skip(1).collect();
    capture_browser_interceptor_urls(&args, url_file.as_deref());
    Some(0)
}

fn capture_browser_interceptor_urls(args: &[String], url_file: Option<&std::path::Path>) {
    use std::io::Write;
    for arg in args {
        let trimmed = arg.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            if let Some(path) = url_file
                && let Ok(mut file) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(path)
            {
                let _ = writeln!(file, "{trimmed}");
            }
            eprintln!("\n{trimmed}");
        }
    }
}

const REMOTE_LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const TAB_POLL_INTERVAL: Duration = Duration::from_millis(500);
const TAB_POLL_TIMEOUT: Duration = Duration::from_secs(20);
const URL_FILE_POLL_INTERVAL: Duration = Duration::from_millis(150);
const NO_BROWSER_DEVICE_CODE_WAIT: Duration = Duration::from_secs(5);
const DEVICE_CODE_GRACE: Duration = Duration::from_millis(300);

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
    Url {
        agent: String,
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
            command: format!("agentdeckd agent login {agent}"),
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
/// via Device Code / direct URL (phone browser), `browser4agent` live-screen,
/// or fall back to `agentdeckd agent login <agent>`.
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
                self.spawn(agent, move |agent, token| async move {
                    run_remote_authenticate(
                        sessions,
                        &agent,
                        command,
                        &method,
                        before_tabs,
                        token,
                        notify,
                    )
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

fn spawn_tab_watcher(
    agent: &str,
    before_tabs: HashSet<i64>,
    cancel: CancellationToken,
    guided: Arc<std::sync::atomic::AtomicBool>,
    url_handled: Arc<std::sync::atomic::AtomicBool>,
    opened_tab_id: Arc<Mutex<Option<i64>>>,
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
            if guided.load(std::sync::atomic::Ordering::Acquire)
                || url_handled.load(std::sync::atomic::Ordering::Acquire)
            {
                return;
            }
            if let Some(tabs) = list_browser_tabs().await
                && !url_handled.load(std::sync::atomic::Ordering::Acquire)
                && let Some(tab) = tabs.into_iter().find(|tab| {
                    !before_tabs.contains(&tab.id)
                        && (tab.url.starts_with("http://") || tab.url.starts_with("https://"))
                })
            {
                if !guided.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    *opened_tab_id.lock().expect("lock poisoned") = Some(tab.id);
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

#[derive(Clone)]
struct UrlDispatchCtx {
    agent: String,
    allow_browser: bool,
    cancel: CancellationToken,
    cli_fallback: CancellationToken,
    guided: Arc<std::sync::atomic::AtomicBool>,
    url_handled: Arc<std::sync::atomic::AtomicBool>,
    opened_tab_id: Arc<Mutex<Option<i64>>>,
    output_buf: Option<Arc<Mutex<String>>>,
    notify: LoginNotifier,
}

fn dispatch_captured_url(url: String, ctx: &UrlDispatchCtx) {
    if ctx.guided.load(std::sync::atomic::Ordering::Acquire) {
        return;
    }
    if ctx
        .url_handled
        .swap(true, std::sync::atomic::Ordering::AcqRel)
    {
        return;
    }
    let needs_localhost = url_needs_host_localhost(&url);
    tracing::debug!(
        "Captured login URL for {} (localhost_callback={}, allow_browser={}): {}",
        ctx.agent,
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
            let tab_id = tokio::select! {
                _ = ctx.cancel.cancelled() => return,
                id = open_browser_tab(&url) => id,
            };
            match tab_id {
                Some(tab_id) => {
                    if !ctx.guided.swap(true, std::sync::atomic::Ordering::AcqRel) {
                        *ctx.opened_tab_id.lock().expect("lock poisoned") = Some(tab_id);
                        (ctx.notify)(LoginStateUpdate::Browser {
                            agent: ctx.agent,
                            target: format!("browser:{tab_id}"),
                            url,
                        });
                    } else {
                        let already_tracked =
                            *ctx.opened_tab_id.lock().expect("lock poisoned") == Some(tab_id);
                        if !already_tracked {
                            close_browser_tab(tab_id).await;
                        }
                    }
                }
                None => {
                    if !ctx.guided.load(std::sync::atomic::Ordering::Acquire) {
                        ctx.cli_fallback.cancel();
                    }
                }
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
            if ctx.guided.load(std::sync::atomic::Ordering::Acquire) {
                return;
            }
            let latest = output_buf.lock().expect("lock poisoned").clone();
            if let Some((dc_url, code)) = extract_device_code(&latest) {
                if !ctx.guided.swap(true, std::sync::atomic::Ordering::AcqRel) {
                    (ctx.notify)(LoginStateUpdate::DeviceCode {
                        agent: ctx.agent,
                        url: dc_url,
                        code,
                    });
                }
            } else if !ctx.guided.swap(true, std::sync::atomic::Ordering::AcqRel) {
                (ctx.notify)(LoginStateUpdate::Url {
                    agent: ctx.agent,
                    url,
                });
            }
        });
    } else if !ctx.guided.swap(true, std::sync::atomic::Ordering::AcqRel) {
        (ctx.notify)(LoginStateUpdate::Url {
            agent: ctx.agent.clone(),
            url,
        });
    }
}

fn inspect_pipe_output(text: &str, ctx: &UrlDispatchCtx) {
    if ctx.guided.load(std::sync::atomic::Ordering::Acquire) {
        return;
    }
    if let Some((url, code)) = extract_device_code(text) {
        if !ctx.guided.swap(true, std::sync::atomic::Ordering::AcqRel) {
            (ctx.notify)(LoginStateUpdate::DeviceCode {
                agent: ctx.agent.clone(),
                url,
                code,
            });
        }
        return;
    }
    if let Some(url) = extract_login_url(text) {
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
            // Only parse complete newline-terminated lines while streaming so
            // long URLs split across chunks are not truncated.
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
            if ctx.guided.load(std::sync::atomic::Ordering::Acquire)
                || ctx.url_handled.load(std::sync::atomic::Ordering::Acquire)
            {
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

/// Shared watcher lifecycle for remote login runs (`Authenticate` and
/// `Terminal`).
struct LoginWatchers {
    allow_browser: bool,
    guided: Arc<std::sync::atomic::AtomicBool>,
    opened_tab_id: Arc<Mutex<Option<i64>>>,
    cli_fallback: CancellationToken,
    watcher_cancel: CancellationToken,
    dispatch_ctx: UrlDispatchCtx,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl LoginWatchers {
    fn new(
        agent: &str,
        before_tabs: Option<HashSet<i64>>,
        interceptor: Option<&BrowserInterceptor>,
        output_buf: Option<Arc<Mutex<String>>>,
        cancel: &CancellationToken,
        notify: LoginNotifier,
    ) -> Self {
        let allow_browser = before_tabs.is_some();
        let guided = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let url_handled = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let opened_tab_id = Arc::new(Mutex::new(None));
        let cli_fallback = CancellationToken::new();
        let watcher_cancel = cancel.child_token();
        let dispatch_ctx = UrlDispatchCtx {
            agent: agent.to_string(),
            allow_browser,
            cancel: watcher_cancel.clone(),
            cli_fallback: cli_fallback.clone(),
            guided: guided.clone(),
            url_handled: url_handled.clone(),
            opened_tab_id: opened_tab_id.clone(),
            output_buf,
            notify: notify.clone(),
        };

        let mut tasks = Vec::new();
        if let Some(interceptor) = interceptor {
            tasks.push(spawn_url_file_watcher(
                interceptor.url_file.clone(),
                dispatch_ctx.clone(),
            ));
        }
        if let Some(before_tabs) = before_tabs {
            tasks.push(spawn_tab_watcher(
                agent,
                before_tabs,
                watcher_cancel.clone(),
                guided.clone(),
                url_handled,
                opened_tab_id.clone(),
                notify,
            ));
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

    fn watch_pipe<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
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

    async fn wait_cli_fallback(&self) {
        let no_browser_timer = async {
            if self.allow_browser {
                std::future::pending::<()>().await;
            }
            tokio::time::sleep(NO_BROWSER_DEVICE_CODE_WAIT).await;
            if self.guided.load(std::sync::atomic::Ordering::Acquire) {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            _ = self.cli_fallback.cancelled() => {}
            _ = no_browser_timer => {}
        }
    }

    async fn cleanup(self) {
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

/// Temporary `BROWSER` and `PATH` shims (`open` / `xdg-open`) that capture any
/// URL a login process tries to launch in the system default browser into a
/// file (and stderr) instead of popping a window on the host desktop.
struct BrowserInterceptor {
    dir: std::path::PathBuf,
    browser_bin: std::path::PathBuf,
    url_file: std::path::PathBuf,
}

impl BrowserInterceptor {
    fn create() -> Option<Self> {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let id = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "agentdeck-login-browser-{}-{id}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).ok()?;
        let url_file = dir.join("urls.txt");

        #[cfg(unix)]
        let browser_bin = {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
            let script = "#!/bin/sh\nfor arg in \"$@\"; do\n  case \"$arg\" in\n    http://*|https://*)\n      [ -n \"$AGENTDECK_LOGIN_URL_FILE\" ] && printf '%s\\n' \"$arg\" >> \"$AGENTDECK_LOGIN_URL_FILE\"\n      printf '\\n%s\\n' \"$arg\" >&2\n      ;;\n  esac\ndone\nexit 0\n";
            let bin = dir.join("browser");
            std::fs::write(&bin, script).ok()?;
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).ok()?;
            for alias in ["open", "xdg-open"] {
                let path = dir.join(alias);
                let _ = std::fs::write(&path, script);
                let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755));
            }
            bin
        };

        // On Windows, Node.js rejects spawning `.cmd`/`.bat` via `BROWSER`
        // without a shell (`EINVAL`) and `cmd.exe` splits URLs on `&`. Reuse
        // the `agentdeckd.exe` binary itself, gated by
        // `BROWSER_INTERCEPTOR_ENV`.
        #[cfg(windows)]
        let browser_bin = std::env::current_exe().ok()?;

        Some(Self {
            dir,
            browser_bin,
            url_file,
        })
    }

    fn joined_path(&self, base_path: Option<&std::ffi::OsStr>) -> Option<std::ffi::OsString> {
        let mut paths = vec![self.dir.clone()];
        if let Some(existing) = base_path {
            paths.extend(std::env::split_paths(existing));
        } else if let Some(existing) = std::env::var_os("PATH") {
            paths.extend(std::env::split_paths(&existing));
        }
        std::env::join_paths(paths).ok()
    }

    fn apply(&self, command: &mut tokio::process::Command, env: &[(String, String)]) {
        let custom_path = env
            .iter()
            .rev()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .map(|(_, v)| std::ffi::OsStr::new(v.as_str()));
        command.env("BROWSER", &self.browser_bin);
        command.env(LOGIN_URL_FILE_ENV, &self.url_file);
        #[cfg(windows)]
        command.env(BROWSER_INTERCEPTOR_ENV, "1");
        if let Some(joined) = self.joined_path(custom_path) {
            command.env("PATH", joined);
        }
    }

    /// Injects `BROWSER`, `AGENTDECK_LOGIN_URL_FILE`, and a prepended `PATH`
    /// into leading `NAME=value` overrides understood by `AcpAgent::from_args`.
    fn apply_to_acp_args(&self, command: &[String]) -> Vec<String> {
        let mut out = Vec::with_capacity(command.len() + 4);
        let mut idx = 0;
        let mut custom_path: Option<String> = None;
        while idx < command.len() && is_env_override(&command[idx]) {
            let (k, v) = command[idx].split_once('=').expect("env override has =");
            if k.eq_ignore_ascii_case("PATH") {
                custom_path = Some(v.to_string());
            } else if !k.eq_ignore_ascii_case("BROWSER")
                && !k.eq_ignore_ascii_case(LOGIN_URL_FILE_ENV)
                && !k.eq_ignore_ascii_case(BROWSER_INTERCEPTOR_ENV)
            {
                out.push(command[idx].clone());
            }
            idx += 1;
        }
        out.push(format!("BROWSER={}", self.browser_bin.display()));
        out.push(format!("{LOGIN_URL_FILE_ENV}={}", self.url_file.display()));
        #[cfg(windows)]
        out.push(format!("{BROWSER_INTERCEPTOR_ENV}=1"));
        if let Some(joined) = self.joined_path(custom_path.as_deref().map(std::ffi::OsStr::new))
            && let Some(path_str) = joined.to_str()
        {
            out.push(format!("PATH={path_str}"));
        }
        out.extend_from_slice(&command[idx..]);
        out
    }
}

impl Drop for BrowserInterceptor {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn run_remote_authenticate(
    sessions: Arc<AgentSessionManager>,
    agent: &str,
    command: Vec<String>,
    method_id: &str,
    before_tabs: Option<HashSet<i64>>,
    cancel: CancellationToken,
    notify: LoginNotifier,
) {
    let interceptor = BrowserInterceptor::create();
    let launch_args = interceptor
        .as_ref()
        .map(|i| i.apply_to_acp_args(&command))
        .unwrap_or(command);
    let acp_agent = match AcpAgent::from_args(launch_args) {
        Ok(acp_agent) => acp_agent,
        Err(err) => {
            notify(LoginStateUpdate::Failed {
                agent: agent.to_string(),
                error: format!("Failed to configure ACP agent for login: {err}"),
            });
            return;
        }
    };

    let watchers = LoginWatchers::new(
        agent,
        before_tabs,
        interceptor.as_ref(),
        None,
        &cancel,
        notify.clone(),
    );

    let method = method_id.to_string();
    let authenticate_fut = Client.builder().name("agentdeck-login").connect_with(
        acp_agent,
        move |connection: ConnectionTo<Agent>| async move {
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
            connection.send_request(request).block_task().await?;
            connection
                .send_request_to(Agent, AuthenticateRequest::new(method))
                .block_task()
                .await?;
            Ok(())
        },
    );

    let outcome = tokio::select! {
        _ = cancel.cancelled() => LoginStateUpdate::Cancelled { agent: agent.to_string() },
        _ = watchers.wait_cli_fallback() => LoginStateUpdate::cli(agent),
        result = tokio::time::timeout(REMOTE_LOGIN_TIMEOUT, authenticate_fut) => match result {
            Ok(Ok(())) => {
                sessions.restart_runtime(agent).await;
                LoginStateUpdate::Succeeded { agent: agent.to_string() }
            }
            Ok(Err(err)) => LoginStateUpdate::Failed { agent: agent.to_string(), error: err.to_string() },
            Err(_) => LoginStateUpdate::Failed { agent: agent.to_string(), error: "Login timed out".to_string() },
        }
    };

    watchers.cleanup().await;
    drop(interceptor);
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
    let interceptor = BrowserInterceptor::create();
    let (program, spawn_args) = provision::resolve_program_for_spawn(&cmd.program, &cmd.args);
    let mut command = tokio::process::Command::new(&program);
    command
        .args(&spawn_args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in &cmd.env {
        command.env(key, value);
    }
    if let Some(ref interceptor) = interceptor {
        interceptor.apply(&mut command, &cmd.env);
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

    let output_buf = Arc::new(Mutex::new(String::new()));
    let mut watchers = LoginWatchers::new(
        agent,
        before_tabs,
        interceptor.as_ref(),
        Some(output_buf.clone()),
        &cancel,
        notify.clone(),
    );
    if let Some(stdout) = child.stdout.take() {
        watchers.watch_pipe(stdout, output_buf.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        watchers.watch_pipe(stderr, output_buf.clone());
    }

    let outcome = tokio::select! {
        _ = cancel.cancelled() => {
            kill_process_tree(&mut child).await;
            LoginStateUpdate::Cancelled { agent: agent.to_string() }
        }
        _ = watchers.wait_cli_fallback() => {
            kill_process_tree(&mut child).await;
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
                kill_process_tree(&mut child).await;
                LoginStateUpdate::Failed { agent: agent.to_string(), error: "Login timed out".to_string() }
            }
        }
    };

    watchers.cleanup().await;
    drop(interceptor);
    notify(outcome);
}

/// Terminates a login child process along with any descendants (e.g. `node`
/// spawned under `cmd /D /C npx.cmd` on Windows).
async fn kill_process_tree(child: &mut tokio::process::Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let _ = tokio::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
    let _ = child.kill().await;
}

/// Strips ANSI CSI (`\x1b[...m`) and OSC (`\x1b]...BEL/ST`) escape sequences so
/// URLs and device codes printed with terminal styling parse cleanly.
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' || (c == '\x1b' && chars.peek() == Some(&'\\')) {
                            if c == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn is_localhost_url_host(url: &str) -> bool {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or("");
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    host.eq_ignore_ascii_case("localhost")
        || host.starts_with("localhost:")
        || host == "127.0.0.1"
        || host.starts_with("127.0.0.1:")
        || host == "[::1]"
        || host.starts_with("[::1]:")
}

fn percent_decode_ascii(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            )
        {
            out.push(((hi << 4) | lo) as u8);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Whether `url` relies on a localhost callback on the host machine (e.g.
/// `redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback`), so it must be
/// opened in the host browser (`browser4agent`) rather than the phone browser.
fn url_needs_host_localhost(url: &str) -> bool {
    let decoded = percent_decode_ascii(url).to_ascii_lowercase();
    decoded.contains("://localhost")
        || decoded.contains("://127.0.0.1")
        || decoded.contains("://[::1]")
}

/// Extracts the first non-localhost HTTP(S) login URL from CLI output.
fn extract_login_url(text: &str) -> Option<String> {
    let clean = strip_ansi(text);
    clean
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
                && !is_localhost_url_host(token)
        })
        .map(str::to_string)
}

/// Extracts a non-localhost Device Code verification `(url, code)` pair from
/// CLI output (e.g. `https://github.com/login/device` + `ABCD-1234`), so the
/// user can complete login directly in their phone's browser.
fn extract_device_code(text: &str) -> Option<(String, String)> {
    let clean = strip_ansi(text);
    let url = extract_login_url(&clean)?;
    if url_needs_host_localhost(&url) {
        return None;
    }

    let code = clean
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

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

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
    fn extracts_login_url_and_classifies_localhost_callbacks() {
        let claude = "\x1b[36mhttps://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback\x1b[0m";
        let url = extract_login_url(claude).unwrap();
        assert_eq!(
            url,
            "https://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback"
        );
        assert!(url_needs_host_localhost(&url));

        let cursor = "Open https://cursor.com/loginDeepControl?challenge=xyz to sign in.";
        let cursor_url = extract_login_url(cursor).unwrap();
        assert_eq!(
            cursor_url,
            "https://cursor.com/loginDeepControl?challenge=xyz"
        );
        assert!(!url_needs_host_localhost(&cursor_url));

        let bare_local = "Callback listening on http://127.0.0.1:8080/callback";
        assert_eq!(extract_login_url(bare_local), None);
    }

    #[test]
    fn browser_interceptor_injects_acp_args_and_captures_url_to_file() {
        let interceptor = BrowserInterceptor::create().unwrap();
        let raw = vec![
            "FOO=bar".to_string(),
            "PATH=/usr/bin:/bin".to_string(),
            "/managed/codex-acp".to_string(),
            "--flag".to_string(),
        ];
        let args = interceptor.apply_to_acp_args(&raw);
        assert_eq!(args[0], "FOO=bar");
        assert!(args.iter().any(|arg| arg.starts_with("BROWSER=")));
        assert!(
            args.iter()
                .any(|arg| arg.starts_with(&format!("{LOGIN_URL_FILE_ENV}=")))
        );
        #[cfg(windows)]
        assert!(
            args.iter()
                .any(|arg| arg == &format!("{BROWSER_INTERCEPTOR_ENV}=1"))
        );
        let path_arg = args.iter().find(|arg| arg.starts_with("PATH=")).unwrap();
        assert!(path_arg.starts_with(&format!("PATH={}", interceptor.dir.display())));
        assert!(path_arg.ends_with("/usr/bin:/bin"));
        assert_eq!(&args[args.len() - 2..], &["/managed/codex-acp", "--flag"]);
        assert!(AcpAgent::from_args(args).is_ok());

        let query_url =
            "https://copilot.tencent.com/login?platform=CLI&state=658ecd29&version=2.189.0";
        capture_browser_interceptor_urls(
            &["--new-window".to_string(), query_url.to_string()],
            Some(&interceptor.url_file),
        );
        let captured = std::fs::read_to_string(&interceptor.url_file).unwrap();
        assert_eq!(captured.trim(), query_url);

        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&interceptor.url_file);
            let status = Command::new(interceptor.dir.join("open"))
                .arg("https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback")
                .env(LOGIN_URL_FILE_ENV, &interceptor.url_file)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .unwrap();
            assert!(status.success());
            let captured = std::fs::read_to_string(&interceptor.url_file).unwrap();
            assert_eq!(
                extract_login_url(&captured).as_deref(),
                Some(
                    "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback"
                )
            );
        }
    }
}
