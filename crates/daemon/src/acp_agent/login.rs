//! `agentdeckd login <agent>`: signs into a managed or custom ACP agent on
//! this computer by reusing the daemon's provisioned binary / package and
//! following the agent's ACP `authMethods`.

use std::{
    collections::HashMap,
    io::{self, IsTerminal, Write},
    path::Path,
    process::{Command, Stdio},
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

use super::{catalog, prepare_agent_command};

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
            println!("Signing in to {agent_name} via {name}...");
            connection
                .send_request_to(Agent, AuthenticateRequest::new(id))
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
            if let Some(cmd) = fallback_cli_logout(&prepared_for_probe) {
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
    if !io::stdin().is_terminal() {
        let available: Vec<&str> = methods.iter().filter_map(auth_method_id).collect();
        anyhow::bail!(
            "Multiple auth methods available ({}); pass `--method <id>`",
            available.join(", ")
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
/// command: strip the ACP flag from general CLI agents and run `logout`.
fn fallback_cli_logout(prepared: &PreparedCommand) -> Option<LoginCommand> {
    if !has_acp_flag(&prepared.acp_args) {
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
        assert_eq!(fallback_cli_logout(&pure_acp), None);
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
            fallback_cli_logout(&cursor),
            Some(LoginCommand {
                env: vec![],
                program: "/managed/cursor-agent".into(),
                args: vec!["logout".into()],
            })
        );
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
}
