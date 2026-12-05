use std::{
    fmt,
    fs::{self, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, bail};
use fd_lock::RwLock;

use crate::app_data::AppPaths;

const LOCK_PID_OFFSET: u64 = 1;
const LOCK_PID_RECORD_LEN: usize = 12;

/// Ensures single instance of the daemon process at runtime using an advisory
/// file lock.
pub struct InstanceLock {
    _guard: fd_lock::RwLockWriteGuard<'static, std::fs::File>,
}

impl fmt::Debug for InstanceLock {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InstanceLock").finish()
    }
}

impl InstanceLock {
    /// Attempt to acquire exclusive single-instance lock on the default lock
    /// file. Fails immediately if another instance of the daemon is already
    /// running.
    pub fn acquire() -> Result<Self> {
        Self::acquire_at(&lock_file_path()?)
    }

    /// Attempt to acquire exclusive single-instance lock at a specific path.
    pub fn acquire_at(lock_path: &Path) -> Result<Self> {
        if let Some(parent) = lock_path.parent() {
            let _ = fs::create_dir_all(parent);
        }

        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)
            .with_context(|| format!("failed to open lock file at {}", lock_path.display()))?;

        let rwlock = Box::leak(Box::new(RwLock::new(file)));
        let mut guard = match rwlock.try_write() {
            Ok(g) => g,
            Err(_) => bail!("another instance of agentdeckd is already running"),
        };

        let pid = std::process::id();
        guard
            .seek(SeekFrom::Start(LOCK_PID_OFFSET))
            .context("failed to seek daemon lock file")?;
        guard
            // fd-lock locks byte 0 on Windows; keep the PID outside that range
            // so another process can read it while this lock is held.
            .write_all(format!("#{:010}\n", pid).as_bytes())
            .context("failed to write daemon PID to lock file")?;
        guard.flush().context("failed to flush daemon lock file")?;

        Ok(Self { _guard: guard })
    }

    /// Check if another daemon process currently holds the lock, returning its
    /// PID if known.
    pub fn check_running() -> Result<Option<u32>> {
        Self::check_running_at(&lock_file_path()?)
    }

    /// Check if another daemon process currently holds the lock at a specific
    /// path.
    pub fn check_running_at(lock_path: &Path) -> Result<Option<u32>> {
        if !lock_path.exists() {
            return Ok(None);
        }

        let file = match OpenOptions::new().read(true).write(true).open(lock_path) {
            Ok(f) => f,
            Err(_) => return Ok(None),
        };

        let mut rwlock = RwLock::new(file);
        match rwlock.try_write() {
            Ok(_) => {
                // Lock was successfully acquired, meaning no active daemon is
                // holding the lock.
                Ok(None)
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                // The lock itself proves a daemon is running. On Windows the
                // locked byte cannot be read through a second file handle, so
                // the PID record starts at byte 1.
                let mut record = [0; LOCK_PID_RECORD_LEN];
                let pid = fs::File::open(lock_path)
                    .and_then(|mut file| {
                        file.seek(SeekFrom::Start(LOCK_PID_OFFSET))?;
                        file.read_exact(&mut record)
                    })
                    .ok()
                    .and_then(|_| parse_pid_record(&record));
                Ok(Some(pid.unwrap_or(0)))
            }
            Err(error) => Err(error)
                .with_context(|| format!("failed to check daemon lock at {}", lock_path.display())),
        }
    }
}

fn parse_pid_record(record: &[u8; LOCK_PID_RECORD_LEN]) -> Option<u32> {
    let record = std::str::from_utf8(record).ok()?;
    let pid = record.strip_prefix('#')?.trim();
    if pid.len() != 10 || !pid.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    pid.parse().ok()
}

/// Attempt to terminate a running daemon process by PID.
pub fn kill_process(pid: u32) -> Result<()> {
    if pid == 0 {
        return Ok(());
    }

    #[cfg(unix)]
    {
        use std::process::Command;
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .output();
        for _ in 0..50 {
            std::thread::sleep(std::time::Duration::from_millis(100));
            if let Ok(None) = InstanceLock::check_running() {
                return Ok(());
            }
        }
        let _ = Command::new("kill").args(["-9", &pid.to_string()]).output();
    }

    #[cfg(windows)]
    {
        use std::process::Command;
        let output = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F"])
            .output()
            .context("failed to execute taskkill")?;
        if !output.status.success() {
            let details = String::from_utf8_lossy(&output.stderr);
            let details = if details.trim().is_empty() {
                String::from_utf8_lossy(&output.stdout)
            } else {
                details
            };
            bail!(
                "taskkill failed to terminate daemon PID {pid} ({}): {}",
                output.status,
                details.trim()
            );
        }
    }

    Ok(())
}

pub fn lock_file_path() -> Result<PathBuf> {
    Ok(AppPaths::discover()?.lock_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_singleton_lock() {
        let temp_dir =
            std::env::temp_dir().join(format!("test_daemon_lock_{}", std::process::id()));
        let _ = fs::create_dir_all(&temp_dir);
        let lock_path = temp_dir.join("test.lock");

        // Initially nothing is running
        assert_eq!(InstanceLock::check_running_at(&lock_path).unwrap(), None);

        // First acquisition should succeed
        let lock1 = InstanceLock::acquire_at(&lock_path);
        assert!(lock1.is_ok());

        // Lock is now active, check_running should report Some(PID)
        let running = InstanceLock::check_running_at(&lock_path).unwrap();
        assert_eq!(running, Some(std::process::id()));

        // Second acquisition on the same file should fail
        let lock2 = InstanceLock::acquire_at(&lock_path);
        assert!(lock2.is_err());
        let err_msg = lock2.unwrap_err().to_string();
        assert!(err_msg.contains("another instance of agentdeckd is already running"));

        // Clean up
        let _ = fs::remove_file(lock_path);
        let _ = fs::remove_dir_all(temp_dir);
    }

    #[test]
    fn parses_pid_record_outside_locked_byte() {
        assert_eq!(parse_pid_record(b"#0000012345\n"), Some(12345));
        assert_eq!(parse_pid_record(b"00000012345\n"), None);
    }
}
