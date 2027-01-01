//! Process-tree lifecycle management for ACP agents and login commands.
//!
//! - On Unix, `AcpAgent` already spawns children in their own process group
//!   (`process_group(0)`) and terminates the whole group on drop; we apply the
//!   same process-group guard to directly spawned login commands.
//! - On Windows, `cmd /D /C npx.cmd …` spawns multi-level process trees that
//!   `TerminateProcess` alone does not clean up. Binding each child to a
//!   `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object ensures the kernel
//!   terminates the entire tree on drop, timeout, cancellation, or daemon exit.

use agent_client_protocol::{AcpAgent, Agent, Client, ConnectTo};
use anyhow::{Context, Result};

/// Wrapper around `AcpAgent` that guarantees whole-process-tree cleanup on both
/// Unix (via `AcpAgent`'s built-in process group guard) and Windows (via a
/// per-agent Job Object).
pub(super) struct ManagedAcpAgent(AcpAgent);

impl ManagedAcpAgent {
    pub(super) fn from_args(args: Vec<String>) -> Result<Self> {
        let agent = AcpAgent::from_args(args).context("failed to configure ACP agent command")?;
        Ok(Self(agent))
    }
}

impl ConnectTo<Client> for ManagedAcpAgent {
    async fn connect_to(
        self,
        client: impl ConnectTo<Agent>,
    ) -> std::result::Result<(), agent_client_protocol::Error> {
        #[cfg(not(windows))]
        {
            <AcpAgent as ConnectTo<Client>>::connect_to(self.0, client).await
        }
        #[cfg(windows)]
        {
            connect_with_windows_job(self.0, client).await
        }
    }
}

#[cfg(windows)]
fn spawn_windows_agent(
    agent: &AcpAgent,
) -> std::result::Result<(tokio::process::Child, ProcessTreeGuard), agent_client_protocol::Error> {
    use std::process::Stdio;

    // ACP 5 makes its process launcher private. Reuse the public parsed config
    // instead, preserving the command, arguments and environment.
    let config = agent.config();
    let mut command = tokio::process::Command::new(config.command());
    command
        .args(config.arguments())
        .envs(config.environment())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    prepare_process_group(&mut command);
    let child = command
        .spawn()
        .map_err(agent_client_protocol::Error::into_internal_error)?;
    let guard = ProcessTreeGuard::for_child(&child);
    Ok((child, guard))
}

#[cfg(windows)]
async fn connect_with_windows_job(
    agent: AcpAgent,
    client: impl ConnectTo<Agent>,
) -> std::result::Result<(), agent_client_protocol::Error> {
    use agent_client_protocol::{ByteStreams, Error};
    use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

    let (mut child, _tree_guard) = spawn_windows_agent(&agent)?;
    let child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| Error::internal_error().data("Failed to open stdin"))?;
    let child_stdout = child
        .stdout
        .take()
        .ok_or_else(|| Error::internal_error().data("Failed to open stdout"))?;
    let mut child_stderr = child
        .stderr
        .take()
        .ok_or_else(|| Error::internal_error().data("Failed to open stderr"))?;

    // Drain stderr concurrently without leaving a detached task on cancellation.
    let connection = <ByteStreams<_, _> as ConnectTo<Client>>::connect_to(
        ByteStreams::new(child_stdin.compat_write(), child_stdout.compat()),
        client,
    );
    tokio::pin!(connection);
    let drain_stderr = async {
        let _ = tokio::io::copy(&mut child_stderr, &mut tokio::io::sink()).await;
    };
    let result = tokio::select! {
        result = &mut connection => result,
        _ = drain_stderr => connection.await,
    };
    // The Job Object guard also terminates descendants. kill_on_drop covers
    // the immediate child even if assigning it to a Job Object failed.
    let _ = child.start_kill();
    result
}

