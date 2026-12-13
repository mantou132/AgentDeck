use std::{fs, io::ErrorKind, path::Path, process::Stdio, time::Duration};

use tokio::process::Command;

use super::{CheckResult, CheckStatus, paths_match, redact::Redactor, worst};

const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) async fn check_service(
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

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct WindowsTaskInfo {
    pub(super) enabled: Option<bool>,
    pub(super) has_logon_trigger: bool,
    pub(super) logon_trigger_enabled: Option<bool>,
    pub(super) command: Option<String>,
    pub(super) arguments: Option<String>,
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(super) fn decode_utf16_or_utf8(bytes: &[u8]) -> String {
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
pub(super) fn parse_windows_task_xml(xml: &str) -> WindowsTaskInfo {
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
pub(super) fn evaluate_windows_task(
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
pub(super) struct LaunchdPlistInfo {
    pub(super) program: Option<String>,
    pub(super) run_at_load: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn parse_launchd_plist(plist: &str) -> LaunchdPlistInfo {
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
pub(super) fn evaluate_launchd_service(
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
pub(super) struct SystemdUnitInfo {
    pub(super) program: Option<String>,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(super) fn parse_systemd_unit(unit: &str) -> SystemdUnitInfo {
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
pub(super) fn evaluate_systemd_service(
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
