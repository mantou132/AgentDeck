//! Read-only diagnostics for `agentdeckd doctor`.
//!
//! Every check runs in isolation with strict timeouts and never mutates
//! configuration, lock files, services, or managed agents. Output is redacted
//! so users can paste it directly into bug reports.

use std::{
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};

use anstream::println;
use anyhow::Result;
use serde::Serialize;
use tokio::process::Command;

use crate::{
    acp_agent,
    app_data::AppPaths,
    awake,
    config::{DEFAULT_RELAY_URL, DaemonConfig},
    custom_agents, daemon,
    relay::encryption,
    screen_capture, ui,
};

const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
const RELAY_TIMEOUT: Duration = Duration::from_secs(5);
const BROWSER_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const LOG_TAIL_BYTES: u64 = 64 * 1024;
const MAX_LOG_ISSUES: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum CheckStatus {
    Ok,
    Warn,
    Fail,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CheckResult {
    pub id: &'static str,
    pub label: &'static str,
    pub status: CheckStatus,
    pub summary: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub details: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DoctorReport {
    pub version: &'static str,
    pub os: &'static str,
    pub arch: &'static str,
    pub checks: Vec<CheckResult>,
}

impl DoctorReport {
    fn counts(&self) -> (usize, usize, usize) {
        let mut ok = 0;
        let mut warn = 0;
        let mut fail = 0;
        for check in &self.checks {
            match check.status {
                CheckStatus::Ok => ok += 1,
                CheckStatus::Warn => warn += 1,
                CheckStatus::Fail => fail += 1,
            }
        }
        (ok, warn, fail)
    }
}

pub(crate) async fn run(paths: &AppPaths, json: bool) -> Result<()> {
    let report = collect(paths).await;
    if json {
        std::println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        print_report(&report);
    }
    Ok(())
}

async fn collect(paths: &AppPaths) -> DoctorReport {
    let redactor = Redactor::from_env();
    let expected_exe = daemon::service_program().ok();

    let env_check = check_environment(paths, expected_exe.as_deref(), &redactor);
    let (process_check, running_pid) = check_process(paths, &redactor);
    let service_check =
        check_service(expected_exe.as_deref(), running_pid.is_some(), &redactor).await;
    let (config_check, config) = check_config(paths, running_pid, &redactor);

    let relay_url = config
        .as_ref()
        .map(|cfg| cfg.relay_url().to_owned())
        .unwrap_or_else(|| DEFAULT_RELAY_URL.to_owned());
    let offers_desktop = config.as_ref().is_none_or(|cfg| {
        cfg.features
            .as_ref()
            .is_none_or(|list| list.iter().any(|item| item == "desktop"))
    });

    let (relay_check, agents_check) = tokio::join!(
        check_relay(&relay_url, &redactor),
        check_agents(paths, offers_desktop, &redactor),
    );
    let logs_check = check_logs(paths, &redactor);

    DoctorReport {
        version: env!("CARGO_PKG_VERSION"),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        checks: vec![
            env_check,
            process_check,
            service_check,
            config_check,
            relay_check,
            agents_check,
            logs_check,
        ],
    }
}

fn print_report(report: &DoctorReport) {
    println!(
        "{} {} {}",
        ui::cyan("AgentDeck Doctor"),
        ui::dim(format!("v{}", report.version)),
        ui::dim(format!("({}/{})", report.os, report.arch))
    );
    println!();

    for check in &report.checks {
        let icon = match check.status {
            CheckStatus::Ok => ui::green("✔"),
            CheckStatus::Warn => ui::warn("!"),
            CheckStatus::Fail => ui::red("✖"),
        };
        let label = format!("{:12}", check.label);
        println!("{icon} {}  {}", ui::bold(label), check.summary);
        for detail in &check.details {
            println!("    {}", ui::dim(detail));
        }
    }

    let (ok, warn, fail) = report.counts();
    println!();
    let warn_text = format!("{warn} warning{}", if warn == 1 { "" } else { "s" });
    let fail_text = format!("{fail} failed");
    println!(
        "{}: {}, {}, {}",
        ui::bold("Summary"),
        ui::green(format!("{ok} passed")),
        if warn > 0 {
            ui::warn(warn_text)
        } else {
            ui::dim(warn_text)
        },
        if fail > 0 {
            ui::red(fail_text)
        } else {
            ui::dim(fail_text)
        }
    );
    println!(
        "{}",
        ui::dim("Safe to share in bug reports (secrets and home paths are redacted).")
    );
}

fn check_environment(
    paths: &AppPaths,
    service_exe: Option<&Path>,
    redactor: &Redactor,
) -> CheckResult {
    let mut details = Vec::new();
    let mut status = CheckStatus::Ok;
    let mut problems = Vec::new();

    match std::env::current_exe() {
        Ok(exe) => {
            details.push(format!("executable: {}", redactor.path(&exe)));
            if let Some(stable) = service_exe {
                if !paths_match(&exe, stable) {
                    details.push(format!("service target: {}", redactor.path(stable)));
                }
                if !stable.is_file() {
                    status = CheckStatus::Fail;
                    problems.push("resolved service executable is missing");
                }
            }
        }
        Err(error) => {
            status = CheckStatus::Fail;
            problems.push("failed to resolve current executable");
            details.push(format!("error: {}", redactor.text(&error.to_string())));
        }
    }

    let root = paths.root();
    details.push(format!("data dir: {}", redactor.path(root)));
    match fs::metadata(root) {
        Ok(meta) if !meta.is_dir() => {
            status = CheckStatus::Fail;
            problems.push("data path exists but is not a directory");
        }
        Ok(meta) if meta.permissions().readonly() => {
            status = worst(status, CheckStatus::Fail);
            problems.push("data directory is read-only");
        }
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {
            status = worst(status, CheckStatus::Warn);
            problems.push("data directory not initialized yet");
        }
        Err(error) => {
            status = CheckStatus::Fail;
            problems.push("cannot access data directory");
            details.push(format!("error: {}", redactor.text(&error.to_string())));
        }
    }

    let summary = if problems.is_empty() {
        "executable and data directory ready".into()
    } else {
        problems.join("; ")
    };

    CheckResult {
        id: "environment",
        label: "Environment",
        status,
        summary,
        details,
    }
}

fn check_process(paths: &AppPaths, redactor: &Redactor) -> (CheckResult, Option<u32>) {
    let lock_path = paths.lock_file();
    if !lock_path.exists() {
        return (
            CheckResult {
                id: "process",
                label: "Process",
                status: CheckStatus::Warn,
                summary: "not running (no lock file)".into(),
                details: vec![format!("lock file: {}", redactor.path(&lock_path))],
            },
            None,
        );
    }

    if let Err(error) = OpenOptions::new().read(true).write(true).open(&lock_path) {
        return (
            CheckResult {
                id: "process",
                label: "Process",
                status: CheckStatus::Fail,
                summary: format!("cannot inspect lock file ({})", error.kind()),
                details: vec![
                    format!("lock file: {}", redactor.path(&lock_path)),
                    format!("error: {}", redactor.text(&error.to_string())),
                ],
            },
            None,
        );
    }

    match daemon::InstanceLock::check_running_at(&lock_path) {
        Ok(Some(0)) => (
            CheckResult {
                id: "process",
                label: "Process",
                status: CheckStatus::Fail,
                summary: "lock is held, but PID could not be read from lock file".into(),
                details: vec![format!("lock file: {}", redactor.path(&lock_path))],
            },
            Some(0),
        ),
        Ok(Some(pid)) => (
            CheckResult {
                id: "process",
                label: "Process",
                status: CheckStatus::Ok,
                summary: format!("running (PID {pid})"),
                details: Vec::new(),
            },
            Some(pid),
        ),
        Ok(None) => (
            CheckResult {
                id: "process",
                label: "Process",
                status: CheckStatus::Warn,
                summary: "not running (lock file present but unlocked)".into(),
                details: vec![format!("lock file: {}", redactor.path(&lock_path))],
            },
            None,
        ),
        Err(error) => (
            CheckResult {
                id: "process",
                label: "Process",
                status: CheckStatus::Fail,
                summary: "failed to check instance lock".into(),
                details: vec![
                    format!("lock file: {}", redactor.path(&lock_path)),
                    format!("error: {}", redactor.text(&format!("{error:#}"))),
                ],
            },
            None,
        ),
    }
}

async fn check_service(
    expected_exe: Option<&Path>,
    process_running: bool,
    redactor: &Redactor,
) -> CheckResult {
    let mut result = check_service_platform(expected_exe, redactor).await;
    if process_running && result.status != CheckStatus::Ok {
        result.details.push(
            "note: daemon process is running (possibly in foreground or outside the service \
             manager)"
                .into(),
        );
    }
    result
}

#[cfg(target_os = "windows")]
async fn check_service_platform(expected_exe: Option<&Path>, redactor: &Redactor) -> CheckResult {
    let output = match run_command_timeout(
        "schtasks",
        &["/query", "/tn", "AgentDeck Daemon", "/xml"],
        COMMAND_TIMEOUT,
    )
    .await
    {
        Ok(output) => output,
        Err(error) => {
            return CheckResult {
                id: "service",
                label: "Service",
                status: CheckStatus::Fail,
                summary: "failed to query Windows Task Scheduler".into(),
                details: vec![redactor.text(&error)],
            };
        }
    };

    if !output.status.success() {
        return CheckResult {
            id: "service",
            label: "Service",
            status: CheckStatus::Warn,
            summary: "scheduled task not registered (run `agentdeckd start`)".into(),
            details: vec![format!("exit code: {}", output.status)],
        };
    }

    let xml = decode_utf16_or_utf8(&output.stdout);
    let info = parse_windows_task_xml(&xml);
    evaluate_windows_task(&info, expected_exe, redactor)
}

#[cfg(target_os = "macos")]
async fn check_service_platform(expected_exe: Option<&Path>, redactor: &Redactor) -> CheckResult {
    let Some(home) = dirs::home_dir() else {
        return CheckResult {
            id: "service",
            label: "Service",
            status: CheckStatus::Fail,
            summary: "cannot resolve home directory to inspect LaunchAgent".into(),
            details: Vec::new(),
        };
    };
    let plist_path = home.join("Library/LaunchAgents/com.agentdeck.daemon.plist");
    let plist = match fs::read_to_string(&plist_path) {
        Ok(content) => content,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return CheckResult {
                id: "service",
                label: "Service",
                status: CheckStatus::Warn,
                summary: "LaunchAgent not installed (run `agentdeckd start`)".into(),
                details: vec![format!("plist: {}", redactor.path(&plist_path))],
            };
        }
        Err(error) => {
            return CheckResult {
                id: "service",
                label: "Service",
                status: CheckStatus::Fail,
                summary: "failed to read LaunchAgent plist".into(),
                details: vec![
                    format!("plist: {}", redactor.path(&plist_path)),
                    format!("error: {}", redactor.text(&error.to_string())),
                ],
            };
        }
    };

    let info = parse_launchd_plist(&plist);
    let target = format!("gui/{}/com.agentdeck.daemon", unsafe { libc::getuid() });
    let loaded = match run_command_timeout("launchctl", &["print", &target], COMMAND_TIMEOUT).await
    {
        Ok(output) => Ok(output.status.success()),
        Err(error) => Err(error),
    };

    evaluate_launchd_service(&plist_path, &info, loaded, expected_exe, redactor)
}

#[cfg(target_os = "linux")]
async fn check_service_platform(expected_exe: Option<&Path>, redactor: &Redactor) -> CheckResult {
    let unit_path = dirs::config_dir()
        .map(|dir| dir.join("systemd/user/com.agentdeck.daemon.service"))
        .or_else(|| {
            dirs::home_dir()
                .map(|home| home.join(".config/systemd/user/com.agentdeck.daemon.service"))
        });

    let Some(unit_path) = unit_path else {
        return CheckResult {
            id: "service",
            label: "Service",
            status: CheckStatus::Fail,
            summary: "cannot resolve systemd user unit directory".into(),
            details: Vec::new(),
        };
    };

    let unit = match fs::read_to_string(&unit_path) {
        Ok(content) => content,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return CheckResult {
                id: "service",
                label: "Service",
                status: CheckStatus::Warn,
                summary: "systemd user service not installed (run `agentdeckd start`)".into(),
                details: vec![format!("unit: {}", redactor.path(&unit_path))],
            };
        }
        Err(error) => {
            return CheckResult {
                id: "service",
                label: "Service",
                status: CheckStatus::Fail,
                summary: "failed to read systemd user unit".into(),
                details: vec![
                    format!("unit: {}", redactor.path(&unit_path)),
                    format!("error: {}", redactor.text(&error.to_string())),
                ],
            };
        }
    };

    let info = parse_systemd_unit(&unit);
    let enabled = run_command_timeout(
        "systemctl",
        &["--user", "is-enabled", "com.agentdeck.daemon.service"],
        COMMAND_TIMEOUT,
    )
    .await
    .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned());

    let active = run_command_timeout(
        "systemctl",
        &["--user", "is-active", "com.agentdeck.daemon.service"],
        COMMAND_TIMEOUT,
    )
    .await
    .map(|output| {
        let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        if text.is_empty() {
            String::from_utf8_lossy(&output.stderr).trim().to_owned()
        } else {
            text
        }
    });

    evaluate_systemd_service(&unit_path, &info, enabled, active, expected_exe, redactor)
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
async fn check_service_platform(_expected_exe: Option<&Path>, _redactor: &Redactor) -> CheckResult {
    CheckResult {
        id: "service",
        label: "Service",
        status: CheckStatus::Warn,
        summary: "autostart service inspection is not supported on this OS".into(),
        details: Vec::new(),
    }
}

