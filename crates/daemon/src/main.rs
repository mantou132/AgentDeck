use std::sync::Arc;

use anstream::println;
use anyhow::{Context, Result};
use clap::{Args, Parser, Subcommand};
use serde::Serialize;

mod acp_agent;
mod agent_rpc;
mod app_data;
mod awake;
mod browser;
mod config;
mod custom_agents;
pub mod daemon;
mod doctor;
mod extension;
mod logger;
mod pair;
mod peer;
mod push;
mod relay;
mod remote_auth;
mod render_skills;
mod screen_capture;
mod startup_hints;
mod tasks;
mod ui;

use agent_rpc::AgentService;
use app_data::AppPaths;
use config::{ConfigOptions, DaemonConfig};

#[derive(Parser, Debug)]
#[command(
    name = "agentdeckd",
    about = "AgentDeck local daemon for ACP agents",
    version,
    args_conflicts_with_subcommands = true
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    #[command(flatten)]
    options: ServiceOptions,
}

#[derive(Args, Debug, Default)]
struct ServiceOptions {
    /// Custom pairing ID (adk1_... or plain UUID)
    #[arg(long)]
    pairing_id: Option<String>,

    /// Relay WebSocket URL (saved for subsequent starts)
    #[arg(long, value_parser = parse_relay_url)]
    relay_url: Option<String>,

    /// Comma-separated features or groups offered to clients (e.g. `basic`), or
    /// `all` (saved for subsequent starts)
    #[arg(long, value_parser = parse_features)]
    features: Option<FeatureList>,

    /// Comma-separated agent IDs allowed on this host (e.g. `free`), or `all`
    /// (saved for subsequent starts)
    #[arg(long, value_parser = parse_agents)]
    agents: Option<AgentAllowList>,
}

impl From<ServiceOptions> for ConfigOptions {
    fn from(options: ServiceOptions) -> Self {
        Self {
            relay_id: options.pairing_id,
            relay_url: options.relay_url,
            features: options.features.map(|list| list.0),
            agents: options.agents.map(|list| list.0),
        }
    }
}

/// `--features` value; `None` is `all`.
#[derive(Clone, Debug)]
struct FeatureList(Option<Vec<String>>);

/// `--agents` value; `None` is `all`.
#[derive(Clone, Debug)]
struct AgentAllowList(Option<Vec<String>>);

#[derive(Subcommand, Debug)]
enum Commands {
    /// Run the daemon directly in the foreground (default when no subcommand is
    /// given)
    Run {
        #[arg(long, hide = true)]
        background: bool,
        #[command(flatten)]
        options: ServiceOptions,
    },
    /// Register autostart service and start the daemon if not already running
    Start(ServiceOptions),
    /// Unregister autostart service and stop any running daemon process
    Stop,
    /// Restart the background daemon service
    Restart(ServiceOptions),
    /// Rotate the Pairing ID, clear local state and restore the previous
    /// service state
    Reset(ServiceOptions),
    /// Temporarily display the pairing QR code and Pairing ID
    Pair {
        /// Seconds before the pairing code auto-hides (0 disables timeout)
        #[arg(long, default_value_t = pair::DEFAULT_TIMEOUT_SECS)]
        timeout: u64,
        /// Output pairing info as JSON (non-interactive)
        #[arg(long)]
        json: bool,
    },
    /// Check daemon status
    Status {
        /// Output status as JSON
        #[arg(long)]
        json: bool,
    },
    /// Run read-only diagnostics and print a shareable report
    Doctor {
        /// Output diagnostics as JSON
        #[arg(long)]
        json: bool,
    },
    /// Manage and interact with ACP agents
    Agent {
        #[command(subcommand)]
        command: Option<AgentCommand>,
    },
    /// Configure automatic sleep prevention, or show its current status
    Awake {
        /// Sleep prevention mode (omit to show current status)
        #[arg(value_enum)]
        mode: Option<awake::Mode>,
    },
    /// Install and configure browser4agent for browser control
    ///
    /// Arguments after `--` are forwarded to browser4agent and run once.
    Browser {
        /// Arguments forwarded to browser4agent
        #[arg(last = true, allow_hyphen_values = true, value_name = "ARG")]
        args: Vec<String>,
    },
    /// Install the AgentDeck browser extension and pair it with this computer
    Extension,
}

