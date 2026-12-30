//! `agentdeckd agent login <agent>` / `logout <agent>` / `open <agent>` and
//! ACP remote login helpers (driven by
//! `crate::remote_auth::RemoteAuthManager`).

mod command;
mod remote;

use std::{
    io::{self, IsTerminal, Write},
    process::{Command, Stdio},
};

use agent_client_protocol::{
    Agent, Client,
    schema::ProtocolVersion,
    v1::{
        ConnectionTo,
        schema::{
            AuthMethod, AuthenticateRequest, ClientCapabilities as AcpClientCapabilities,
            Implementation, InitializeRequest, LogoutRequest, Meta,
        },
    },
};
use anyhow::{Context, Result};
pub(crate) use remote::{AgentLoginPlan, prepare_agent_login, run_agent_login};

use self::command::{
    LoginCommand, api_key_auth_meta, auth_method_id, auth_method_ids, auth_method_label,
    derive_terminal_logout, fallback_cli_login, fallback_cli_logout, find_auth_method,
    needs_api_key, resolve_open_command, resolve_terminal_login, split_prepared_command,
};
use super::{catalog, prepare_agent_command, process::ManagedAcpAgent, provision};
use crate::ui;

enum ProbeOutcome {
    /// Authenticate inside the already-connected ACP session (`authenticate`).
    Authenticated,
    /// Run a separate interactive command in the foreground terminal.
    RunTerminal(LoginCommand),
    /// No `authMethods` were advertised; try stripping ACP flags as a fallback.
    Fallback,
}

pub(super) fn pi_needs_login() -> bool {
    let pi_dir = dirs::home_dir().map(|h| h.join(".pi").join("agent"));
    if let Some(dir) = pi_dir {
        if dir.join("models.json").is_file() {
            return false;
        }
        if let Ok(raw) = std::fs::read_to_string(dir.join("auth.json"))
            && let Ok(serde_json::Value::Object(map)) = serde_json::from_str(&raw)
            && !map.is_empty()
        {
            return false;
        }
    }
    !std::env::vars().any(|(k, v)| k.ends_with("_API_KEY") && !v.trim().is_empty())
}

pub(super) async fn opencode_needs_login() -> bool {
    let Ok(Ok(prepared)) = tokio::task::spawn_blocking(|| {
        prepare_agent_command(catalog::agent_candidate("opencode")?, None, &|| {})
    })
    .await
    else {
        return false;
    };
    let Ok(mut p) = split_prepared_command(&prepared.command) else {
        return false;
    };
    let _managed = prepared.managed;
    p.prefix_args.extend(["auth".into(), "list".into()]);
    let (program, args) = provision::resolve_program_for_spawn(&p.program, &p.prefix_args);
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args).envs(p.env).stdin(Stdio::null());
    matches!(
        tokio::time::timeout(std::time::Duration::from_secs(10), cmd.output()).await,
        Ok(Ok(out)) if out.status.success()
            && String::from_utf8_lossy(&out.stdout).contains("No authenticated integrations")
    )
}

/// Sign into `agent` interactively in the current terminal.
pub async fn login_agent(agent: &str, method: Option<&str>) -> Result<()> {
    if agent == "free" {
        println!("The built-in `free` agent does not require signing in.");
        return Ok(());
    }

    catalog::refresh_registry();
    let agent_id = agent.to_string();
    let launch = tokio::task::spawn_blocking(move || {
        prepare_agent_command(catalog::agent_candidate(&agent_id)?, None, &|| {
            println!("Installing {agent_id}...");
        })
    })
    .await
    .context("agent preparation task failed")??;
    let command = launch.command;
    let _managed = launch.managed;

    let prepared = split_prepared_command(&command)?;
    let launch_line = prepared.line();
    let acp_agent = ManagedAcpAgent::from_args(command)?;

    let method_owned = method.map(str::to_string);
    let prepared_for_probe = prepared.clone();
    let agent_name = agent.to_string();

    let outcome = Client
        .v1()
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

            let selected =
                select_auth_method(&agent_name, &response.auth_methods, method_owned.as_deref())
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
        .with_context(|| format!("failed to connect to ACP agent for login ({launch_line})"))?;

    let result = match outcome {
        ProbeOutcome::Authenticated => {
            println!("Signed in to {agent}.");
            Ok(())
        }
        ProbeOutcome::RunTerminal(cmd) => run_foreground("login", agent, &cmd),
        ProbeOutcome::Fallback => {
            if let Some(cmd) = fallback_cli_login(agent, &prepared) {
                run_foreground("login", agent, &cmd)
            } else {
                anyhow::bail!(
                    "{agent} did not advertise any login method. Please sign in using its own CLI \
                     or app."
                );
            }
        }
    };
    if result.is_ok() {
        print_restart_hint();
    }
    result
}