fn check_config(
    paths: &AppPaths,
    running_pid: Option<u32>,
    redactor: &Redactor,
) -> (CheckResult, Option<DaemonConfig>) {
    let config_path = paths.config_file();
    if !config_path.exists() {
        return (
            CheckResult {
                id: "config",
                label: "Config",
                status: CheckStatus::Warn,
                summary: "not initialized yet (run `agentdeckd start`)".into(),
                details: vec![format!("file: {}", redactor.path(&config_path))],
            },
            None,
        );
    }

    let config = match DaemonConfig::read(paths) {
        Ok(config) => config,
        Err(error) => {
            return (
                CheckResult {
                    id: "config",
                    label: "Config",
                    status: CheckStatus::Fail,
                    summary: "invalid daemon configuration".into(),
                    details: vec![
                        format!("file: {}", redactor.path(&config_path)),
                        format!("error: {}", redactor.text(&format!("{error:#}"))),
                    ],
                },
                None,
            );
        }
    };

    let mut status = CheckStatus::Ok;
    let mut issues = Vec::new();
    let mut details = Vec::new();

    match config.pairing_id() {
        Some(id) if id.starts_with("adk1_") => {
            details.push("pairing ID: configured (E2EE adk1_)".into());
        }
        Some(id) if encryption::is_plain_id(id) => {
            status = worst(status, CheckStatus::Warn);
            issues.push("legacy unencrypted UUID pairing ID");
            details
                .push("pairing ID: legacy UUID (run `agentdeckd reset` to upgrade to E2EE)".into());
        }
        Some(_) => {
            status = worst(status, CheckStatus::Warn);
            issues.push("unrecognized pairing ID format");
            details.push("pairing ID: configured (non-standard format)".into());
        }
        None => {
            status = worst(status, CheckStatus::Warn);
            issues.push("pairing ID not initialized");
            details.push("pairing ID: not set".into());
        }
    }

    let relay_url = config.relay_url();
    if relay_url == DEFAULT_RELAY_URL {
        details.push(format!("relay: default ({relay_url})"));
    } else {
        details.push(format!("relay: custom ({})", sanitize_relay_url(relay_url)));
    }

    match &config.features {
        Some(features) => details.push(format!("features: {}", features.join(", "))),
        None => details.push("features: all".into()),
    }

    match &config.agents {
        Some(agents) => details.push(format!("agents: {}", agents.join(", "))),
        None => details.push("agents: all".into()),
    }

    details.push(format!("awake: {}", config.awake.summary()));
    if let Some(pid) = running_pid.filter(|pid| *pid > 0)
        && let Some(awake_status) = awake::read_status(paths, pid, config.awake)
        && let Some(error) = awake_status.error
    {
        status = worst(status, CheckStatus::Warn);
        issues.push("keep-awake reported an error");
        details.push(format!("awake error: {}", redactor.text(&error)));
    }

    let summary = if issues.is_empty() {
        "valid".into()
    } else {
        issues.join("; ")
    };

    (
        CheckResult {
            id: "config",
            label: "Config",
            status,
            summary,
            details,
        },
        Some(config),
    )
}

