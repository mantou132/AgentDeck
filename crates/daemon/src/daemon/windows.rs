use std::{
    process::Command,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail};
use planif::{
    com::ComRuntime,
    enums::TaskCreationFlags,
    schedule_builder::{Action, ScheduleBuilder},
    settings::{InstancesPolicy, LogonType, PrincipalSettings, RunLevel, Settings},
};

use super::{service_program, singleton::InstanceLock, status::Status};

pub const TASK_NAME: &str = "AgentDeck Daemon";

pub fn install_daemon() -> Result<()> {
    let user = std::env::var("USERNAME").context("failed to get current Windows username")?;
    let user_id = std::env::var("USERDOMAIN")
        .ok()
        .filter(|domain| !domain.is_empty())
        .map_or_else(|| user.clone(), |domain| format!("{domain}\\{user}"));
    let com =
        ComRuntime::new().map_err(|e| anyhow!("failed to initialize TaskScheduler COM: {e}"))?;
    let sb = ScheduleBuilder::new(&com)
        .map_err(|e| anyhow!("failed to create TaskScheduler builder: {e}"))?;

    let exe = service_program()?;
    let exe_str = exe.to_string_lossy();
    let working_dir = exe
        .parent()
        .context("agentdeckd executable has no parent directory")?
        .to_string_lossy();

    let mut settings = Settings::new();
    // Daemons must not be killed after the default 72h execution limit.
    settings.execution_time_limit = Some("PT0S".into());
    settings.allow_demand_start = Some(true);
    settings.allow_hard_terminate = Some(true);
    settings.hidden = Some(true);
    settings.multiple_instances_policy = Some(InstancesPolicy::IgnoreNew);
    settings.disallow_start_if_on_batteries = Some(false);
    settings.stop_if_going_on_batteries = Some(false);
    settings.start_when_available = Some(true);

    sb.create_logon()
        .author("AgentDeck")
        .map_err(|e| anyhow!("planif author error: {e}"))?
        .description("AgentDeck local daemon for ACP agents")
        .map_err(|e| anyhow!("planif description error: {e}"))?
        .trigger("AgentDeckLogon", true)
        .map_err(|e| anyhow!("planif trigger error: {e}"))?
        .user_id(&user_id)
        .map_err(|e| anyhow!("planif logon user error: {e}"))?
        .principal(PrincipalSettings {
            display_name: "AgentDeck Daemon".into(),
            group_id: None,
            id: "AgentDeckPrincipal".into(),
            logon_type: LogonType::InteractiveToken,
            run_level: RunLevel::LUA,
            user_id: Some(user_id),
        })
        .map_err(|e| anyhow!("planif principal error: {e}"))?
        .settings(settings)
        .map_err(|e| anyhow!("planif settings error: {e}"))?
        .action(Action::new(
            "agentdeckd",
            &exe_str,
            &working_dir,
            "run --background",
        ))
        .map_err(|e| anyhow!("planif action error: {e}"))?
        .build()
        .map_err(|e| anyhow!("planif build error: {e}"))?
        .register(TASK_NAME, TaskCreationFlags::CreateOrUpdate as i32)
        .map_err(|e| anyhow!("failed to register scheduled task: {e}"))?;

    Ok(())
}

pub fn uninstall_daemon() -> Result<()> {
    let query = Command::new("schtasks")
        .args(["/query", "/tn", TASK_NAME])
        .output()
        .context("failed to execute schtasks /query")?;
    if !query.status.success() {
        let details = String::from_utf8_lossy(&query.stderr);
        let details = if details.trim().is_empty() {
            String::from_utf8_lossy(&query.stdout)
        } else {
            details
        };
        bail!(
            "schtasks /query failed ({}): {}",
            query.status,
            details.trim()
        );
    }

    let output = Command::new("schtasks")
        .args(["/delete", "/tn", TASK_NAME, "/f"])
        .output()
        .context("failed to execute schtasks /delete")?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        bail!("schtasks /delete failed: {err}");
    }

    Ok(())
}

