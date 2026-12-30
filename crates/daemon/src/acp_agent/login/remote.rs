//! ACP-specific remote login planning and execution, plugged into the unified
//! `crate::remote_auth::RemoteAuthManager`.

use std::{collections::HashSet, sync::Arc};

use agent_client_protocol::{
    Agent, Client,
    schema::ProtocolVersion,
    v1::{
        ConnectionTo,
        schema::{
            AuthMethod, AuthenticateRequest, ClientCapabilities as AcpClientCapabilities,
            Implementation, InitializeRequest, Meta,
        },
    },
};
use anyhow::{Context, Result};
use tokio_util::sync::CancellationToken;

use super::command::{
    LoginCommand, api_key_auth_meta, fallback_cli_login, find_auth_method, needs_api_key,
    resolve_terminal_login, split_prepared_command,
};
use crate::{
    acp_agent::{
        AgentSessionManager, catalog, prepare_agent_command, process::ManagedAcpAgent,
        provision::binary::ManagedBinaryUse,
    },
    remote_auth::{
        AuthProgressNotifier, AuthWatchers, BrowserInterceptor, CommandRunOutcome,
        REMOTE_AUTH_TIMEOUT, run_auth_process,
    },
};

enum PendingAgentLoginKind {
    Authenticate {
        command: Vec<String>,
        managed: Option<ManagedBinaryUse>,
        method_id: String,
    },
    Terminal {
        cmd: LoginCommand,
        managed: Option<ManagedBinaryUse>,
    },
}

pub(crate) struct PendingAgentLogin(PendingAgentLoginKind);

pub(crate) enum AgentLoginPlan {
    ImmediateSuccess,
    CliOnly,
    Pending(PendingAgentLogin),
}

/// Resolves the remote login plan for an ACP agent (handling `free`, API key
/// authentication, ACP `Authenticate`, terminal login commands, and CLI-only
/// fallbacks).
pub(crate) async fn prepare_agent_login(
    sessions: &AgentSessionManager,
    agent: &str,
    method_id: Option<&str>,
    api_key: Option<&str>,
) -> Result<AgentLoginPlan> {
    if agent == "free" {
        return Ok(AgentLoginPlan::ImmediateSuccess);
    }
    sessions.prepare(agent).await?;
    let methods = sessions.raw_auth_methods(agent).await;

    let agent_id = agent.to_string();
    let launch = tokio::task::spawn_blocking(move || {
        prepare_agent_command(catalog::agent_candidate(&agent_id)?, None, &|| {})
    })
    .await
    .context("agent preparation task failed")??;
    let command = launch.command;
    let managed = launch.managed;
    let prepared = split_prepared_command(&command)?;

    if agent == "opencode" {
        let mut args = prepared.prefix_args.clone();
        args.extend(["auth", "login", "opencode", "--method", "device"].map(str::to_string));
        return Ok(AgentLoginPlan::Pending(PendingAgentLogin(
            PendingAgentLoginKind::Terminal {
                cmd: LoginCommand {
                    env: prepared.env.clone(),
                    program: prepared.program.clone(),
                    args,
                },
                managed,
            },
        )));
    }
    if agent == "pi-acp" {
        return Ok(AgentLoginPlan::CliOnly);
    }
    if methods.is_empty() {
        return Ok((agent == "cursor")
            .then(|| fallback_cli_login(agent, &prepared))
            .flatten()
            .map_or(AgentLoginPlan::CliOnly, |cmd| {
                AgentLoginPlan::Pending(PendingAgentLogin(PendingAgentLoginKind::Terminal {
                    cmd,
                    managed,
                }))
            }));
    }

    let selected = find_auth_method(&methods, method_id)?;
    if let Some(cmd) = resolve_terminal_login(&prepared, selected) {
        return Ok(AgentLoginPlan::Pending(PendingAgentLogin(
            PendingAgentLoginKind::Terminal { cmd, managed },
        )));
    }
    if needs_api_key(selected) {
        let key = api_key
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .context("This auth method requires an API key")?;
        let meta =
            api_key_auth_meta(selected, key).context("failed to build api-key auth metadata")?;
        sessions
            .authenticate(agent, &selected.id().0, Some(meta))
            .await?;
        return Ok(AgentLoginPlan::ImmediateSuccess);
    }
    if let AuthMethod::Agent(a) = selected {
        return Ok(AgentLoginPlan::Pending(PendingAgentLogin(
            PendingAgentLoginKind::Authenticate {
                command,
                managed,
                method_id: a.id.0.to_string(),
            },
        )));
    }
    Ok(AgentLoginPlan::CliOnly)
}

/// Runs a planned ACP `Authenticate` or `Terminal` login flow, restarting the
/// agent runtime on success.
pub(crate) async fn run_agent_login(
    sessions: Arc<AgentSessionManager>,
    agent: &str,
    pending: PendingAgentLogin,
    before_tabs: Option<HashSet<i64>>,
    cancel: CancellationToken,
    notify: AuthProgressNotifier,
) -> CommandRunOutcome {
    let outcome = match pending.0 {
        PendingAgentLoginKind::Authenticate {
            command,
            managed,
            method_id,
        } => {
            let _managed = managed;
            run_remote_authenticate(command, &method_id, before_tabs, cancel, notify).await
        }
        PendingAgentLoginKind::Terminal { cmd, managed } => {
            let _managed = managed;
            run_auth_process(
                &cmd.program,
                &cmd.args,
                &cmd.env,
                None,
                before_tabs,
                cancel,
                notify,
            )
            .await
        }
    };

    if matches!(outcome, CommandRunOutcome::Succeeded) {
        sessions.restart_runtime(agent).await;
    }
    outcome
}

async fn run_remote_authenticate(
    command: Vec<String>,
    method_id: &str,
    before_tabs: Option<HashSet<i64>>,
    cancel: CancellationToken,
    notify: AuthProgressNotifier,
) -> CommandRunOutcome {
    let interceptor = BrowserInterceptor::create();
    let launch_args = interceptor
        .as_ref()
        .map(|i| i.apply_to_acp_args(&command))
        .unwrap_or(command);
    let acp_agent = match ManagedAcpAgent::from_args(launch_args) {
        Ok(acp_agent) => acp_agent,
        Err(err) => {
            return CommandRunOutcome::Failed(format!(
                "Failed to configure ACP agent for login: {err}"
            ));
        }
    };

    let watchers = AuthWatchers::new(before_tabs, interceptor.as_ref(), None, &cancel, notify);

    let method = method_id.to_string();
    let authenticate_fut = Client.v1().name("agentdeck-login").connect_with(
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
        _ = cancel.cancelled() => CommandRunOutcome::Cancelled,
        _ = watchers.wait_cli_fallback() => CommandRunOutcome::CliFallback,
        result = tokio::time::timeout(REMOTE_AUTH_TIMEOUT, authenticate_fut) => match result {
            Ok(Ok(())) => CommandRunOutcome::Succeeded,
            Ok(Err(err)) => CommandRunOutcome::Failed(err.to_string()),
            Err(_) => CommandRunOutcome::Failed("Login timed out".to_string()),
        }
    };

    watchers.cleanup().await;
    drop(interceptor);
    outcome
}