async fn check_relay(relay_url: &str, redactor: &Redactor) -> CheckResult {
    let is_default = relay_url == DEFAULT_RELAY_URL;
    let Some(health_url) = relay_health_url(relay_url) else {
        return CheckResult {
            id: "relay",
            label: "Relay",
            status: CheckStatus::Fail,
            summary: "invalid relay URL".into(),
            details: vec![format!("url: {}", sanitize_relay_url(relay_url))],
        };
    };

    let client = match reqwest::Client::builder().timeout(RELAY_TIMEOUT).build() {
        Ok(client) => client,
        Err(error) => {
            return CheckResult {
                id: "relay",
                label: "Relay",
                status: CheckStatus::Fail,
                summary: "failed to build HTTP client".into(),
                details: vec![redactor.text(&error.to_string())],
            };
        }
    };

    let started = Instant::now();
    match client.get(&health_url).send().await {
        Ok(response) => {
            let elapsed_ms = started.elapsed().as_millis();
            let code = response.status();
            if code.is_success() {
                CheckResult {
                    id: "relay",
                    label: "Relay",
                    status: CheckStatus::Ok,
                    summary: format!("reachable ({elapsed_ms} ms, HTTP {})", code.as_u16()),
                    details: vec![format!("endpoint: {health_url}")],
                }
            } else if !is_default && code.is_client_error() {
                CheckResult {
                    id: "relay",
                    label: "Relay",
                    status: CheckStatus::Warn,
                    summary: format!(
                        "server responded ({elapsed_ms} ms, HTTP {} on /health)",
                        code.as_u16()
                    ),
                    details: vec![format!("endpoint: {health_url}")],
                }
            } else {
                CheckResult {
                    id: "relay",
                    label: "Relay",
                    status: CheckStatus::Fail,
                    summary: format!(
                        "health check returned HTTP {} ({elapsed_ms} ms)",
                        code.as_u16()
                    ),
                    details: vec![format!("endpoint: {health_url}")],
                }
            }
        }
        Err(error) => {
            let reason = if error.is_timeout() {
                "timed out"
            } else if error.is_connect() {
                "connection failed"
            } else {
                "request failed"
            };
            CheckResult {
                id: "relay",
                label: "Relay",
                status: CheckStatus::Fail,
                summary: format!("unreachable ({reason})"),
                details: vec![
                    format!("endpoint: {health_url}"),
                    format!("error: {}", redactor.text(&error.to_string())),
                ],
            }
        }
    }
}

