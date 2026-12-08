//! Command & ACP `AuthMethod` resolution shared by local CLI (`login_agent`,
//! `logout_agent`, `open_agent`) and remote login (`RemoteLoginManager`).

use std::collections::HashMap;

use agent_client_protocol::schema::v1::{AuthMethod, Meta};
use anyhow::{Context, Result};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct PreparedCommand {
    pub env: Vec<(String, String)>,
    pub program: String,
    /// Leading wrapper args such as `cmd /D /C <script>` or `npx -y <pkg>`
    /// that must stay before any subcommand args.
    pub prefix_args: Vec<String>,
    /// Agent-specific ACP arguments (e.g. `acp`, `--acp`).
    pub acp_args: Vec<String>,
}

impl PreparedCommand {
    /// Program and arguments, without leading env overrides that may hold
    /// secrets.
    pub(super) fn line(&self) -> String {
        std::iter::once(self.program.as_str())
            .chain(self.prefix_args.iter().map(String::as_str))
            .chain(self.acp_args.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct LoginCommand {
    pub env: Vec<(String, String)>,
    pub program: String,
    pub args: Vec<String>,
}

pub(super) fn is_env_override(arg: &str) -> bool {
    let Some((key, _)) = arg.split_once('=') else {
        return false;
    };
    !key.is_empty()
        && key
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn file_name(path: &str) -> &str {
    path.rsplit(['/', '\\']).next().unwrap_or_default()
}

fn file_stem(path: &str) -> &str {
    let name = file_name(path);
    match name.rsplit_once('.') {
        Some((stem, _)) if !stem.is_empty() => stem,
        _ => name,
    }
}

fn is_cmd_wrapper(program: &str, args: &[String]) -> bool {
    let program_name = file_name(program).to_ascii_lowercase();
    (program_name == "cmd" || program_name == "cmd.exe")
        && args.len() >= 3
        && args[0].eq_ignore_ascii_case("/d")
        && args[1].eq_ignore_ascii_case("/c")
}

/// Length of the leading launcher arguments, keeping the package (and not just
/// the executable) out of the agent's ACP arguments. `cmd /D /C` wraps `.cmd`
/// shims such as `npx.cmd` on Windows, so the wrapped script is inspected too.
fn launcher_prefix_len(program: &str, args: &[String]) -> usize {
    if is_cmd_wrapper(program, args) {
        return 3 + package_prefix_len(&args[2], &args[3..]);
    }
    package_prefix_len(program, args)
}

/// `npx [-y] <pkg>` / `uvx <pkg>`: the package name is part of the launcher.
fn package_prefix_len(program: &str, args: &[String]) -> usize {
    let program_name = file_name(program).to_ascii_lowercase();
    if !matches!(
        program_name.as_str(),
        "npx" | "npx.cmd" | "uvx" | "uvx.exe" | "uvx.cmd"
    ) {
        return 0;
    }
    let mut i = 0;
    while i < args.len() {
        if matches!(args[i].as_str(), "-p" | "--package") {
            i += 2;
        } else if args[i].starts_with('-') {
            i += 1;
        } else {
            return i + 1;
        }
    }
    0
}

/// Splits `prepare_agent_command`'s `[ENV=val..., program, args...]` output
/// into env overrides, executable, wrapper prefix (e.g. `npx -y pkg`), and
/// trailing ACP flags.
pub(super) fn split_prepared_command(command: &[String]) -> Result<PreparedCommand> {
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

    let prefix_len = launcher_prefix_len(&program, rest);

    Ok(PreparedCommand {
        env,
        program,
        prefix_args: rest[..prefix_len].to_vec(),
        acp_args: rest[prefix_len..].to_vec(),
    })
}

pub(super) fn auth_method_id(method: &AuthMethod) -> Option<&str> {
    match method {
        AuthMethod::Agent(a) => Some(a.id.0.as_ref()),
        AuthMethod::Terminal(t) => Some(t.id.0.as_ref()),
        _ => None,
    }
}

pub(super) fn auth_method_label(method: &AuthMethod) -> (&str, Option<&str>) {
    match method {
        AuthMethod::Agent(a) => (a.name.as_str(), a.description.as_deref()),
        AuthMethod::Terminal(t) => (t.name.as_str(), t.description.as_deref()),
        _ => ("Unknown", None),
    }
}

pub(super) fn auth_method_ids(methods: &[AuthMethod]) -> Vec<&str> {
    methods.iter().filter_map(auth_method_id).collect()
}

pub(super) fn find_auth_method<'a>(
    methods: &'a [AuthMethod],
    requested: Option<&str>,
) -> Result<&'a AuthMethod> {
    if let Some(requested) = requested {
        return methods
            .iter()
            .find(|method| auth_method_id(method) == Some(requested))
            .with_context(|| {
                format!(
                    "Unknown auth method `{requested}`. Available: {}",
                    auth_method_ids(methods).join(", ")
                )
            });
    }
    if methods.len() == 1 {
        return Ok(&methods[0]);
    }
    anyhow::bail!(
        "Multiple auth methods available ({}); specify `methodId`",
        auth_method_ids(methods).join(", ")
    );
}

pub(super) fn needs_api_key(method: &AuthMethod) -> bool {
    method
        .meta()
        .is_some_and(|meta| meta.contains_key("api-key"))
}

/// Builds `_meta` for an ACP `authenticate` call when the auth method
/// advertises `_meta["api-key"]`, preserving any existing fields (such as
/// `provider`) and attaching `apiKey`.
pub(super) fn api_key_auth_meta(method: &AuthMethod, api_key: &str) -> Option<Meta> {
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

fn flag_name(arg: &str) -> &str {
    arg.split('=').next().unwrap_or(arg)
}

/// Whether `args` set a flag that `launch_args` also set, compared by name
/// (the part before `=`).
fn restates_flag(args: &[String], launch_args: &[String]) -> bool {
    args.iter().any(|arg| {
        launch_args
            .iter()
            .any(|launch| flag_name(arg) == flag_name(launch))
    })
}

/// Resolves a terminal login command from either ACP `AuthMethod::Terminal` or
/// `_meta["terminal-auth"]`, substituting the provisioned binary when the
/// advertised command is a short name matching it.
pub(super) fn resolve_terminal_login(
    prepared: &PreparedCommand,
    method: &AuthMethod,
) -> Option<LoginCommand> {
    let mut env = prepared.env.clone();
    match method {
        AuthMethod::Terminal(terminal) => {
            for (k, v) in &terminal.env {
                env.push((k.clone(), v.clone()));
            }
            let mut args = prepared.prefix_args.clone();
            if !terminal.args.is_empty() {
                // Terminal auth args append to the whole agent invocation
                // (e.g. `kimi-code acp --login`), unless they restate an ACP
                // launch flag (junie's `--acp=false`), which then replaces it.
                if !restates_flag(&terminal.args, &prepared.acp_args) {
                    args.extend(prepared.acp_args.iter().cloned());
                }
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
            let target_program = if is_cmd_wrapper(&prepared.program, &prepared.prefix_args) {
                prepared.prefix_args[2].as_str()
            } else {
                prepared.program.as_str()
            };
            let prepared_stem = file_stem(target_program);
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

/// Resolves an interactive CLI command for `agentdeckd agent open <agent>
/// [args...]`.
pub(super) fn resolve_open_command(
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
pub(super) fn fallback_cli_login(agent: &str, prepared: &PreparedCommand) -> Option<LoginCommand> {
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
pub(super) fn derive_terminal_logout(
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
pub(super) fn fallback_cli_logout(agent: &str, prepared: &PreparedCommand) -> Option<LoginCommand> {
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
        assert_eq!(
            split_prepared_command(&npx).unwrap().line(),
            "/usr/local/bin/npx -y @github/copilot@1.0.117 --acp"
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

        // Terminal args follow the whole launch command, ACP args included.
        let kimi: AuthMethod = serde_json::from_value(serde_json::json!({
            "id": "login",
            "name": "Login with Kimi account",
            "type": "terminal",
            "args": ["--login"]
        }))
        .unwrap();
        let prepared = PreparedCommand {
            env: vec![],
            program: "/usr/local/bin/npx".into(),
            prefix_args: vec!["-y".into(), "@moonshot-ai/kimi-code@2.8.1".into()],
            acp_args: vec!["acp".into()],
        };
        assert_eq!(
            resolve_terminal_login(&prepared, &kimi).unwrap(),
            LoginCommand {
                env: vec![],
                program: "/usr/local/bin/npx".into(),
                args: vec![
                    "-y".into(),
                    "@moonshot-ai/kimi-code@2.8.1".into(),
                    "acp".into(),
                    "--login".into(),
                ],
            }
        );

        // A restated ACP flag replaces the launch flag instead of following it.
        let junie: AuthMethod = serde_json::from_value(serde_json::json!({
            "id": "junie-cli",
            "name": "Junie CLI (interactive)",
            "type": "terminal",
            "args": ["--acp=false"],
            "env": {"JUNIE_HOME": "/Users/me/.junie"}
        }))
        .unwrap();
        let prepared = PreparedCommand {
            env: vec![],
            program: "/managed/junie".into(),
            prefix_args: vec![],
            acp_args: vec!["--acp=true".into()],
        };
        assert_eq!(
            resolve_terminal_login(&prepared, &junie).unwrap(),
            LoginCommand {
                env: vec![("JUNIE_HOME".into(), "/Users/me/.junie".into())],
                program: "/managed/junie".into(),
                args: vec!["--acp=false".into()],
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

    #[test]
    fn splits_cmd_wrapped_npx_and_managed_scripts() {
        let npx_with_acp = vec![
            "PATH=C:\\Program Files\\nodejs".to_string(),
            "cmd".to_string(),
            "/D".to_string(),
            "/C".to_string(),
            "C:\\Program Files\\nodejs\\npx.CMD".to_string(),
            "-y".to_string(),
            "@tencent-ai/codebuddy-code@2.189.0".to_string(),
            "--acp".to_string(),
        ];
        let prepared = split_prepared_command(&npx_with_acp).unwrap();
        assert_eq!(
            prepared,
            PreparedCommand {
                env: vec![("PATH".into(), "C:\\Program Files\\nodejs".into())],
                program: "cmd".into(),
                prefix_args: vec![
                    "/D".into(),
                    "/C".into(),
                    "C:\\Program Files\\nodejs\\npx.CMD".into(),
                    "-y".into(),
                    "@tencent-ai/codebuddy-code@2.189.0".into(),
                ],
                acp_args: vec!["--acp".into()],
            }
        );
        assert_eq!(
            resolve_open_command("codebuddy-code", &prepared, &["--version".into()]),
            Some(LoginCommand {
                env: vec![("PATH".into(), "C:\\Program Files\\nodejs".into())],
                program: "cmd".into(),
                args: vec![
                    "/D".into(),
                    "/C".into(),
                    "C:\\Program Files\\nodejs\\npx.CMD".into(),
                    "-y".into(),
                    "@tencent-ai/codebuddy-code@2.189.0".into(),
                    "--version".into(),
                ],
            })
        );

        let claude_npx = vec![
            "cmd".to_string(),
            "/D".to_string(),
            "/C".to_string(),
            "C:\\Program Files\\nodejs\\npx.CMD".to_string(),
            "-y".to_string(),
            "@agentclientprotocol/claude-agent-acp@0.1.0".to_string(),
        ];
        let prepared = split_prepared_command(&claude_npx).unwrap();
        assert_eq!(
            resolve_open_command("claude-acp", &prepared, &["--version".into()]),
            Some(LoginCommand {
                env: vec![],
                program: "cmd".into(),
                args: vec![
                    "/D".into(),
                    "/C".into(),
                    "C:\\Program Files\\nodejs\\npx.CMD".into(),
                    "-y".into(),
                    "@agentclientprotocol/claude-agent-acp@0.1.0".into(),
                    "--cli".into(),
                    "--version".into(),
                ],
            })
        );

        let cursor_cmd = vec![
            "cmd".to_string(),
            "/D".to_string(),
            "/C".to_string(),
            "C:\\managed\\cursor-agent.cmd".to_string(),
            "acp".to_string(),
        ];
        let prepared = split_prepared_command(&cursor_cmd).unwrap();
        assert_eq!(
            prepared,
            PreparedCommand {
                env: vec![],
                program: "cmd".into(),
                prefix_args: vec![
                    "/D".into(),
                    "/C".into(),
                    "C:\\managed\\cursor-agent.cmd".into(),
                ],
                acp_args: vec!["acp".into()],
            }
        );
        assert_eq!(
            fallback_cli_login("cursor", &prepared),
            Some(LoginCommand {
                env: vec![],
                program: "cmd".into(),
                args: vec![
                    "/D".into(),
                    "/C".into(),
                    "C:\\managed\\cursor-agent.cmd".into(),
                    "login".into(),
                ],
            })
        );

        let opencode_cmd = vec![
            "cmd".to_string(),
            "/D".to_string(),
            "/C".to_string(),
            "C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd".to_string(),
            "acp".to_string(),
        ];
        let prepared = split_prepared_command(&opencode_cmd).unwrap();
        let opencode_auth: AuthMethod = serde_json::from_value(serde_json::json!({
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
        assert_eq!(
            resolve_terminal_login(&prepared, &opencode_auth),
            Some(LoginCommand {
                env: vec![],
                program: "cmd".into(),
                args: vec![
                    "/D".into(),
                    "/C".into(),
                    "C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd".into(),
                    "auth".into(),
                    "login".into(),
                ],
            })
        );
    }
}