/// A CLI sign-in runs outside the daemon, whose running agent process keeps
/// the previous credentials until it restarts.
fn print_restart_hint() {
    if crate::daemon::InstanceLock::check_running()
        .ok()
        .flatten()
        .is_some()
    {
        ui::note("Run `agentdeckd restart` so the running daemon picks up the new sign-in.");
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
    let launch = tokio::task::spawn_blocking(move || {
        prepare_agent_command(catalog::agent_candidate(&agent_id)?, None, &|| {
            println!("Installing {agent_id}...");
        })
    })
    .await
    .context("agent preparation task failed")??;
    let command = launch.command;
    let _managed = launch.managed;

    let prepared = split_prepared_command(&command)?;
    let launch_line = prepared.line();
    let acp_agent = ManagedAcpAgent::from_args(command)?;
    let prepared_for_probe = prepared.clone();
    let agent_for_probe = agent.to_string();

    let outcome = Client
        .v1()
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
        .with_context(|| format!("failed to connect to ACP agent for logout ({launch_line})"))?;

    match outcome {
        LogoutOutcome::LoggedOut => {
            println!("Signed out of {agent}.");
            Ok(())
        }
        LogoutOutcome::RunTerminal(cmd) => run_foreground("logout", agent, &cmd),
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
    let launch = tokio::task::spawn_blocking(move || {
        prepare_agent_command(catalog::agent_candidate(&agent_id)?, None, &|| {
            println!("Installing {agent_id}...");
        })
    })
    .await
    .context("agent preparation task failed")??;
    let command = launch.command;
    let _managed = launch.managed;

    let prepared = split_prepared_command(&command)?;
    let Some(cmd) = resolve_open_command(agent, &prepared, args) else {
        anyhow::bail!(
            "{agent} is an ACP-only adapter and does not include an interactive CLI. Use \
             `agentdeckd agent login {agent}` to sign in."
        );
    };
    run_foreground("CLI", agent, &cmd)
}

/// `action` names the foreground command in errors: `login`, `logout` or `CLI`.
fn run_foreground(action: &str, agent: &str, cmd: &LoginCommand) -> Result<()> {
    let (program, args) = provision::resolve_program_for_spawn(&cmd.program, &cmd.args);
    let mut command = Command::new(&program);
    command
        .args(&args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    for (key, value) in &cmd.env {
        command.env(key, value);
    }
    let status = command.status().with_context(|| {
        format!(
            "failed to launch {action} command for {agent}: {}",
            cmd.program
        )
    })?;
    if !status.success() {
        anyhow::bail!("{agent} {action} exited with status {status}");
    }
    Ok(())
}

fn select_auth_method<'a>(
    agent: &str,
    methods: &'a [AuthMethod],
    requested: Option<&str>,
) -> Result<&'a AuthMethod> {
    if requested.is_some() || methods.len() == 1 {
        return find_auth_method(methods, requested);
    }
    if !io::stdin().is_terminal() {
        anyhow::bail!(
            "Multiple login methods for {agent} ({}); rerun with `--method <id>`",
            auth_method_ids(methods).join(", ")
        );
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