/// Configures a `tokio::process::Command` before spawning so its descendants
/// can be terminated as a single process tree.
pub(crate) fn prepare_process_group(command: &mut tokio::process::Command) {
    #[cfg(unix)]
    {
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Terminates the spawned process and all of its descendants when dropped (or
/// when [`ProcessTreeGuard::terminate`] is called explicitly).
pub(crate) struct ProcessTreeGuard {
    #[cfg(unix)]
    pgid: Option<libc::pid_t>,
    #[cfg(windows)]
    job: Option<usize>,
}

impl ProcessTreeGuard {
    pub(crate) fn for_child(child: &tokio::process::Child) -> Self {
        Self::for_pid(child.id())
    }

    pub(super) fn for_pid(pid: Option<u32>) -> Self {
        #[cfg(unix)]
        {
            let pgid = pid
                .and_then(|id| libc::pid_t::try_from(id).ok())
                .filter(|&id| id > 0);
            Self { pgid }
        }
        #[cfg(windows)]
        {
            let job = pid.and_then(assign_to_kill_on_close_job);
            Self { job }
        }
    }

    pub(crate) fn terminate(&mut self) {
        #[cfg(unix)]
        if let Some(pgid) = self.pgid.take() {
            // SAFETY: `pgid > 0` is the process-group leader created via
            // `process_group(0)`.
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            // SAFETY: `job` is a valid Job Object handle owned exclusively by
            // this guard.
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(job as *mut core::ffi::c_void);
            }
        }
    }
}

impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        self.terminate();
    }
}

#[cfg(windows)]
fn assign_to_kill_on_close_job(pid: u32) -> Option<usize> {
    use core::ffi::c_void;
    use std::ptr;

    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
                SetInformationJobObject,
            },
            Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE},
        },
    };

    // SAFETY: Win32 Job Object and OpenProcess calls operate on checked handles
    // and properly sized structs; handles are closed on every error path.
    unsafe {
        let job = CreateJobObjectW(ptr::null(), ptr::null());
        if job.is_null() {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&raw const info).cast::<c_void>(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            CloseHandle(job);
            return None;
        }
        let process = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
        if process.is_null() {
            CloseHandle(job);
            return None;
        }
        let assigned = AssignProcessToJobObject(job, process);
        CloseHandle(process);
        if assigned == 0 {
            CloseHandle(job);
            return None;
        }
        Some(job as usize)
    }
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    #[tokio::test]
    async fn windows_agent_preserves_command_arguments_and_environment() {
        use tokio::io::AsyncReadExt;

        use super::*;

        let agent = AcpAgent::from_args([
            "ACP_PROCESS_TEST=expected",
            "cmd.exe",
            "/D",
            "/C",
            "echo",
            "%ACP_PROCESS_TEST%",
        ])
        .unwrap();
        let (mut child, _guard) = spawn_windows_agent(&agent).unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let mut output = String::new();
        tokio::time::timeout(
            std::time::Duration::from_secs(10),
            stdout.read_to_string(&mut output),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(child.wait().await.unwrap().success());
        assert_eq!(output.trim(), "expected");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn process_tree_guard_kills_descendants_on_drop() {
        use std::process::Stdio;

        use tokio::io::AsyncReadExt;

        use super::*;

        let mut command = tokio::process::Command::new("sh");
        command
            .args(["-c", "sleep 30 & echo $!; wait"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        prepare_process_group(&mut command);

        let mut child = command.spawn().unwrap();
        let guard = ProcessTreeGuard::for_child(&child);

        let mut stdout = child.stdout.take().unwrap();
        let mut buf = [0u8; 64];
        let n = stdout.read(&mut buf).await.unwrap();
        let grandchild_pid: libc::pid_t = String::from_utf8_lossy(&buf[..n])
            .trim()
            .parse()
            .expect("grandchild pid printed");

        // Confirm grandchild is alive before dropping the guard.
        assert_eq!(unsafe { libc::kill(grandchild_pid, 0) }, 0);

        drop(guard);
        let _ = child.wait().await;

        // Give the kernel a brief moment to reap the SIGKILLed grandchild.
        let mut dead = false;
        for _ in 0..20 {
            if unsafe { libc::kill(grandchild_pid, 0) } != 0 {
                dead = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        assert!(
            dead,
            "grandchild process {grandchild_pid} should be terminated"
        );
    }
}