/// Register autostart service and start it immediately if not already running.
pub fn start_daemon() -> Result<()> {
    // 1. Register autostart task
    install_daemon()?;

    // 2. Check if already running
    if InstanceLock::check_running()?.is_some() {
        return Ok(());
    }

    // 3. Run task
    let output = Command::new("schtasks")
        .args(["/run", "/tn", TASK_NAME])
        .output()
        .context("failed to execute schtasks /run")?;

    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        bail!("schtasks /run failed: {err}");
    }

    let started_at = Instant::now();
    while started_at.elapsed() < Duration::from_secs(5) {
        if InstanceLock::check_running()?.is_some() {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    bail!("scheduled task was triggered, but agentdeckd did not start within 5 seconds")
}

/// Unregister autostart service and try to terminate the running daemon
/// process.
pub fn stop_daemon() -> Result<()> {
    // 1. Stop scheduled task (only ends the process Task Scheduler tracks;
    //    `--background` may have already re-spawned a detached child).
    let _ = Command::new("schtasks")
        .args(["/end", "/tn", TASK_NAME])
        .output();

    // 2. Terminate the real daemon process and wait for the instance lock.
    if let Some(pid) = InstanceLock::check_running()? {
        if pid == 0 {
            bail!("daemon is running, but its PID could not be read from the lock file");
        }
        super::singleton::kill_process(pid)?;
    }

    let stopped_at = Instant::now();
    let mut remaining_pid = 0;
    let mut stopped = false;
    while stopped_at.elapsed() < Duration::from_secs(5) {
        match InstanceLock::check_running()? {
            None => {
                stopped = true;
                break;
            }
            Some(pid) => remaining_pid = pid,
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    if !stopped {
        bail!(
            "taskkill completed, but the daemon still holds its instance lock after 5 seconds \
             (PID: {remaining_pid})"
        );
    }

    uninstall_daemon().context("daemon stopped, but failed to unregister its scheduled task")
}

pub fn restart_daemon() -> Result<()> {
    stop_daemon()?;
    start_daemon()
}

pub fn daemon_status() -> Result<Status> {
    if let Ok(Some(_)) = InstanceLock::check_running() {
        return Ok(Status::Running);
    }

    let output = Command::new("schtasks")
        .args(["/query", "/tn", TASK_NAME, "/xml"])
        .output();

    let output = match output {
        Ok(o) => o,
        Err(_) => return Ok(Status::NotInstalled),
    };

    if !output.status.success() {
        return Ok(Status::NotInstalled);
    }

    if xml_task_disabled(&output.stdout) {
        Ok(Status::Stopped(Some("disabled".into())))
    } else {
        Ok(Status::Stopped(None))
    }
}

fn decode_schtasks_xml(bytes: &[u8]) -> String {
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

fn xml_task_disabled(bytes: &[u8]) -> bool {
    let xml = decode_schtasks_xml(bytes);
    let section = xml
        .split_once("<Settings>")
        .and_then(|(_, rest)| rest.split_once("</Settings>"))
        .map_or(xml.as_str(), |(settings, _)| settings);
    section
        .split_once("<Enabled>")
        .and_then(|(_, rest)| rest.split_once("</Enabled>"))
        .is_some_and(|(value, _)| value.trim().eq_ignore_ascii_case("false"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_enabled_state_from_utf8_and_utf16_task_xml() {
        let enabled = "<Task><Triggers><LogonTrigger><Enabled>false</Enabled></LogonTrigger></\
                       Triggers><Settings><Enabled>true</Enabled></Settings></Task>";
        let disabled = "<Task><Settings><Enabled>false</Enabled></Settings></Task>";
        assert!(!xml_task_disabled(enabled.as_bytes()));
        assert!(xml_task_disabled(disabled.as_bytes()));

        let mut utf16 = vec![0xff, 0xfe];
        for unit in disabled.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert!(xml_task_disabled(&utf16));
    }
}
