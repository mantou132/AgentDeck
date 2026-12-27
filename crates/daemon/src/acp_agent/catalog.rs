use std::{
    collections::HashMap,
    fs,
    sync::{
        Arc, Mutex, OnceLock,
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
const DSH_PACKAGE_NAME: &str = "@openma/deepseek-harness-acp";
const DSH_NPM_LATEST_URL: &str = "https://registry.npmjs.org/@openma/deepseek-harness-acp/latest";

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

#[derive(Debug, Clone, Deserialize, Serialize)]
#[allow(dead_code)]
pub(super) struct Registry {
    pub(super) version: String,
    pub(super) agents: Vec<RegistryAgent>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[allow(dead_code)]
pub(super) struct RegistryAgent {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) version: String,
    pub(super) description: Option<String>,
    pub(super) icon: Option<String>,
    pub(super) distribution: RegistryDistribution,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[allow(dead_code)]
pub(super) struct RegistryDistribution {
    pub(super) binary: Option<HashMap<String, RegistryBinaryTarget>>,
    pub(super) npx: Option<RegistryNpxTarget>,
    pub(super) uvx: Option<RegistryUvxTarget>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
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

#[derive(Debug, Clone, Deserialize, Serialize)]
#[allow(dead_code)]
pub(super) struct RegistryNpxTarget {
    pub(super) package: String,
    #[serde(default)]
    pub(super) args: Vec<String>,
    #[serde(default)]
    pub(super) env: HashMap<String, String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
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

fn dsh_registry_agent(version: String) -> RegistryAgent {
    RegistryAgent {
        id: "dsh".to_string(),
        name: "DeepSeek Harness".to_string(),
        version: version.clone(),
        description: None,
        icon: None,
        distribution: RegistryDistribution {
            binary: None,
            npx: Some(RegistryNpxTarget {
                package: format!("{DSH_PACKAGE_NAME}@{version}"),
                args: Vec::new(),
                env: HashMap::new(),
            }),
            uvx: None,
        },
    }
}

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

async fn fetch_registry(client: &reqwest::Client) -> Result<Registry> {
    let body = client
        .get(REGISTRY_URL)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    Ok(serde_json::from_str(&body)?)
}

async fn fetch_dsh_version(client: &reqwest::Client) -> Result<String> {
    let meta: serde_json::Value = client
        .get(DSH_NPM_LATEST_URL)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    meta.get("version")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|version| !version.is_empty())
        .map(str::to_string)
        .context("npm response did not include a dsh version")
}

/// Fetch the latest registry in the background and keep it for later runs.
/// The current launch is not delayed; later launches use the new one.
pub(super) fn refresh_registry() {
    if REGISTRY_REFRESHING.swap(true, Ordering::AcqRel) {
        return;
    }
    tokio::spawn(async {
        match reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .user_agent(format!("agentdeckd/{}", env!("CARGO_PKG_VERSION")))
            .build()
        {
            Ok(client) => {
                let (registry_res, dsh_res) =
                    tokio::join!(fetch_registry(&client), fetch_dsh_version(&client));
                match registry_res {
                    Ok(mut registry) => {
                        if !registry.agents.iter().any(|agent| agent.id == "dsh") {
                            match dsh_res {
                                Ok(version) => registry.agents.push(dsh_registry_agent(version)),
                                Err(err) => {
                                    tracing::debug!(
                                        "Failed to resolve latest dsh version: {err:#}"
                                    );
                                    if let Some(existing) = current_registry()
                                        .agents
                                        .iter()
                                        .find(|agent| agent.id == "dsh")
                                        .cloned()
                                    {
                                        registry.agents.push(existing);
                                    }
                                }
                            }
                        }
                        if let Err(err) = serde_json::to_vec(&registry)
                            .context("failed to serialize the ACP registry")
                            .and_then(|bytes| {
                                AppPaths::discover().and_then(|paths| {
                                    crate::app_data::write_file_atomic(
                                        &paths.registry_file(),
                                        bytes,
                                    )
                                    .context("failed to save the ACP registry")
                                })
                            })
                        {
                            tracing::warn!("{err:#}");
                        }
                        *REGISTRY.lock().expect("registry lock poisoned") =
                            Some(Arc::new(registry));
                    }
                    Err(err) => tracing::warn!("Failed to fetch the ACP registry: {err:#}"),
                }
            }
            Err(err) => tracing::warn!("Failed to build registry HTTP client: {err:#}"),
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
    // DeepSeek Harness is not in the bundled registry; once `refresh_registry`
    // resolves its npm version it is saved into `registry.json` like any other
    // npx agent, so this `@latest` fallback only applies before the first
    // fetch.
    if !candidates.iter().any(|candidate| candidate.id == "dsh") {
        candidates.push(AgentCandidate {
            id: "dsh".to_string(),
            name: "DeepSeek Harness".to_string(),
            cli: None,
            launch: AgentLaunch::Npx {
                package: format!("{DSH_PACKAGE_NAME}@latest"),
                args: Vec::new(),
                env: HashMap::new(),
            },
        });
    }
    candidates
}

/// AgentDeck launch env layered over the registry's, resolved when the agent
/// starts.
fn agentdeck_env(id: &str) -> Result<Vec<(String, String)>> {
    Ok(match id {
        // DeepSeek Harness discovers skills from configured roots, not from
        // `additionalDirectories`. Its preset provider scans the bundled root
        // at the lowest priority, so link the current version under a stable
        // directory and point the launch at it.
        "dsh" => vec![(
            "DSH_BUNDLED_SKILL_DIR".to_string(),
            render_skills::skill_mount_root()?
                .to_string_lossy()
                .into_owned(),
        )],
        // Keep Codex desktop integrations disabled even if their defaults
        // change: visualize emits app-only references and codex-app-tools
        // controls desktop threads and automations through the Codex app.
        // Setting `thread_unload_delay_secs` to 0 lets `thread/unsubscribe`
        // (called by ACP `session/close`) unload idle threads immediately and
        // release the cross-process writer lock instead of waiting for Codex's
        // default retention delay.
        "codex-acp" => vec![(
            "CODEX_CONFIG".to_string(),
            serde_json::json!({
                "plugins": {
                    "visualize@openai-bundled": { "enabled": false },
                    "codex-app-tools@openai-bundled": { "enabled": false },
                },
                "thread_unload_delay_secs": 0,
            })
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
        // GitHub Copilot CLI doesn't declare `additionalDirectories` and
        // ignores `--add-dir` in `--acp` mode. It loads extra skills from this
        // comma-separated list of roots once per process.
        "github-copilot-cli" => {
            let mut dirs: Vec<String> = std::env::var("COPILOT_SKILLS_DIRS")
                .ok()
                .into_iter()
                .flat_map(|existing| {
                    existing
                        .split(',')
                        .map(str::trim)
                        .filter(|dir| !dir.is_empty())
                        .map(ToOwned::to_owned)
                        .collect::<Vec<_>>()
                })
                .collect();
            dirs.extend(
                render_skills::all_skill_paths()
                    .into_iter()
                    .map(|path| path.to_string_lossy().into_owned()),
            );
            vec![("COPILOT_SKILLS_DIRS".to_string(), dirs.join(","))]
        }
        // OpenCode takes `additionalDirectories` only as access grants, not as
        // skill sources. `OPENCODE_CONFIG_CONTENT` merges `skills.paths`
        // additively over the user's config files without altering providers
        // or sessions.
        FREE_AGENT_BASE => {
            let mut config = std::env::var("OPENCODE_CONFIG_CONTENT")
                .ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                .filter(|value| value.is_object())
                .unwrap_or_else(|| serde_json::json!({}));
            let skills = config
                .as_object_mut()
                .expect("config is object")
                .entry("skills")
                .or_insert_with(|| serde_json::json!({}));
            if !skills.is_object() {
                *skills = serde_json::json!({});
            }
            let paths = skills
                .as_object_mut()
                .expect("skills is object")
                .entry("paths")
                .or_insert_with(|| serde_json::json!([]));
            if !paths.is_array() {
                *paths = serde_json::json!([]);
            }
            if let Some(array) = paths.as_array_mut() {
                for path in render_skills::all_skill_paths() {
                    array.push(serde_json::Value::String(
                        path.to_string_lossy().into_owned(),
                    ));
                }
            }
            vec![("OPENCODE_CONFIG_CONTENT".to_string(), config.to_string())]
        }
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

fn agentdeck_args(id: &str, args: &mut Vec<String>) {
    match id {
        "grok-build" => {
            let index = args
                .iter()
                .position(|arg| arg == "agent")
                .map_or(0, |index| index + 1);
            let plugin_dirs = render_skills::all_plugin_paths();
            let mut injected = Vec::with_capacity(plugin_dirs.len() * 2 + 1);
            for plugin_dir in plugin_dirs {
                injected.push("--plugin-dir".to_string());
                injected.push(plugin_dir.to_string_lossy().into_owned());
            }
            injected.push("--no-leader".to_string());
            args.splice(index..index, injected);
        }
        "cursor" => {
            // NOTE: The --add-dir parameter does not take effect in acp mode
            // let index = args
            //     .iter()
            //     .position(|arg| arg == "--acp" || arg == "acp")
            //     .unwrap_or(args.len());
            // let skill_dirs = render_skills::current_skill_paths(None);
            // let mut injected = Vec::with_capacity(skill_dirs.len() * 2);
            // for skill_dir in skill_dirs {
            //     injected.push("--add-dir".to_string());
            //     injected.push(skill_dir.to_string_lossy().into_owned());
            // }
            // args.splice(index..index, injected);
        }
        _ => {}
    }
}

/// How an agent receives AgentDeck skills.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SkillDelivery {
    /// Per-session ACP `additionalDirectories`.
    SessionDirectories,
    /// Process-level env/args configured once at subprocess launch; requires
    /// recycling the runtime when enabled skills or skill versions change.
    ProcessArgs,
    /// Daemon-managed `mounted/` root watched by the agent (`dsh`).
    WatchedMount,
}

pub(super) fn skill_delivery(id: &str) -> SkillDelivery {
    match id {
        "dsh" => SkillDelivery::WatchedMount,
        FREE_AGENT_BASE | FREE_AGENT_ID | "codebuddy-code" | "github-copilot-cli"
        | "grok-build" => SkillDelivery::ProcessArgs,
        _ => SkillDelivery::SessionDirectories,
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

static ALLOWED_AGENTS: OnceLock<Option<Vec<String>>> = OnceLock::new();

pub fn init_allowed_agents(agents: Option<Vec<String>>) {
    let _ = ALLOWED_AGENTS.set(agents);
}

pub fn allowed_agents() -> Option<Vec<String>> {
    ALLOWED_AGENTS.get().and_then(|agents| agents.clone())
}

fn is_agent_allowed(id: &str) -> bool {
    match ALLOWED_AGENTS.get().and_then(|agents| agents.as_deref()) {
        Some(allowed) => allowed.iter().any(|entry| entry == id),
        None => true,
    }
}

pub(super) fn agent_candidate(id: &str) -> Result<AgentCandidate> {
    if !is_agent_allowed(id) {
        anyhow::bail!("Agent `{id}` is not allowed on this host");
    }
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
        .filter(|custom| is_agent_allowed(&custom.id))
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
    use super::{
        AgentLaunch, SKILL_DIR_LIST_SEPARATOR, agentdeck_env, bundled_registry,
        candidates_for_platform, managed_binary_agent,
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
    fn codex_launch_disables_desktop_plugins_and_unloads_immediately() {
        let env = agentdeck_env("codex-acp").unwrap();
        let (_, config) = env.iter().find(|(name, _)| name == "CODEX_CONFIG").unwrap();
        let config: serde_json::Value = serde_json::from_str(config).unwrap();
        for plugin in ["visualize@openai-bundled", "codex-app-tools@openai-bundled"] {
            assert_eq!(config["plugins"][plugin]["enabled"], false, "{plugin}");
        }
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
    fn dsh_launch_points_at_the_stable_skill_mount() {
        let env = agentdeck_env("dsh").unwrap();
        let (_, dir) = env
            .iter()
            .find(|(name, _)| name == "DSH_BUNDLED_SKILL_DIR")
            .unwrap();
        assert!(dir.ends_with("skills/mounted"), "{dir}");
    }

    #[test]
    fn copilot_launch_lists_every_offered_skill_root() {
        let env = agentdeck_env("github-copilot-cli").unwrap();
        let (_, dirs) = env
            .iter()
            .find(|(name, _)| name == "COPILOT_SKILLS_DIRS")
            .unwrap();
        for dir in dirs.split(',').filter(|dir| !dir.is_empty()) {
            assert!(dir.ends_with(".agents/skills"), "{dir}");
        }
    }

    #[test]
    fn opencode_launch_lists_every_offered_skill_root() {
        let env = agentdeck_env("opencode").unwrap();
        let (_, raw) = env
            .iter()
            .find(|(name, _)| name == "OPENCODE_CONFIG_CONTENT")
            .unwrap();
        let config: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert!(config.get("enabled_providers").is_none());
        let paths = config["skills"]["paths"].as_array().unwrap();
        for path in paths {
            let dir = path.as_str().unwrap();
            assert!(dir.ends_with(".agents/skills"), "{dir}");
        }
    }
}
