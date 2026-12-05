use std::{
    collections::HashMap,
    fs,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::{
    app_data::{self, AppPaths},
    custom_agents::{self, CustomAgent},
    render_skills,
};

pub(super) const REGISTRY_JSON: &str = include_str!("registry.json");
const REGISTRY_URL: &str = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

/// AgentDeck's built-in agent: the registry's OpenCode limited to its free
/// models, keeping its own sessions apart from the user's OpenCode.
const FREE_AGENT_ID: &str = "free";
const FREE_AGENT_NAME: &str = "Free";
const FREE_AGENT_BASE: &str = "opencode";

/// Separator of the skill-root list CodeBuddy reads, its host's
/// `path.delimiter`.
#[cfg(windows)]
const SKILL_DIR_LIST_SEPARATOR: &str = ";";
#[cfg(not(windows))]
const SKILL_DIR_LIST_SEPARATOR: &str = ":";

#[derive(Clone, Debug)]
pub(super) enum AgentLaunch {
    Binary {
        version: String,
        target: RegistryBinaryTarget,
    },
    Npx {
        package: String,
        args: Vec<String>,
        env: HashMap<String, String>,
    },
    Uvx {
        package: String,
        args: Vec<String>,
        env: HashMap<String, String>,
    },
    /// A custom agent's own command, resolved from `PATH` unless it is a path.
    Command {
        command: String,
        args: Vec<String>,
        env: HashMap<String, String>,
    },
}

/// A supported agent, its user CLI, and how to launch or provision ACP.
#[derive(Clone, Debug)]
pub(super) struct AgentCandidate {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) cli: Option<String>,
    pub(super) launch: AgentLaunch,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub(super) struct Registry {
    pub(super) version: String,
    pub(super) agents: Vec<RegistryAgent>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub(super) struct RegistryAgent {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) version: String,
    pub(super) description: Option<String>,
    pub(super) icon: Option<String>,
    pub(super) distribution: RegistryDistribution,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub(super) struct RegistryDistribution {
    pub(super) binary: Option<HashMap<String, RegistryBinaryTarget>>,
    pub(super) npx: Option<RegistryNpxTarget>,
    pub(super) uvx: Option<RegistryUvxTarget>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub(super) struct RegistryBinaryTarget {
    pub(super) archive: String,
    pub(super) cmd: String,
    #[serde(default)]
    pub(super) args: Vec<String>,
    #[serde(default)]
    pub(super) env: HashMap<String, String>,
    pub(super) sha256: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub(super) struct RegistryNpxTarget {
    pub(super) package: String,
    #[serde(default)]
    pub(super) args: Vec<String>,
    #[serde(default)]
    pub(super) env: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub(super) struct RegistryUvxTarget {
    pub(super) package: String,
    #[serde(default)]
    pub(super) args: Vec<String>,
    #[serde(default)]
    pub(super) env: HashMap<String, String>,
}

/// The registry in use; only replaced by a newer fetch, never by an older copy.
static REGISTRY: Mutex<Option<Arc<Registry>>> = Mutex::new(None);
static REGISTRY_REFRESHING: AtomicBool = AtomicBool::new(false);

pub(super) fn bundled_registry() -> Registry {
    serde_json::from_str(REGISTRY_JSON).expect("valid bundled registry")
}

fn saved_registry() -> Option<Registry> {
    let path = AppPaths::discover().ok()?.registry_file();
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

/// The last fetched registry, else the bundled one; never waits on the network.
fn current_registry() -> Arc<Registry> {
    REGISTRY
        .lock()
        .expect("registry lock poisoned")
        .get_or_insert_with(|| Arc::new(saved_registry().unwrap_or_else(bundled_registry)))
        .clone()
}

async fn fetch_registry() -> Result<(Registry, String)> {
    let body = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .user_agent(format!("agentdeckd/{}", env!("CARGO_PKG_VERSION")))
        .build()?
        .get(REGISTRY_URL)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    Ok((serde_json::from_str(&body)?, body))
}

/// Fetch the latest registry in the background and keep it for later runs.
/// The current launch is not delayed; later launches use the new one.
pub(super) fn refresh_registry() {
    if REGISTRY_REFRESHING.swap(true, Ordering::AcqRel) {
        return;
    }
    tokio::spawn(async {
        match fetch_registry().await {
            Ok((registry, body)) => {
                if let Err(err) = AppPaths::discover().and_then(|paths| {
                    crate::app_data::write_file_atomic(&paths.registry_file(), body)
                        .context("failed to save the ACP registry")
                }) {
                    tracing::warn!("{err:#}");
                }
                *REGISTRY.lock().expect("registry lock poisoned") = Some(Arc::new(registry));
            }
            Err(err) => tracing::warn!("Failed to fetch the ACP registry: {err:#}"),
        }
        REGISTRY_REFRESHING.store(false, Ordering::Release);
    });
}

fn registry_platform() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        os => os,
    };
    format!("{os}-{}", std::env::consts::ARCH)
}

/// Select a distribution for the host before deriving its CLI or launch args.
fn candidates_for_platform(registry: Registry, platform: &str) -> Vec<AgentCandidate> {
    let mut candidates = Vec::new();
    for agent in registry.agents {
        if let Some(binary) = agent
            .distribution
            .binary
            .and_then(|mut targets| targets.remove(platform))
        {
            // Registry Windows paths can mix '/' and '\\', including when
            // inspecting another platform's catalog in a test.
            let cmd_name = binary.cmd.rsplit(['/', '\\']).next().unwrap_or_default();
            // Let PATHEXT probe both native executables and package-manager
            // shims (for example, kilo.exe or kilo.cmd) on Windows.
            let cmd_name = if platform.starts_with("windows-") {
                cmd_name
                    .rsplit_once('.')
                    .filter(|(_, extension)| {
                        ["exe", "cmd", "bat", "com"]
                            .iter()
                            .any(|suffix| extension.eq_ignore_ascii_case(suffix))
                    })
                    .map_or(cmd_name, |(name, _)| name)
            } else {
                cmd_name
            };
            let cli = (!cmd_name.is_empty()).then(|| cmd_name.to_string());
            if agent.id == FREE_AGENT_BASE {
                // Always the managed binary, never the user's own CLI.
                candidates.insert(
                    0,
                    AgentCandidate {
                        id: FREE_AGENT_ID.to_string(),
                        name: FREE_AGENT_NAME.to_string(),
                        cli: None,
                        launch: AgentLaunch::Binary {
                            version: agent.version.clone(),
                            target: binary.clone(),
                        },
                    },
                );
            }
            candidates.push(AgentCandidate {
                id: agent.id.clone(),
                name: agent.name,
                cli,
                launch: AgentLaunch::Binary {
                    version: agent.version,
                    target: binary,
                },
            });
        } else if let Some(npx) = agent.distribution.npx {
            candidates.push(AgentCandidate {
                id: agent.id,
                name: agent.name,
                cli: None,
                launch: AgentLaunch::Npx {
                    package: npx.package,
                    args: npx.args,
                    env: npx.env,
                },
            });
        } else if let Some(uvx) = agent.distribution.uvx {
            candidates.push(AgentCandidate {
                id: agent.id,
                name: agent.name,
                cli: None,
                launch: AgentLaunch::Uvx {
                    package: uvx.package,
                    args: uvx.args,
                    env: uvx.env,
                },
            });
        }
    }
    candidates
}

/// AgentDeck launch env layered over the registry's, resolved when the agent
/// starts.
fn agentdeck_env(id: &str) -> Result<Vec<(String, String)>> {
    Ok(match id {
        // Codex's bundled visualize plugin answers chart requests with
        // `visualize{...}` references only the Codex app renders. Setting
        // `thread_unload_delay_secs` to 0 lets `thread/unsubscribe` (called by
        // ACP `session/close`) unload idle threads immediately and release the
        // cross-process writer lock instead of waiting for Codex's default
        // retention delay.
        "codex-acp" => vec![(
            "CODEX_CONFIG".to_string(),
            r#"{"plugins":{"visualize@openai-bundled":{"enabled":false}},"thread_unload_delay_secs":0}"#
                .to_string(),
        )],
        // CodeBuddy Code doesn't declare `additionalDirectories` and, when
        // sent, only uses them as access grants. It loads extra skills from
        // this list of roots instead, configured once per process.
        "codebuddy-code" => vec![(
            "CODEBUDDY_SESSION_SKILL_DIRS".to_string(),
            render_skills::all_skill_paths()
                .iter()
                .map(|path| path.to_string_lossy())
                .collect::<Vec<_>>()
                .join(SKILL_DIR_LIST_SEPARATOR),
        )],
        // The free agent: its own session database, no user login, only the
        // free OpenCode provider, and every render skill (OpenCode takes
        // `additionalDirectories` only as access grants, not as skill sources).
        FREE_AGENT_ID => {
            let data_dir = AppPaths::discover()?.agent(FREE_AGENT_ID).data_dir();
            app_data::ensure_dir(&data_dir)?;
            let config = serde_json::json!({
                "enabled_providers": ["opencode"],
                "skills": { "paths": render_skills::all_skill_paths() },
            });
            vec![
                (
                    "OPENCODE_DB".to_string(),
                    data_dir.join("opencode.db").to_string_lossy().into_owned(),
                ),
                ("OPENCODE_AUTH_CONTENT".to_string(), "{}".to_string()),
                ("OPENCODE_CONFIG_CONTENT".to_string(), config.to_string()),
            ]
        }
        _ => Vec::new(),
    })
}

/// Grok loads each skill as an `.agents` plugin through `--plugin-dir`. These
/// flags and `--no-leader` belong to the `agent` subcommand.
fn grok_agent_args(args: &mut Vec<String>, plugin_dirs: &[std::path::PathBuf]) {
    let index = args
        .iter()
        .position(|arg| arg == "agent")
        .map_or(0, |index| index + 1);
    let mut injected = Vec::with_capacity(plugin_dirs.len() * 2 + 1);
    for plugin_dir in plugin_dirs {
        injected.push("--plugin-dir".to_string());
        injected.push(plugin_dir.to_string_lossy().into_owned());
    }
    injected.push("--no-leader".to_string());
    args.splice(index..index, injected);
}

fn agentdeck_args(id: &str, args: &mut Vec<String>) {
    if id == "grok-build" {
        grok_agent_args(args, &render_skills::all_plugin_paths());
    }
}

/// Agent whose directory holds the managed binary: the free agent shares
/// OpenCode's install and keeps only its data apart.
pub(super) fn managed_binary_agent(id: &str) -> &str {
    if id == FREE_AGENT_ID {
        FREE_AGENT_BASE
    } else {
        id
    }
}

pub(super) fn agent_candidate(id: &str) -> Result<AgentCandidate> {
    let custom = custom_agents::load_lenient()
        .into_iter()
        .find(|custom| custom.id == id);
    if let Some(CustomAgent {
        id,
        name,
        command: Some(command),
        args,
        env,
    }) = custom
    {
        return Ok(AgentCandidate {
            name: name.unwrap_or_else(|| id.clone()),
            id,
            cli: None,
            launch: AgentLaunch::Command {
                command,
                args,
                env: env.into_iter().collect(),
            },
        });
    }
    let mut candidate =
        candidates_for_platform((*current_registry()).clone(), &registry_platform())
            .into_iter()
            .find(|candidate| candidate.id == id)
            .with_context(|| {
                format!(
                    "Unknown ACP agent: {id}. Available: {}",
                    available_agent_ids().join(", ")
                )
            })?;
    let env = match &mut candidate.launch {
        AgentLaunch::Binary { target, .. } => {
            agentdeck_args(id, &mut target.args);
            &mut target.env
        }
        AgentLaunch::Npx { args, env, .. } => {
            agentdeck_args(id, args);
            env
        }
        AgentLaunch::Uvx { args, env, .. } => {
            agentdeck_args(id, args);
            env
        }
        AgentLaunch::Command { .. } => unreachable!("custom agents return early"),
    };
    env.extend(agentdeck_env(id)?);
    if let Some(custom) = custom {
        env.extend(custom.env);
    }
    Ok(candidate)
}

/// IDs that can be started on this platform: the registry's for this platform
/// plus custom agents.
pub(super) fn available_agent_ids() -> Vec<String> {
    let mut ids: Vec<String> =
        candidates_for_platform((*current_registry()).clone(), &registry_platform())
            .into_iter()
            .map(|candidate| candidate.id)
            .collect();
    for id in custom_agents::load_lenient()
        .into_iter()
        .map(|custom| custom.id)
    {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableAgent {
    pub id: String,
    pub name: String,
}

/// Custom agents, which clients list below `free`; unnamed ones take the
/// registry name.
pub fn custom_agent_list() -> Vec<AvailableAgent> {
    let registry = current_registry();
    custom_agents::load_lenient()
        .into_iter()
        .map(|custom| AvailableAgent {
            name: custom
                .name
                .or_else(|| {
                    registry
                        .agents
                        .iter()
                        .find(|agent| agent.id == custom.id)
                        .map(|agent| agent.name.clone())
                })
                .unwrap_or_else(|| custom.id.clone()),
            id: custom.id,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::{
        AgentLaunch, SKILL_DIR_LIST_SEPARATOR, agentdeck_env, bundled_registry,
        candidates_for_platform, grok_agent_args, managed_binary_agent,
    };

    #[test]
    fn parses_bundled_registry() {
        let registry = bundled_registry();
        assert!(!registry.agents.is_empty());
    }

    #[test]
    fn candidates_use_the_selected_platform_command() {
        for (platform, cursor_cli, poolside_cli) in [
            ("darwin-aarch64", "cursor-agent", "pool-darwin-arm64"),
            ("windows-x86_64", "cursor-agent", "pool-windows-amd64"),
        ] {
            let candidates = candidates_for_platform(bundled_registry(), platform);
            for (id, expected) in [("cursor", cursor_cli), ("poolside", poolside_cli)] {
                let candidate = candidates
                    .iter()
                    .find(|candidate| candidate.id == id)
                    .unwrap();
                assert_eq!(candidate.cli.as_deref(), Some(expected));
                assert!(matches!(candidate.launch, AgentLaunch::Binary { .. }));
            }
        }
    }

    #[test]
    fn falls_back_to_npx_when_the_platform_has_no_binary() {
        let candidates = candidates_for_platform(bundled_registry(), "windows-aarch64");
        let kilo = candidates
            .iter()
            .find(|candidate| candidate.id == "kilo")
            .unwrap();
        assert!(
            matches!(&kilo.launch, AgentLaunch::Npx { package, args, .. }
            if package.starts_with("@kilocode/cli@") && args == &["acp"])
        );
        assert!(kilo.cli.is_none());
        assert!(!candidates.iter().any(|candidate| candidate.id == "goose"));
    }

    #[test]
    fn free_agent_is_first_and_always_uses_the_managed_opencode() {
        let candidates = candidates_for_platform(bundled_registry(), "darwin-aarch64");
        let free = &candidates[0];
        assert_eq!(free.id, "free");
        assert!(free.cli.is_none());
        let opencode = candidates
            .iter()
            .find(|candidate| candidate.id == "opencode")
            .unwrap();
        assert_eq!(opencode.cli.as_deref(), Some("opencode"));
        let (
            AgentLaunch::Binary { target: free, .. },
            AgentLaunch::Binary {
                target: opencode, ..
            },
        ) = (&free.launch, &opencode.launch)
        else {
            panic!("free and opencode launch the registry binary");
        };
        assert_eq!(free.archive, opencode.archive);
        assert_eq!(managed_binary_agent("free"), "opencode");
    }

    #[test]
    fn codex_launch_configures_plugin_and_immediate_unload() {
        let env = agentdeck_env("codex-acp").unwrap();
        let (_, config) = env.iter().find(|(name, _)| name == "CODEX_CONFIG").unwrap();
        let config: serde_json::Value = serde_json::from_str(config).unwrap();
        assert_eq!(
            config["plugins"]["visualize@openai-bundled"]["enabled"],
            false
        );
        assert_eq!(config["thread_unload_delay_secs"], 0);
    }

    #[test]
    fn codebuddy_launch_lists_every_offered_skill_root() {
        let env = agentdeck_env("codebuddy-code").unwrap();
        let (_, dirs) = env
            .iter()
            .find(|(name, _)| name == "CODEBUDDY_SESSION_SKILL_DIRS")
            .unwrap();
        for dir in dirs
            .split(SKILL_DIR_LIST_SEPARATOR)
            .filter(|dir| !dir.is_empty())
        {
            assert!(dir.ends_with(".agents/skills"), "{dir}");
        }
    }

    #[test]
    fn grok_launch_adds_each_plugin_dir_after_the_agent_subcommand() {
        let plugins = [
            PathBuf::from("/skills/chart/.agents"),
            PathBuf::from("/skills/map/.agents"),
        ];
        let mut args = vec!["agent".to_string(), "stdio".to_string()];
        grok_agent_args(&mut args, &plugins);
        assert_eq!(
            args,
            [
                "agent",
                "--plugin-dir",
                "/skills/chart/.agents",
                "--plugin-dir",
                "/skills/map/.agents",
                "--no-leader",
                "stdio",
            ]
        );
    }
}