async fn check_agents(paths: &AppPaths, offers_desktop: bool, redactor: &Redactor) -> CheckResult {
    let mut status = CheckStatus::Ok;
    let mut details = Vec::new();
    let mut custom_count = 0usize;
    let mut missing_custom = 0usize;
    let mut managed_count = 0usize;
    let mut broken_managed = 0usize;

    match custom_agents::read_all(paths) {
        Ok(agents) => {
            custom_count = agents.len();
            for agent in agents {
                let Some(command) = agent.command.as_deref() else {
                    details.push(format!("custom {}: registry", agent.id));
                    continue;
                };
                match acp_agent::find_command_file(command) {
                    Some(found) => details.push(format!(
                        "custom {}: ok ({})",
                        agent.id,
                        redactor.path(&found)
                    )),
                    None => {
                        missing_custom += 1;
                        status = worst(status, CheckStatus::Warn);
                        details.push(format!(
                            "custom {}: command not found ({})",
                            agent.id,
                            redactor.text(command)
                        ));
                    }
                }
            }
        }
        Err(error) => {
            status = CheckStatus::Fail;
            details.push(format!(
                "custom_agents.json error: {}",
                redactor.text(&format!("{error:#}"))
            ));
        }
    }

    match fs::read_dir(paths.agents_dir()) {
        Ok(entries) => {
            let mut dirs: Vec<_> = entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .collect();
            dirs.sort_by_key(|entry| entry.file_name());
            for entry in dirs {
                let id = entry.file_name().to_string_lossy().into_owned();
                let runtime = paths.agent(&id);
                match acp_agent::inspect_managed_binary(&runtime) {
                    Ok(Some(info)) => {
                        managed_count += 1;
                        if info.exists {
                            details.push(format!("managed {id}: v{} ok", info.version));
                        } else {
                            broken_managed += 1;
                            status = worst(status, CheckStatus::Warn);
                            details.push(format!(
                                "managed {id}: v{} missing binary ({})",
                                info.version,
                                redactor.path(&info.executable)
                            ));
                        }
                    }
                    Ok(None) => {}
                    Err(error) => {
                        broken_managed += 1;
                        status = worst(status, CheckStatus::Warn);
                        details.push(format!(
                            "managed {id}: {}",
                            redactor.text(&format!("{error:#}"))
                        ));
                    }
                }
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => {
            status = worst(status, CheckStatus::Warn);
            details.push(format!(
                "failed to read agents directory: {}",
                redactor.text(&error.to_string())
            ));
        }
    }

    if offers_desktop {
        let browser =
            tokio::time::timeout(BROWSER_PROBE_TIMEOUT, screen_capture::list_browser_tabs()).await;
        match browser {
            Ok(Some(tabs)) => {
                details.push(format!(
                    "browser4agent: connected ({} tab{})",
                    tabs.len(),
                    if tabs.len() == 1 { "" } else { "s" }
                ));
            }
            Ok(None) | Err(_) => {
                details.push(
                    "browser4agent: not running (optional, used for desktop browser capture/login)"
                        .into(),
                );
            }
        }
    }

    let summary = if status == CheckStatus::Fail {
        "custom_agents.json is invalid".into()
    } else if missing_custom > 0 || broken_managed > 0 {
        let mut parts = Vec::new();
        if missing_custom > 0 {
            parts.push(format!("{missing_custom} custom command missing"));
        }
        if broken_managed > 0 {
            parts.push(format!("{broken_managed} managed binary broken"));
        }
        parts.join(", ")
    } else if custom_count == 0 && managed_count == 0 {
        "no custom or downloaded managed agents yet".into()
    } else {
        format!("{managed_count} managed, {custom_count} custom ready")
    };

    CheckResult {
        id: "agents",
        label: "Agents",
        status,
        summary,
        details,
    }
}

fn check_logs(paths: &AppPaths, redactor: &Redactor) -> CheckResult {
    let logs_dir = paths.logs_dir();
    let entries = match fs::read_dir(&logs_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return CheckResult {
                id: "logs",
                label: "Logs",
                status: CheckStatus::Warn,
                summary: "no log files found yet".into(),
                details: vec![format!("dir: {}", redactor.path(&logs_dir))],
            };
        }
        Err(error) => {
            return CheckResult {
                id: "logs",
                label: "Logs",
                status: CheckStatus::Warn,
                summary: "cannot read logs directory".into(),
                details: vec![
                    format!("dir: {}", redactor.path(&logs_dir)),
                    format!("error: {}", redactor.text(&error.to_string())),
                ],
            };
        }
    };

    let mut log_files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("agentdeckd.") && name.ends_with(".log"))
        })
        .collect();
    // Daily log filenames sort chronologically (`agentdeckd.YYYY-MM-DD.log`).
    log_files.sort();

    let Some(latest) = log_files.pop() else {
        return CheckResult {
            id: "logs",
            label: "Logs",
            status: CheckStatus::Warn,
            summary: "no log files found yet".into(),
            details: vec![format!("dir: {}", redactor.path(&logs_dir))],
        };
    };

    let tail = match read_file_tail(&latest, LOG_TAIL_BYTES) {
        Ok(tail) => tail,
        Err(error) => {
            return CheckResult {
                id: "logs",
                label: "Logs",
                status: CheckStatus::Warn,
                summary: "failed to read latest log file".into(),
                details: vec![
                    format!("file: {}", redactor.path(&latest)),
                    format!("error: {}", redactor.text(&error.to_string())),
                ],
            };
        }
    };

    let stats = extract_recent_log_issues(&tail, MAX_LOG_ISSUES, redactor);
    let mut details = vec![format!("latest: {}", redactor.path(&latest))];
    details.extend(stats.lines);

    let (status, summary) = if stats.error_count > 0 {
        (
            CheckStatus::Warn,
            format!(
                "{} recent error{}, {} warning{} in latest log",
                stats.error_count,
                if stats.error_count == 1 { "" } else { "s" },
                stats.warn_count,
                if stats.warn_count == 1 { "" } else { "s" }
            ),
        )
    } else if stats.warn_count > 0 {
        (
            CheckStatus::Ok,
            format!(
                "no recent errors ({} warning{} in latest log)",
                stats.warn_count,
                if stats.warn_count == 1 { "" } else { "s" }
            ),
        )
    } else {
        (CheckStatus::Ok, "no recent errors in latest log".into())
    };

    CheckResult {
        id: "logs",
        label: "Logs",
        status,
        summary,
        details,
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
async fn run_command_timeout(
    program: &str,
    args: &[&str],
    timeout: Duration,
) -> std::result::Result<std::process::Output, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = command
        .spawn()
        .map_err(|error| format!("failed to run `{program}`: {error}"))?;
    match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(error)) => Err(format!("`{program}` failed: {error}")),
        Err(_) => Err(format!(
            "`{program}` timed out after {}s",
            timeout.as_secs()
        )),
    }
}

