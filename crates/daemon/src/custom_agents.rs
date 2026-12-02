//! `custom_agents.json` and the `agentdeckd agent` CLI.

use std::{collections::BTreeMap, fs, io::ErrorKind};

use anstream::println;
use anyhow::{Context, Result, bail};
use clap::Subcommand;
use serde::{Deserialize, Serialize};

use crate::{
    app_data::{self, AppPaths},
    ui,
};

/// Built-in ids that must not be overridden.
const RESERVED_IDS: &[&str] = &["free"];

/// An agent from `custom_agents.json`. With a `command` it runs that command,
/// replacing a registry agent with the same id; with only an `id` it is the
/// registry agent of that id.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct CustomAgent {
    pub(crate) id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) args: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) env: BTreeMap<String, String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct CustomAgentsFile {
    #[serde(default)]
    agents: Vec<CustomAgent>,
}

#[derive(Subcommand, Debug)]
pub(crate) enum AgentCommand {
    /// List custom agents
    List {
        /// Output in the custom_agents.json format
        #[arg(long)]
        json: bool,
    },
    /// Add a custom agent, or update the agent with the same id
    Add {
        /// Agent id; registry ids pick up that agent, other ids need --command
        id: String,
        /// Display name (defaults to the registry name or the id)
        #[arg(long)]
        name: Option<String>,
        /// Command that starts the agent over ACP
        #[arg(long, allow_hyphen_values = true)]
        command: Option<String>,
        /// Argument passed to --command; repeat in order
        #[arg(
            long = "arg",
            value_name = "ARG",
            allow_hyphen_values = true,
            requires = "command"
        )]
        args: Vec<String>,
        /// Environment variable (KEY=VALUE) passed when starting the agent;
        /// repeat to add more
        #[arg(long = "env", value_name = "KEY=VALUE", allow_hyphen_values = true)]
        env: Vec<String>,
    },
    /// Remove a custom agent
    Remove {
        /// Agent id
        id: String,
    },
}

pub(crate) fn run_command(paths: &AppPaths, command: Option<AgentCommand>) -> Result<()> {
    match command.unwrap_or(AgentCommand::List { json: false }) {
        AgentCommand::List { json } => list(paths, json),
        AgentCommand::Add {
            id,
            name,
            command,
            args,
            env,
        } => add(paths, &id, name, command, args, env),
        AgentCommand::Remove { id } => remove(paths, &id),
    }
}

fn list(paths: &AppPaths, json: bool) -> Result<()> {
    let file = read_at(paths)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&file)?);
        return Ok(());
    }
    let path = paths.custom_agents_file();
    if file.agents.is_empty() {
        ui::kv("Custom agents", "none");
        println!(
            "{}",
            ui::dim(format!(
                "Add one with `agentdeckd agent add <id>`. File: {}",
                path.display()
            ))
        );
        return Ok(());
    }
    let rows: Vec<_> = file
        .agents
        .iter()
        .map(|agent| {
            (
                agent.id.clone(),
                agent.name.clone().unwrap_or_else(|| "-".to_owned()),
                command_line(agent),
            )
        })
        .collect();
    let id_width = rows
        .iter()
        .map(|row| row.0.chars().count())
        .max()
        .unwrap_or(0)
        .max("ID".len());
    let name_width = rows
        .iter()
        .map(|row| row.1.chars().count())
        .max()
        .unwrap_or(0)
        .max("NAME".len());
    println!("{}", ui::dim(path.display()));
    println!(
        "  {}  {}  {}",
        ui::bold(format!("{:<id_width$}", "ID")),
        ui::bold(format!("{:<name_width$}", "NAME")),
        ui::bold("COMMAND")
    );
    for (id, name, command) in rows {
        println!("  {id:<id_width$}  {name:<name_width$}  {command}");
    }
    Ok(())
}

