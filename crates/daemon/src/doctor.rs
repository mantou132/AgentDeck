//! Read-only diagnostics for `agentdeckd doctor`.
//!
//! Every check runs in isolation with strict timeouts and never mutates
//! configuration, lock files, services, or managed agents. Output is redacted
//! so users can paste it directly into bug reports.

mod logs;
mod redact;
mod service;

use std::{
    fs::{self, OpenOptions},
    io::ErrorKind,
    path::Path,
    time::{Duration, Instant},
};

use anstream::println;
use anyhow::Result;
use serde::Serialize;

use self::{logs::*, redact::*, service::*};
use crate::{
    acp_agent,
    app_data::AppPaths,
    awake,
    config::{DEFAULT_RELAY_URL, DaemonConfig},
    custom_agents, daemon,
    relay::encryption,
    screen_capture, ui,
};

const RELAY_TIMEOUT: Duration = Duration::from_secs(5);
const BROWSER_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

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

fn worst(a: CheckStatus, b: CheckStatus) -> CheckStatus {
    match (a, b) {
        (CheckStatus::Fail, _) | (_, CheckStatus::Fail) => CheckStatus::Fail,
        (CheckStatus::Warn, _) | (_, CheckStatus::Warn) => CheckStatus::Warn,
        _ => CheckStatus::Ok,
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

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