#[derive(Subcommand, Debug)]
enum AgentCommand {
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
    /// Sign in to an ACP agent on this computer using its managed binary
    Login {
        /// Agent ID (e.g. `claude-acp`, `opencode`, `cursor`)
        agent: String,
        /// ACP auth method ID when the agent advertises multiple methods
        #[arg(long)]
        method: Option<String>,
    },
    /// Sign out of an ACP agent on this computer
    Logout {
        /// Agent ID (e.g. `claude-acp`, `opencode`, `cursor`)
        agent: String,
    },
    /// Open an ACP agent's interactive CLI using its managed binary
    Open {
        /// Agent ID (e.g. `claude-acp`, `opencode`, `cursor`, `free`)
        agent: String,
        /// Extra arguments forwarded to the agent CLI
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
}

fn parse_relay_url(value: &str) -> std::result::Result<String, String> {
    let url = reqwest::Url::parse(value).map_err(|error| error.to_string())?;
    if !matches!(url.scheme(), "ws" | "wss") || url.host_str().is_none() {
        return Err("expected a ws:// or wss:// URL with a host".into());
    }
    Ok(value.to_owned())
}

fn parse_features(value: &str) -> std::result::Result<FeatureList, String> {
    let features: Vec<String> = value
        .split(',')
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect();
    if features.is_empty() {
        return Err("expected feature or group names, or `all`".into());
    }
    if features.iter().any(|name| name == "all") {
        return Ok(FeatureList(None));
    }
    Ok(FeatureList(Some(features)))
}

fn parse_agents(value: &str) -> std::result::Result<AgentAllowList, String> {
    let agents: Vec<String> = value
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect();
    if agents.is_empty() {
        return Err("expected agent IDs (e.g. `free`), or `all`".into());
    }
    if agents.iter().any(|id| id == "all") {
        return Ok(AgentAllowList(None));
    }
    Ok(AgentAllowList(Some(agents)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusOutput {
    version: &'static str,
    running: bool,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    status_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pid: Option<u32>,
    relay_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    features: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    agents: Option<Vec<String>>,
    awake: AwakeStatusOutput,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AwakeStatusOutput {
    mode: awake::Mode,
    #[serde(skip_serializing_if = "Option::is_none")]
    on: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn build_status_output(
    paths: &AppPaths,
    status: daemon::Status,
    running_pid: Option<u32>,
    config: &DaemonConfig,
) -> StatusOutput {
    let running = matches!(status, daemon::Status::Running);
    let (status_str, status_reason) = match status {
        daemon::Status::Running => ("running", None),
        daemon::Status::Stopped(reason) => ("stopped", reason),
        daemon::Status::NotInstalled => ("not_installed", None),
    };
    let pid = running_pid.filter(|pid| *pid > 0);
    let relay_url = config.relay_url().to_owned();
    let awake_runtime = pid.and_then(|pid| awake::read_status(paths, pid, config.awake));
    let awake = AwakeStatusOutput {
        mode: config.awake,
        on: awake_runtime.as_ref().map(|status| status.on),
        error: awake_runtime.and_then(|status| status.error),
    };

    StatusOutput {
        version: env!("CARGO_PKG_VERSION"),
        running,
        status: status_str,
        status_reason,
        pid,
        relay_url,
        features: config.features.clone(),
        agents: config.agents.clone(),
        awake,
    }
}

async fn print_daemon_status(paths: &AppPaths) -> Result<()> {
    let status = daemon::daemon_status()?;
    let running_pid = daemon::InstanceLock::check_running_at(&paths.lock_file())?;
    let config = DaemonConfig::read(paths)?;
    print_daemon_info(&config, Some((status, running_pid))).await;
    Ok(())
}

fn print_daemon_status_json(paths: &AppPaths) -> Result<()> {
    let status = daemon::daemon_status()?;
    let running_pid = daemon::InstanceLock::check_running_at(&paths.lock_file())?;
    let config = DaemonConfig::read(paths)?;
    let output = build_status_output(paths, status, running_pid, &config);
    std::println!("{}", serde_json::to_string_pretty(&output)?);
    Ok(())
}

async fn print_daemon_info(config: &DaemonConfig, status: Option<(daemon::Status, Option<u32>)>) {
    println!(
        "{} {}",
        ui::cyan("AgentDeck Daemon"),
        ui::dim(format!("v{}", env!("CARGO_PKG_VERSION")))
    );
    if let Some((status, pid)) = status {
        let status_desc = match status {
            daemon::Status::Running => ui::green(format!("● {status}")),
            daemon::Status::Stopped(_) => ui::yellow(format!("○ {status}")),
            daemon::Status::NotInstalled => ui::red(format!("× {status}")),
        };
        let pid_str = if let Some(pid) = pid.filter(|pid| *pid > 0) {
            format!(" {}", ui::dim(format!("(PID: {pid})")))
        } else {
            String::new()
        };
        ui::kv("Service", format!("{status_desc}{pid_str}"));
    }
    ui::kv("Keep awake", config.awake.summary());
    ui::kv("Relay URL", ui::underline(config.relay_url()));
    if let Some(features) = &config.features {
        ui::kv("Features", features.join(", "));
    }
    if let Some(agents) = &config.agents {
        ui::kv("Agents", agents.join(", "));
    }
    if config.pairing_id().is_some() {
        ui::kv("Pairing", ui::dim("hidden; run `agentdeckd pair` to show"));
    } else {
        ui::kv(
            "Pairing",
            ui::dim("not initialized; run `agentdeckd start`"),
        );
    }
    if let Some(hint) = startup_hints::next(config).await {
        ui::note(hint);
    }
}

async fn shutdown_signal() -> Result<()> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm =
            signal(SignalKind::terminate()).context("failed to install SIGTERM handler")?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => {
                result.context("failed to listen for Ctrl+C")?;
            }
            _ = sigterm.recv() => {}
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c()
            .await
            .context("failed to listen for Ctrl+C")
    }
}

/// Re-launch without a console and exit. Task Scheduler starts a console
/// subsystem process; hiding the window still flashes. Spawning with
/// `CREATE_NO_WINDOW` keeps the long-lived daemon invisible.
#[cfg(windows)]
fn spawn_background_daemon() -> Result<()> {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let exe = std::env::current_exe().context("failed to get current executable path")?;
    Command::new(exe)
        .arg("run")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .context("failed to spawn background daemon")?;
    Ok(())
}

async fn run_daemon(paths: &AppPaths, options: &ConfigOptions) -> Result<()> {
    // Ensure runtime singleton
    let _instance_lock =
        daemon::InstanceLock::acquire_at(&paths.lock_file()).context("cannot start daemon")?;
    logger::init(paths).context("cannot initialize logging")?;

    tracing::info!("Starting AgentDeck daemon v{}", env!("CARGO_PKG_VERSION"));

    let was_uninitialized = DaemonConfig::read(paths)?.pairing_id().is_none();
    let config = DaemonConfig::load_or_init(paths, options)?;
    render_skills::init_features(config.features.clone());
    acp_agent::init_allowed_agents(config.agents.clone());
    let _awake_monitor = awake::Monitor::start(paths)?;
    let relay_id = config.relay_id();

    let service = Arc::new(AgentService::with_paths(paths));

    tracing::info!("Connecting to Relay");

    let tasks = service.init_tasks(paths.clone());
    let remote_manager = relay::start(paths, config.relay_url(), relay_id, &service)
        .context("failed to start Relay remote peer manager")?;
    tasks.start(remote_manager);

    print_daemon_info(&config, None).await;

    let interrupted = if was_uninitialized && options.relay_id.is_none() && pair::is_interactive() {
        pair::show_interactive(paths, &config, pair::DEFAULT_TIMEOUT_SECS).await?
            == pair::PairOutcome::Interrupted
    } else {
        false
    };

    if !interrupted {
        shutdown_signal().await?;
    }
    println!("\n{}", ui::dim("Shutting down AgentDeck daemon..."));
    tracing::info!("Shutting down AgentDeck daemon...");
    service.shutdown().await;
    tracing::info!("AgentDeck daemon stopped");

    Ok(())
}

fn main() -> Result<()> {
    if let Some(code) = remote_auth::maybe_run_browser_interceptor() {
        std::process::exit(code);
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("failed to build tokio runtime")?
        .block_on(async_main())
}

async fn async_main() -> Result<()> {
    let cli = Cli::parse();
    let paths = AppPaths::discover()?;

    match cli.command {
        None => {
            let options = ConfigOptions::from(cli.options);
            run_daemon(&paths, &options).await?;
        }
        Some(Commands::Run {
            background,
            options,
        }) => {
            #[cfg(windows)]
            if background {
                spawn_background_daemon()?;
                return Ok(());
            }
            #[cfg(not(windows))]
            let _ = background;
            let options = ConfigOptions::from(options);
            run_daemon(&paths, &options).await?;
        }
        Some(Commands::Start(options)) => {
            let options = ConfigOptions::from(options);
            if (options.relay_id.is_some()
                || options.relay_url.is_some()
                || options.features.is_some()
                || options.agents.is_some())
                && daemon::InstanceLock::check_running()?.is_some()
            {
                anyhow::bail!(
                    "daemon is already running; use `agentdeckd restart` with these options to \
                     change its settings"
                );
            }
            let was_uninitialized = DaemonConfig::read(&paths)?.pairing_id().is_none();
            let config = DaemonConfig::load_or_init(&paths, &options)?;
            daemon::start_daemon()?;
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            print_daemon_info(&config, None).await;
            if was_uninitialized && options.relay_id.is_none() && pair::is_interactive() {
                let _ = pair::show_interactive(&paths, &config, pair::DEFAULT_TIMEOUT_SECS).await?;
            }
        }
        Some(Commands::Stop) => {
            daemon::stop_daemon()?;
            ui::note("AgentDeck daemon service stopped.");
        }
        Some(Commands::Restart(options)) => {
            let options = ConfigOptions::from(options);
            let config = DaemonConfig::load_or_init(&paths, &options)?;
            daemon::restart_daemon()?;
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            print_daemon_info(&config, None).await;
        }
        Some(Commands::Reset(options)) => {
            let options = ConfigOptions::from(options);
            let previous_status = daemon::reset_daemon(&paths, &options)?;
            println!("{}: {previous_status}", ui::bold("Previous service"));
            ui::success(
                "Reset complete. Cleared local connection state, logs and temporary downloads.",
            );
            println!("Pair your devices again with `agentdeckd pair`.\n");
            print_daemon_status(&paths).await?;
            if options.relay_id.is_none() && pair::is_interactive() {
                let config = DaemonConfig::read(&paths)?;
                let _ = pair::show_interactive(&paths, &config, pair::DEFAULT_TIMEOUT_SECS).await?;
            }
        }
        Some(Commands::Pair { timeout, json }) => {
            pair::run_command(&paths, timeout, json).await?;
        }
        Some(Commands::Awake { mode }) => {
            awake::run_command(&paths, mode).await?;
        }
        Some(Commands::Browser { args }) => {
            let code = browser::run_command(&paths, &args).await?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Some(Commands::Extension) => {
            extension::run_command(&paths).await?;
        }
        Some(Commands::Status { json }) => {
            if json {
                print_daemon_status_json(&paths)?;
            } else {
                print_daemon_status(&paths).await?;
            }
        }
        Some(Commands::Doctor { json }) => {
            doctor::run(&paths, json).await?;
        }
        Some(Commands::Agent { command }) => {
            match command.unwrap_or(AgentCommand::List { json: false }) {
                AgentCommand::List { json } => custom_agents::list(&paths, json)?,
                AgentCommand::Add {
                    id,
                    name,
                    command,
                    args,
                    env,
                } => custom_agents::add(&paths, &id, name, command, args, env)?,
                AgentCommand::Remove { id } => custom_agents::remove(&paths, &id)?,
                AgentCommand::Login { agent, method } => {
                    acp_agent::login_agent(&agent, method.as_deref()).await?;
                }
                AgentCommand::Logout { agent } => {
                    acp_agent::logout_agent(&agent).await?;
                }
                AgentCommand::Open { agent, args } => {
                    acp_agent::open_agent(&agent, &args).await?;
                }
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pair_command_parses() {
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "pair"]).unwrap().command,
            Some(Commands::Pair {
                timeout: pair::DEFAULT_TIMEOUT_SECS,
                json: false,
            })
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "pair", "--timeout", "60"])
                .unwrap()
                .command,
            Some(Commands::Pair {
                timeout: 60,
                json: false,
            })
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "pair", "--timeout", "0", "--json"])
                .unwrap()
                .command,
            Some(Commands::Pair {
                timeout: 0,
                json: true,
            })
        ));
    }

    #[test]
    fn browser_command_parses_forwarded_args() {
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "browser"]).unwrap().command,
            Some(Commands::Browser { args }) if args.is_empty()
        ));

        let cli = Cli::try_parse_from([
            "agentdeckd",
            "browser",
            "--",
            "--tool",
            "list_tabs",
            "--input",
            r#"{"tab_id":1}"#,
        ])
        .unwrap();
        let Some(Commands::Browser { args }) = cli.command else {
            panic!("expected browser command");
        };
        assert_eq!(args, ["--tool", "list_tabs", "--input", r#"{"tab_id":1}"#]);

        // Without `--` daemon flags stay daemon flags, so `--help` is not
        // forwarded.
        assert!(Cli::try_parse_from(["agentdeckd", "browser", "--tool", "list_tabs"]).is_err());
        assert!(Cli::try_parse_from(["agentdeckd", "browser", "--help"]).is_err());
    }

    #[test]
    fn run_background_flag_is_hidden_but_parses() {
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "run"]).unwrap().command,
            Some(Commands::Run {
                background: false,
                ..
            })
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "run", "--background"])
                .unwrap()
                .command,
            Some(Commands::Run {
                background: true,
                ..
            })
        ));

        let help = Cli::try_parse_from(["agentdeckd", "run", "--help"]).unwrap_err();
        assert!(!help.to_string().contains("--background"));
    }

    #[test]
    fn awake_commands_parse() {
        for (arg, expected) in [
            ("always", awake::Mode::Always),
            ("plugged", awake::Mode::Plugged),
            ("on", awake::Mode::Plugged),
            ("active", awake::Mode::Active),
            ("never", awake::Mode::Never),
            ("off", awake::Mode::Never),
        ] {
            assert!(matches!(
                Cli::try_parse_from(["agentdeckd", "awake", arg])
                    .unwrap()
                    .command,
                Some(Commands::Awake { mode: Some(mode) }) if mode == expected
            ));
        }
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "awake"])
                .unwrap()
                .command,
            Some(Commands::Awake { mode: None })
        ));
        assert!(Cli::try_parse_from(["agentdeckd", "awake", "status"]).is_err());
        assert!(Cli::try_parse_from(["agentdeckd", "awake", "invalid"]).is_err());
    }

    #[test]
    fn agent_commands_parse() {
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "agent"])
                .unwrap()
                .command,
            Some(Commands::Agent { command: None })
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "agent", "list"])
                .unwrap()
                .command,
            Some(Commands::Agent {
                command: Some(AgentCommand::List { json: false })
            })
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "agent", "list", "--json"])
                .unwrap()
                .command,
            Some(Commands::Agent {
                command: Some(AgentCommand::List { json: true })
            })
        ));
        let cli = Cli::try_parse_from([
            "agentdeckd",
            "agent",
            "add",
            "dsh",
            "--name",
            "DeepSeek Harness",
            "--command",
            "dsh",
            "--arg",
            "--profile",
            "--arg",
            "acp",
            "--env",
            "API_KEY=secret",
        ])
        .unwrap();
        let Some(Commands::Agent {
            command:
                Some(AgentCommand::Add {
                    id,
                    name,
                    command,
                    args,
                    env,
                }),
        }) = cli.command
        else {
            panic!("expected agent add");
        };
        assert_eq!(id, "dsh");
        assert_eq!(name.as_deref(), Some("DeepSeek Harness"));
        assert_eq!(command.as_deref(), Some("dsh"));
        assert_eq!(args, ["--profile", "acp"]);
        assert_eq!(env, ["API_KEY=secret"]);
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "agent", "remove", "dsh"])
                .unwrap()
                .command,
            Some(Commands::Agent {
                command: Some(AgentCommand::Remove { .. })
            })
        ));
        // `--arg` only makes sense together with `--command`.
        assert!(
            Cli::try_parse_from(["agentdeckd", "agent", "add", "dsh", "--arg", "acp"]).is_err()
        );
    }

    #[test]
    fn service_options_only_apply_to_service_commands() {
        let extract = |cli: Cli| match cli.command {
            None => cli.options,
            Some(
                Commands::Run { options, .. }
                | Commands::Start(options)
                | Commands::Restart(options)
                | Commands::Reset(options),
            ) => options,
            other => panic!("unexpected command: {other:?}"),
        };

        for args in [
            vec![
                "agentdeckd",
                "--relay-url",
                "ws://localhost:8080/ws",
                "--pairing-id",
                "test-id",
            ],
            vec![
                "agentdeckd",
                "run",
                "--relay-url",
                "ws://localhost:8080/ws",
                "--pairing-id",
                "test-id",
            ],
            vec![
                "agentdeckd",
                "start",
                "--relay-url",
                "ws://localhost:8080/ws",
                "--pairing-id",
                "test-id",
            ],
            vec![
                "agentdeckd",
                "restart",
                "--relay-url",
                "ws://localhost:8080/ws",
                "--pairing-id",
                "test-id",
            ],
            vec![
                "agentdeckd",
                "reset",
                "--relay-url",
                "ws://localhost:8080/ws",
                "--pairing-id",
                "test-id",
            ],
        ] {
            let options = extract(Cli::try_parse_from(args).unwrap());
            assert_eq!(options.relay_url.as_deref(), Some("ws://localhost:8080/ws"));
            assert_eq!(options.pairing_id.as_deref(), Some("test-id"));
        }

        // Top-level options conflict with subcommands.
        assert!(
            Cli::try_parse_from([
                "agentdeckd",
                "--relay-url",
                "ws://localhost:8080/ws",
                "start"
            ])
            .is_err()
        );

        let features =
            |value| Cli::try_parse_from(["agentdeckd", "start", "--features", value]).map(extract);
        assert_eq!(
            features("basic, job").unwrap().features.unwrap().0,
            Some(vec!["basic".to_string(), "job".to_string()])
        );
        assert_eq!(features("all").unwrap().features.unwrap().0, None);
        assert!(features(",").is_err());
        for url in ["https://example.com/ws", "not-a-url", "ws://"] {
            assert!(Cli::try_parse_from(["agentdeckd", "--relay-url", url]).is_err());
        }

        for command in [
            "stop",
            "pair",
            "status",
            "agent",
            "awake",
            "browser",
            "extension",
        ] {
            let help = Cli::try_parse_from(["agentdeckd", command, "--help"]).unwrap_err();
            assert_eq!(help.kind(), clap::error::ErrorKind::DisplayHelp);
            assert!(!help.to_string().contains("--relay-url"));
            assert!(!help.to_string().contains("--pairing-id"));
            assert!(!help.to_string().contains("--features"));

            for (option, value) in [
                ("--pairing-id", "test-id"),
                ("--relay-url", "ws://localhost:8080/ws"),
                ("--features", "basic"),
            ] {
                assert!(
                    Cli::try_parse_from(["agentdeckd", command, option, value]).is_err(),
                    "{command} should reject {option}"
                );
            }
        }
    }

    #[test]
    fn login_logout_open_commands_parse() {
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "agent", "login", "claude-acp"])
                .unwrap()
                .command,
            Some(Commands::Agent {
                command: Some(AgentCommand::Login { agent, method: None })
            }) if agent == "claude-acp"
        ));
        assert!(matches!(
            Cli::try_parse_from([
                "agentdeckd",
                "agent",
                "login",
                "claude-acp",
                "--method",
                "claude-ai-login",
            ])
            .unwrap()
            .command,
            Some(Commands::Agent {
                command: Some(AgentCommand::Login {
                    agent,
                    method: Some(method)
                })
            }) if agent == "claude-acp" && method == "claude-ai-login"
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "agent", "logout", "claude-acp"])
                .unwrap()
                .command,
            Some(Commands::Agent {
                command: Some(AgentCommand::Logout { agent })
            }) if agent == "claude-acp"
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "agent", "open", "claude-acp", "--version"])
                .unwrap()
                .command,
            Some(Commands::Agent {
                command: Some(AgentCommand::Open { agent, args })
            }) if agent == "claude-acp" && args == vec!["--version"]
        ));
        // Top-level login/logout/open are removed.
        for old in ["login", "logout", "open"] {
            assert!(Cli::try_parse_from(["agentdeckd", old, "claude-acp"]).is_err());
        }
    }

    #[test]
    fn status_json_flag_parses() {
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "status"])
                .unwrap()
                .command,
            Some(Commands::Status { json: false })
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "status", "--json"])
                .unwrap()
                .command,
            Some(Commands::Status { json: true })
        ));
    }

    #[test]
    fn doctor_json_flag_parses() {
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "doctor"])
                .unwrap()
                .command,
            Some(Commands::Doctor { json: false })
        ));
        assert!(matches!(
            Cli::try_parse_from(["agentdeckd", "doctor", "--json"])
                .unwrap()
                .command,
            Some(Commands::Doctor { json: true })
        ));
    }

    #[test]
    fn status_output_serializes_running_and_uninitialized_states() {
        let root = std::env::temp_dir().join(format!(
            "agentdeck-status-json-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let paths = AppPaths::new(root.clone());

        // Uninitialized config stays read-only and omits pairing fields.
        let empty_config = DaemonConfig::read(&paths).unwrap();
        let uninit = serde_json::to_value(build_status_output(
            &paths,
            daemon::Status::NotInstalled,
            None,
            &empty_config,
        ))
        .unwrap();
        assert!(!paths.config_file().exists());
        assert_eq!(uninit["running"], false);
        assert_eq!(uninit["status"], "not_installed");
        assert_eq!(uninit["relayUrl"], config::DEFAULT_RELAY_URL);
        assert_eq!(uninit["awake"], serde_json::json!({ "mode": "never" }));
        assert!(uninit.get("pid").is_none());
        assert!(uninit.get("pairingId").is_none());
        assert!(uninit.get("pairingUri").is_none());

        // Running daemon with awake runtime status and custom relay/features.
        DaemonConfig::load_or_init(
            &paths,
            &ConfigOptions {
                relay_id: Some("adk1_test".into()),
                relay_url: Some("wss://relay.example/ws".into()),
                features: Some(Some(vec!["basic".into()])),
                agents: None,
            },
        )
        .unwrap();
        let config = DaemonConfig::set_awake(&paths, awake::Mode::Plugged).unwrap();
        let pid = 4242;
        std::fs::write(
            paths.awake_status_file(),
            serde_json::to_string(&awake::Status {
                pid,
                mode: awake::Mode::Plugged,
                on: true,
                error: None,
                updated: 1,
            })
            .unwrap(),
        )
        .unwrap();
        let running = serde_json::to_value(build_status_output(
            &paths,
            daemon::Status::Running,
            Some(pid),
            &config,
        ))
        .unwrap();
        assert_eq!(running["running"], true);
        assert_eq!(running["status"], "running");
        assert_eq!(running["pid"], pid);
        assert_eq!(running["relayUrl"], "wss://relay.example/ws");
        assert!(running.get("pairingId").is_none());
        assert!(running.get("pairingUri").is_none());
        assert_eq!(running["features"], serde_json::json!(["basic"]));
        assert_eq!(
            running["awake"],
            serde_json::json!({ "mode": "plugged", "on": true })
        );

        let stopped = serde_json::to_value(build_status_output(
            &paths,
            daemon::Status::Stopped(Some("disabled".into())),
            None,
            &config,
        ))
        .unwrap();
        assert_eq!(stopped["running"], false);
        assert_eq!(stopped["status"], "stopped");
        assert_eq!(stopped["statusReason"], "disabled");

        let _ = std::fs::remove_dir_all(&root);
    }
}