fn read_file_tail(path: &Path, max_bytes: u64) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let truncated = len > max_bytes;
    if truncated {
        file.seek(SeekFrom::End(-(max_bytes as i64)))?;
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    if truncated {
        if let Some((_, rest)) = text.split_once('\n') {
            return Ok(rest.to_owned());
        }
    }
    Ok(text.into_owned())
}

struct LogIssues {
    error_count: usize,
    warn_count: usize,
    lines: Vec<String>,
}

fn extract_recent_log_issues(text: &str, max_lines: usize, redactor: &Redactor) -> LogIssues {
    let mut errors = Vec::new();
    let mut warns = Vec::new();

    for raw in text.lines() {
        let line = raw.trim();
        if line.contains(" ERROR ") {
            errors.push(redactor.text(line));
        } else if line.contains(" WARN ") {
            warns.push(redactor.text(line));
        }
    }

    let error_count = errors.len();
    let warn_count = warns.len();
    let lines = if !errors.is_empty() {
        let start = errors.len().saturating_sub(max_lines);
        errors[start..].to_vec()
    } else {
        let start = warns.len().saturating_sub(max_lines);
        warns[start..].to_vec()
    };

    LogIssues {
        error_count,
        warn_count,
        lines,
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct WindowsTaskInfo {
    enabled: Option<bool>,
    has_logon_trigger: bool,
    logon_trigger_enabled: Option<bool>,
    command: Option<String>,
    arguments: Option<String>,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn decode_utf16_or_utf8(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
        let content = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes);
        let units: Vec<u16> = content
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_windows_task_xml(xml: &str) -> WindowsTaskInfo {
    let enabled = xml_section(xml, "Settings")
        .and_then(|section| xml_section(section, "Enabled"))
        .and_then(parse_xml_bool);

    let logon_section = xml_section(xml, "Triggers").and_then(|s| xml_section(s, "LogonTrigger"));
    let has_logon_trigger = logon_section.is_some();
    let logon_trigger_enabled = logon_section.map(|section| {
        xml_section(section, "Enabled")
            .and_then(parse_xml_bool)
            .unwrap_or(true)
    });

    let exec_section = xml_section(xml, "Exec");
    let command = exec_section
        .and_then(|s| xml_section(s, "Command"))
        .map(|s| unescape_xml(s.trim()))
        .map(|s| s.trim_matches('"').to_owned())
        .filter(|s| !s.is_empty());
    let arguments = exec_section
        .and_then(|s| xml_section(s, "Arguments"))
        .map(|s| unescape_xml(s.trim()))
        .filter(|s| !s.is_empty());

    WindowsTaskInfo {
        enabled,
        has_logon_trigger,
        logon_trigger_enabled,
        command,
        arguments,
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn evaluate_windows_task(
    info: &WindowsTaskInfo,
    expected_exe: Option<&Path>,
    redactor: &Redactor,
) -> CheckResult {
    let mut status = CheckStatus::Ok;
    let mut issues = Vec::new();
    let mut details = Vec::new();

    if info.enabled == Some(false) {
        status = CheckStatus::Fail;
        issues.push("scheduled task is disabled");
    }
    if !info.has_logon_trigger {
        status = CheckStatus::Fail;
        issues.push("missing LogonTrigger");
    } else if info.logon_trigger_enabled == Some(false) {
        status = CheckStatus::Fail;
        issues.push("LogonTrigger is disabled");
    }

    details.push(format!(
        "enabled: {}, logon trigger: {}",
        info.enabled
            .map_or("unknown", |v| if v { "true" } else { "false" }),
        match (info.has_logon_trigger, info.logon_trigger_enabled) {
            (false, _) => "missing",
            (true, Some(false)) => "disabled",
            (true, _) => "active",
        }
    ));

    if let Some(command) = &info.command {
        let cmd_path = Path::new(command);
        details.push(format!("command: {}", redactor.path(cmd_path)));
        if let Some(args) = &info.arguments {
            details.push(format!("arguments: {}", redactor.text(args)));
        }
        if !cmd_path.is_file() {
            status = CheckStatus::Fail;
            issues.push("task executable does not exist");
        } else if let Some(expected) = expected_exe
            && !paths_match(cmd_path, expected)
        {
            status = worst(status, CheckStatus::Warn);
            issues.push("task points to a different executable");
        }
    } else {
        status = CheckStatus::Fail;
        issues.push("missing Exec Command");
    }

    let summary = if issues.is_empty() {
        "scheduled task registered (LogonTrigger active)".into()
    } else {
        issues.join("; ")
    };

    CheckResult {
        id: "service",
        label: "Service",
        status,
        summary,
        details,
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct LaunchdPlistInfo {
    program: Option<String>,
    run_at_load: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_launchd_plist(plist: &str) -> LaunchdPlistInfo {
    let program = plist
        .split_once("<key>ProgramArguments</key>")
        .and_then(|(_, rest)| xml_section(rest, "array"))
        .and_then(|array| xml_section(array, "string"))
        .map(|value| unescape_xml(value.trim()))
        .filter(|value| !value.is_empty());

    let run_at_load = plist
        .split_once("<key>RunAtLoad</key>")
        .is_some_and(|(_, rest)| rest.trim_start().starts_with("<true/>"));

    LaunchdPlistInfo {
        program,
        run_at_load,
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn evaluate_launchd_service(
    plist_path: &Path,
    info: &LaunchdPlistInfo,
    loaded: std::result::Result<bool, String>,
    expected_exe: Option<&Path>,
    redactor: &Redactor,
) -> CheckResult {
    let mut status = CheckStatus::Ok;
    let mut issues = Vec::new();
    let mut details = vec![format!("plist: {}", redactor.path(plist_path))];

    if let Some(program) = &info.program {
        let program_path = Path::new(program);
        details.push(format!("program: {}", redactor.path(program_path)));
        if !program_path.is_file() {
            status = CheckStatus::Fail;
            issues.push("plist executable does not exist");
        } else if let Some(expected) = expected_exe
            && !paths_match(program_path, expected)
        {
            status = worst(status, CheckStatus::Warn);
            issues.push("plist points to a different executable");
        }
    } else {
        status = CheckStatus::Fail;
        issues.push("plist missing ProgramArguments");
    }

    if !info.run_at_load {
        status = worst(status, CheckStatus::Warn);
        issues.push("RunAtLoad is not enabled");
    }

    match loaded {
        Ok(true) => details.push("launchd: loaded".into()),
        Ok(false) => {
            status = worst(status, CheckStatus::Warn);
            issues.push("not loaded in launchd");
            details.push("launchd: not loaded".into());
        }
        Err(error) => {
            status = worst(status, CheckStatus::Warn);
            issues.push("failed to query launchd");
            details.push(format!("launchd: {}", redactor.text(&error)));
        }
    }

    let summary = if issues.is_empty() {
        "LaunchAgent installed and loaded".into()
    } else {
        issues.join("; ")
    };

    CheckResult {
        id: "service",
        label: "Service",
        status,
        summary,
        details,
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct SystemdUnitInfo {
    program: Option<String>,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_systemd_unit(unit: &str) -> SystemdUnitInfo {
    for raw in unit.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("ExecStart=") {
            let value = rest.trim();
            let program = if let Some(quoted) = value.strip_prefix('"') {
                quoted.split('"').next().map(str::to_owned)
            } else {
                value.split_whitespace().next().map(str::to_owned)
            };
            return SystemdUnitInfo {
                program: program.filter(|s| !s.is_empty()),
            };
        }
    }
    SystemdUnitInfo::default()
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn evaluate_systemd_service(
    unit_path: &Path,
    info: &SystemdUnitInfo,
    enabled: std::result::Result<String, String>,
    active: std::result::Result<String, String>,
    expected_exe: Option<&Path>,
    redactor: &Redactor,
) -> CheckResult {
    let mut status = CheckStatus::Ok;
    let mut issues = Vec::new();
    let mut details = vec![format!("unit: {}", redactor.path(unit_path))];

    if let Some(program) = &info.program {
        let program_path = Path::new(program);
        details.push(format!("program: {}", redactor.path(program_path)));
        if !program_path.is_file() {
            status = CheckStatus::Fail;
            issues.push("unit executable does not exist");
        } else if let Some(expected) = expected_exe
            && !paths_match(program_path, expected)
        {
            status = worst(status, CheckStatus::Warn);
            issues.push("unit points to a different executable");
        }
    } else {
        status = CheckStatus::Fail;
        issues.push("unit missing ExecStart");
    }

    match enabled {
        Ok(state) if state == "enabled" => details.push("enabled: yes".into()),
        Ok(state) => {
            status = worst(status, CheckStatus::Warn);
            issues.push("service is not enabled");
            details.push(format!("enabled: {state}"));
        }
        Err(error) => {
            status = worst(status, CheckStatus::Warn);
            issues.push("failed to query systemd");
            details.push(format!("systemctl: {}", redactor.text(&error)));
        }
    }

    match active {
        Ok(state) if state == "active" => details.push("state: active".into()),
        Ok(state) => {
            status = worst(status, CheckStatus::Warn);
            if !state.is_empty() {
                details.push(format!("state: {}", redactor.text(&state)));
            }
            issues.push("service is not active");
        }
        Err(error) => {
            status = worst(status, CheckStatus::Warn);
            details.push(format!("systemctl: {}", redactor.text(&error)));
        }
    }

    let summary = if issues.is_empty() {
        "systemd user service enabled and active".into()
    } else {
        issues.join("; ")
    };

    CheckResult {
        id: "service",
        label: "Service",
        status,
        summary,
        details,
    }
}

fn xml_section<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let start = xml.find(&open)?;
    let after_open = &xml[start + open.len()..];
    // Ensure tag boundary (`>` or whitespace attributes) so `<Task` doesn't
    // match `<TaskInfo`.
    let first = after_open.chars().next()?;
    if first != '>' && !first.is_whitespace() {
        return None;
    }
    let gt = after_open.find('>')?;
    let body = &after_open[gt + 1..];
    let end = body.find(&close)?;
    Some(&body[..end])
}

fn parse_xml_bool(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "true" => Some(true),
        "false" => Some(false),
        _ => None,
    }
}

fn unescape_xml(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

fn relay_health_url(relay_url: &str) -> Option<String> {
    let mut url = reqwest::Url::parse(relay_url).ok()?;
    match url.scheme() {
        "wss" => url.set_scheme("https").ok()?,
        "ws" => url.set_scheme("http").ok()?,
        _ => return None,
    }
    let path = url.path().to_owned();
    let health_path = if let Some(prefix) = path.strip_suffix("/ws") {
        format!("{prefix}/health")
    } else {
        "/health".to_owned()
    };
    url.set_path(&health_path);
    url.set_query(None);
    url.set_fragment(None);
    let _ = url.set_username("");
    let _ = url.set_password(None);
    Some(url.into())
}

fn sanitize_relay_url(relay_url: &str) -> String {
    let Ok(mut url) = reqwest::Url::parse(relay_url) else {
        return "<invalid URL>".into();
    };
    let had_query = url.query().is_some();
    url.set_query(None);
    url.set_fragment(None);
    let _ = url.set_username("");
    let _ = url.set_password(None);
    if had_query {
        format!("{url}?<redacted>")
    } else {
        url.into()
    }
}

fn paths_match(a: &Path, b: &Path) -> bool {
    let a = fs::canonicalize(a).unwrap_or_else(|_| a.to_path_buf());
    let b = fs::canonicalize(b).unwrap_or_else(|_| b.to_path_buf());
    if cfg!(windows) {
        strip_windows_verbatim(&a.to_string_lossy())
            .eq_ignore_ascii_case(strip_windows_verbatim(&b.to_string_lossy()))
    } else {
        a == b
    }
}

fn strip_windows_verbatim(path: &str) -> &str {
    path.strip_prefix(r"\\?\").unwrap_or(path)
}

fn worst(a: CheckStatus, b: CheckStatus) -> CheckStatus {
    match (a, b) {
        (CheckStatus::Fail, _) | (_, CheckStatus::Fail) => CheckStatus::Fail,
        (CheckStatus::Warn, _) | (_, CheckStatus::Warn) => CheckStatus::Warn,
        _ => CheckStatus::Ok,
    }
}

struct Redactor {
    home: Option<String>,
}

impl Redactor {
    fn from_env() -> Self {
        let home = dirs::home_dir().map(|dir| {
            let s = dir.to_string_lossy().into_owned();
            s.trim_end_matches(['/', '\\']).to_owned()
        });
        Self::new(home)
    }

    fn new(home: Option<String>) -> Self {
        let home = home
            .map(|h| h.trim_end_matches(['/', '\\']).to_owned())
            .filter(|h| !h.is_empty());
        Self { home }
    }

    fn path(&self, path: &Path) -> String {
        let raw = path.to_string_lossy();
        let cleaned = strip_windows_verbatim(&raw);
        self.text(cleaned)
    }

    fn text(&self, input: &str) -> String {
        let mut out = input.to_owned();
        if let Some(home) = &self.home {
            out = replace_home_prefix(&out, home);
            let swapped = if home.contains('\\') {
                home.replace('\\', "/")
            } else {
                home.replace('/', "\\")
            };
            if swapped != *home {
                out = replace_home_prefix(&out, &swapped);
            }
        }
        redact_pairing_tokens(&out)
    }
}

fn replace_home_prefix(text: &str, home: &str) -> String {
    if home.is_empty() {
        return text.to_owned();
    }
    if !cfg!(windows) {
        return text.replace(home, "~");
    }
    // Case-insensitive replacement for Windows paths.
    let lower_text = text.to_ascii_lowercase();
    let lower_home = home.to_ascii_lowercase();
    let mut result = String::with_capacity(text.len());
    let mut offset = 0;
    while let Some(pos) = lower_text[offset..].find(&lower_home) {
        let abs = offset + pos;
        result.push_str(&text[offset..abs]);
        result.push('~');
        offset = abs + home.len();
    }
    result.push_str(&text[offset..]);
    result
}

fn redact_pairing_tokens(text: &str) -> String {
    const PREFIX: &str = "adk1_";
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(idx) = rest.find(PREFIX) {
        out.push_str(&rest[..idx]);
        let after = &rest[idx + PREFIX.len()..];
        let token_len = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
            .count();
        if token_len >= 8 {
            out.push_str("adk1_<redacted>");
            rest = &after[token_len..];
        } else {
            out.push_str(PREFIX);
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "agentdeck-doctor-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn redactor_masks_home_and_pairing_tokens() {
        let redactor = Redactor::new(Some("/Users/alice".into()));
        assert_eq!(
            redactor.text("/Users/alice/Library/agentdeck/daemon.json"),
            "~/Library/agentdeck/daemon.json"
        );
        assert_eq!(
            redactor.text("pairingId=adk1_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 end"),
            "pairingId=adk1_<redacted> end"
        );
        // Short mentions like "E2EE adk1_" are preserved.
        assert_eq!(
            redactor.text("configured (E2EE adk1_)"),
            "configured (E2EE adk1_)"
        );
    }

    #[test]
    fn relay_health_url_maps_ws_and_strips_secrets() {
        assert_eq!(
            relay_health_url("wss://api.xianqiao.wang/agentdeck/ws").as_deref(),
            Some("https://api.xianqiao.wang/agentdeck/health")
        );
        assert_eq!(
            relay_health_url("ws://127.0.0.1:8787/custom/ws?token=secret").as_deref(),
            Some("http://127.0.0.1:8787/custom/health")
        );
        assert_eq!(
            relay_health_url("wss://user:pass@relay.example/").as_deref(),
            Some("https://relay.example/health")
        );
        assert_eq!(relay_health_url("https://not-a-ws.example"), None);
    }

    #[test]
    fn sanitize_relay_url_removes_userinfo_and_query() {
        assert_eq!(
            sanitize_relay_url("wss://user:secret@relay.example:8443/ws?token=abc"),
            "wss://relay.example:8443/ws?<redacted>"
        );
        assert_eq!(
            sanitize_relay_url("wss://relay.example/ws"),
            "wss://relay.example/ws"
        );
    }

    #[test]
    fn parses_windows_task_xml_variants() {
        let valid = r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Settings>
    <Enabled>true</Enabled>
  </Settings>
  <Actions>
    <Exec>
      <Command>"C:\Users\A&amp;B\agentdeckd.exe"</Command>
      <Arguments>run --background</Arguments>
    </Exec>
  </Actions>
</Task>"#;
        let info = parse_windows_task_xml(valid);
        assert_eq!(
            info,
            WindowsTaskInfo {
                enabled: Some(true),
                has_logon_trigger: true,
                logon_trigger_enabled: Some(true),
                command: Some(r"C:\Users\A&B\agentdeckd.exe".into()),
                arguments: Some("run --background".into()),
            }
        );

        // UTF-16LE encoding (as `schtasks /xml` outputs on Windows).
        let mut utf16 = vec![0xff, 0xfe];
        for unit in valid.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(parse_windows_task_xml(&decode_utf16_or_utf8(&utf16)), info);

        // Missing LogonTrigger should fail evaluation.
        let no_trigger = r#"<Task><Triggers></Triggers><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>C:\agentdeckd.exe</Command></Exec></Actions></Task>"#;
        let parsed = parse_windows_task_xml(no_trigger);
        assert!(!parsed.has_logon_trigger);
        let check = evaluate_windows_task(&parsed, None, &Redactor::new(None));
        assert_eq!(check.status, CheckStatus::Fail);
        assert!(check.summary.contains("missing LogonTrigger"));
    }

    #[test]
    fn parses_launchd_plist_and_systemd_unit() {
        let plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.agentdeck.daemon</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/agentdeckd</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict></plist>"#;
        assert_eq!(
            parse_launchd_plist(plist),
            LaunchdPlistInfo {
                program: Some("/opt/homebrew/bin/agentdeckd".into()),
                run_at_load: true,
            }
        );

        let unit = "[Service]\nExecStart=\"/usr/local/bin/my agentdeckd\" run\n";
        assert_eq!(
            parse_systemd_unit(unit),
            SystemdUnitInfo {
                program: Some("/usr/local/bin/my agentdeckd".into()),
            }
        );
        let plain_unit = "[Service]\nExecStart=/usr/bin/agentdeckd run\n";
        assert_eq!(
            parse_systemd_unit(plain_unit),
            SystemdUnitInfo {
                program: Some("/usr/bin/agentdeckd".into()),
            }
        );
    }

    #[test]
    fn extracts_and_redacts_recent_log_issues() {
        let log = "\
2026-12-06 10:00:00  INFO agentdeck: started
2026-12-06 10:00:01  WARN agentdeck: minor warning
2026-12-06 10:00:02 ERROR agentdeck: failed to open /Users/alice/secret with adk1_1234567890abcdef
2026-12-06 10:00:03 ERROR agentdeck: second error
";
        let redactor = Redactor::new(Some("/Users/alice".into()));
        let issues = extract_recent_log_issues(log, 1, &redactor);
        assert_eq!(issues.error_count, 2);
        assert_eq!(issues.warn_count, 1);
        assert_eq!(issues.lines.len(), 1);
        assert!(issues.lines[0].contains("second error"));

        let all = extract_recent_log_issues(log, 8, &redactor);
        assert_eq!(all.lines.len(), 2);
        assert!(all.lines[0].contains("~/secret"));
        assert!(all.lines[0].contains("adk1_<redacted>"));
        assert!(!all.lines[0].contains("1234567890abcdef"));
    }

    #[test]
    fn checks_are_read_only_on_uninitialized_directory() {
        let root = temp_dir("readonly");
        let paths = AppPaths::new(root.clone());
        let redactor = Redactor::new(None);

        let env = check_environment(&paths, None, &redactor);
        assert_eq!(env.status, CheckStatus::Warn);

        let (proc_check, pid) = check_process(&paths, &redactor);
        assert_eq!(proc_check.status, CheckStatus::Warn);
        assert_eq!(pid, None);

        let (cfg_check, cfg) = check_config(&paths, None, &redactor);
        assert_eq!(cfg_check.status, CheckStatus::Warn);
        assert!(cfg.is_none());

        let log_check = check_logs(&paths, &redactor);
        assert_eq!(log_check.status, CheckStatus::Warn);

        // Doctor must never create files or directories.
        assert!(!root.exists());
    }

    #[test]
    fn check_config_never_leaks_pairing_id() {
        let root = temp_dir("config");
        let paths = AppPaths::new(root.clone());
        let secret = "adk1_SuperSecretPairingTokenValue1234567890";
        DaemonConfig::load_or_init(
            &paths,
            &crate::config::ConfigOptions {
                relay_id: Some(secret.into()),
                relay_url: Some("wss://relay.example/ws?key=topsecret".into()),
                features: Some(Some(vec!["basic".into()])),
                agents: Some(Some(vec!["free".into()])),
            },
        )
        .unwrap();

        let (check, cfg) = check_config(&paths, None, &Redactor::new(None));
        assert_eq!(check.status, CheckStatus::Ok);
        assert!(cfg.is_some());
        let serialized = serde_json::to_string(&check).unwrap();
        assert!(serialized.contains("agents: free"));
        assert!(!serialized.contains(secret));
        assert!(!serialized.contains("topsecret"));

        let _ = fs::remove_dir_all(&root);
    }
}