/// The launch command for display; registry-only entries have no command.
fn command_line(agent: &CustomAgent) -> String {
    let Some(command) = &agent.command else {
        return "(registry)".to_owned();
    };
    std::iter::once(command)
        .chain(&agent.args)
        .map(|part| {
            if part.is_empty() || part.chars().any(char::is_whitespace) {
                format!("{part:?}")
            } else {
                part.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn add(
    paths: &AppPaths,
    id: &str,
    name: Option<String>,
    command: Option<String>,
    args: Vec<String>,
    env: Vec<String>,
) -> Result<()> {
    let id = id.trim();
    validate_id(id)?;
    let name = normalize(name, "name")?;
    let command = normalize(command, "command")?;
    let parsed_env = parse_env(env)?;
    let mut file = read_at(paths)?;
    let index = file.agents.iter().position(|agent| agent.id == id);
    let (name, command, args, env) = if let Some(index) = index {
        // Updating the command replaces its args; updating other fields keeps
        // the existing launch configuration and merges any new env entries.
        let previous = file.agents.remove(index);
        let mut merged_env = previous.env;
        merged_env.extend(parsed_env);
        match command {
            Some(command) => (name.or(previous.name), Some(command), args, merged_env),
            None => (
                name.or(previous.name),
                previous.command,
                previous.args,
                merged_env,
            ),
        }
    } else {
        (name, command, args, parsed_env)
    };
    file.agents.retain(|agent| agent.id != id);
    let index = index.unwrap_or(file.agents.len()).min(file.agents.len());
    file.agents.insert(
        index,
        CustomAgent {
            id: id.to_owned(),
            name,
            command,
            args,
            env,
        },
    );
    save_at(paths, &file.agents)?;
    ui::success(format!("Custom agent `{id}` saved."));
    ui::kv("File", paths.custom_agents_file().display());
    ui::note("Applies the next time the agent starts; reconnect the app to refresh its list.");
    Ok(())
}

fn remove(paths: &AppPaths, id: &str) -> Result<()> {
    let id = id.trim();
    if id.is_empty() {
        bail!("agent id cannot be empty");
    }
    let mut file = read_at(paths)?;
    let previous = file.agents.len();
    file.agents.retain(|agent| agent.id != id);
    if file.agents.len() == previous {
        bail!("no custom agent with id `{id}`");
    }
    save_at(paths, &file.agents)?;
    ui::success(format!("Custom agent `{id}` removed."));
    ui::kv("File", paths.custom_agents_file().display());
    ui::note("Reconnect the app to refresh its agent list.");
    Ok(())
}

fn validate_id(id: &str) -> Result<()> {
    if id.is_empty() {
        bail!("agent id cannot be empty");
    }
    if id.chars().any(char::is_whitespace) {
        bail!("agent id cannot contain whitespace: `{id}`");
    }
    if RESERVED_IDS.contains(&id) {
        bail!("`{id}` is a built-in agent id");
    }
    Ok(())
}

fn normalize(value: Option<String>, field: &str) -> Result<Option<String>> {
    match value.map(|value| value.trim().to_owned()) {
        Some(value) if value.is_empty() => bail!("{field} cannot be empty"),
        value => Ok(value),
    }
}

fn parse_env(entries: Vec<String>) -> Result<BTreeMap<String, String>> {
    let mut env = BTreeMap::new();
    for entry in entries {
        let Some((key, value)) = entry.split_once('=') else {
            bail!("env must be KEY=VALUE: `{entry}`");
        };
        let key = key.trim();
        if key.is_empty() || key.chars().any(char::is_whitespace) {
            bail!("invalid env key: `{key}`");
        }
        env.insert(key.to_owned(), value.to_owned());
    }
    Ok(env)
}

fn read_at(paths: &AppPaths) -> Result<CustomAgentsFile> {
    let path = paths.custom_agents_file();
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("invalid custom agents file at {}", path.display())),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(CustomAgentsFile::default()),
        Err(error) => Err(error).with_context(|| format!("failed to read {}", path.display())),
    }
}

fn save_at(paths: &AppPaths, agents: &[CustomAgent]) -> Result<()> {
    let file = CustomAgentsFile {
        agents: agents.to_vec(),
    };
    app_data::write_file_atomic(
        &paths.custom_agents_file(),
        serde_json::to_string_pretty(&file)?,
    )
}

/// Read on every use so edits apply without restarting the daemon; an invalid
/// file is ignored like before.
pub(crate) fn load_lenient() -> Vec<CustomAgent> {
    match AppPaths::discover().and_then(|paths| read_at(&paths)) {
        Ok(file) => file.agents,
        Err(error) => {
            tracing::warn!("Ignoring custom agents: {error:#}");
            Vec::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        path::PathBuf,
        time::{SystemTime, UNIX_EPOCH},
    };

    use super::*;

    fn temp_paths(name: &str) -> (AppPaths, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "agentdeck-custom-agents-{name}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        (AppPaths::new(root.clone()), root)
    }

    fn add_agent(
        paths: &AppPaths,
        id: &str,
        name: Option<&str>,
        command: Option<&str>,
        args: &[&str],
        env: &[&str],
    ) {
        add(
            paths,
            id,
            name.map(str::to_owned),
            command.map(str::to_owned),
            args.iter().map(|arg| (*arg).to_owned()).collect(),
            env.iter().map(|entry| (*entry).to_owned()).collect(),
        )
        .unwrap();
    }

    #[test]
    fn add_updates_in_place_and_remove_clears() {
        let (paths, root) = temp_paths("roundtrip");
        add_agent(
            &paths,
            "dsh",
            Some("DeepSeek Harness"),
            Some("/opt/dsh"),
            &["--profile", "acp"],
            &["API_KEY=abc=123"],
        );
        add_agent(&paths, "amp-acp", None, None, &[], &[]);
        let agents = read_at(&paths).unwrap().agents;
        assert_eq!(agents[0].id, "dsh");
        assert_eq!(agents[0].name.as_deref(), Some("DeepSeek Harness"));
        assert_eq!(agents[0].args, ["--profile", "acp"]);
        assert_eq!(
            agents[0].env.get("API_KEY").map(String::as_str),
            Some("abc=123")
        );
        assert_eq!(agents[1].id, "amp-acp");
        assert!(agents[1].command.is_none());

        // Updating only the name keeps the command, args, and env.
        add_agent(&paths, "dsh", Some("DSH"), None, &[], &[]);
        let agents = read_at(&paths).unwrap().agents;
        assert_eq!(agents[0].name.as_deref(), Some("DSH"));
        assert_eq!(agents[0].command.as_deref(), Some("/opt/dsh"));
        assert_eq!(agents[0].args, ["--profile", "acp"]);
        assert_eq!(
            agents[0].env.get("API_KEY").map(String::as_str),
            Some("abc=123")
        );

        // Updating the command replaces its args and merges new env entries.
        add_agent(
            &paths,
            "dsh",
            None,
            Some("dsh"),
            &[],
            &["BASE_URL=https://api.example"],
        );
        let agents = read_at(&paths).unwrap().agents;
        assert_eq!(agents[0].name.as_deref(), Some("DSH"));
        assert_eq!(agents[0].command.as_deref(), Some("dsh"));
        assert!(agents[0].args.is_empty());
        assert_eq!(
            agents[0].env.get("API_KEY").map(String::as_str),
            Some("abc=123")
        );
        assert_eq!(
            agents[0].env.get("BASE_URL").map(String::as_str),
            Some("https://api.example")
        );

        remove(&paths, "dsh").unwrap();
        let agents = read_at(&paths).unwrap().agents;
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, "amp-acp");
        assert!(remove(&paths, "dsh").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_reserved_and_malformed_ids() {
        let (paths, root) = temp_paths("validate");
        assert!(add(&paths, "free", None, Some("x".into()), vec![], vec![]).is_err());
        assert!(add(&paths, "a b", None, Some("x".into()), vec![], vec![]).is_err());
        assert!(add(&paths, " ", None, Some("x".into()), vec![], vec![]).is_err());
        assert!(
            add(
                &paths,
                "empty-command",
                None,
                Some("  ".into()),
                vec![],
                vec![]
            )
            .is_err()
        );
        assert!(
            add(
                &paths,
                "bad-env",
                None,
                None,
                vec![],
                vec!["NO_EQUALS".into()]
            )
            .is_err()
        );
        assert!(
            add(
                &paths,
                "empty-env-key",
                None,
                None,
                vec![],
                vec!["=val".into()]
            )
            .is_err()
        );
        assert!(
            add(
                &paths,
                "empty-name",
                Some(" ".into()),
                Some("x".into()),
                vec![],
                vec![]
            )
            .is_err()
        );
        assert!(!paths.custom_agents_file().exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn invalid_file_is_an_error_for_the_cli() {
        let (paths, root) = temp_paths("invalid");
        app_data::ensure_dir(paths.root()).unwrap();
        fs::write(paths.custom_agents_file(), "invalid json").unwrap();
        assert!(read_at(&paths).is_err());
        assert!(list(&paths, false).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn json_output_matches_the_file_format() {
        let (paths, root) = temp_paths("json");
        add_agent(
            &paths,
            "omp",
            Some("Oh My Pi"),
            Some("omp"),
            &["acp"],
            &["OMP_KEY=secret"],
        );
        let file = read_at(&paths).unwrap();
        assert_eq!(
            serde_json::to_value(&file).unwrap(),
            serde_json::json!({
                "agents": [{
                    "id": "omp",
                    "name": "Oh My Pi",
                    "command": "omp",
                    "args": ["acp"],
                    "env": {
                        "OMP_KEY": "secret"
                    }
                }]
            })
        );
        fs::remove_dir_all(root).unwrap();
    }
}
