use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};

pub(crate) const BROWSER_BINARY_NAME: &str = if cfg!(windows) {
    "browser4agent.exe"
} else {
    "browser4agent"
};

/// The on-disk layout. Resolving a path never creates or deletes anything.
#[derive(Clone, Debug)]
pub(crate) struct AppPaths {
    root: PathBuf,
}

impl AppPaths {
    pub fn discover() -> Result<Self> {
        let root = dirs::data_local_dir()
            .context("failed to resolve the local application data directory")?
            .join("agentdeck");
        Ok(Self::new(root))
    }

    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn config_file(&self) -> PathBuf {
        self.root.join("daemon.json")
    }

    pub fn awake_status_file(&self) -> PathBuf {
        self.root.join("awake_status.json")
    }

    pub fn lock_file(&self) -> PathBuf {
        self.root.join("daemon.lock")
    }

    pub fn peers_file(&self) -> PathBuf {
        self.root.join("remote_peers_v1.json")
    }

    pub fn logs_dir(&self) -> PathBuf {
        self.root.join("logs")
    }

    /// Generated render skills mounted as ACP additional directories.
    pub fn skills_dir(&self) -> PathBuf {
        self.root.join("skills")
    }

    /// Last ACP registry fetched from the CDN.
    pub fn registry_file(&self) -> PathBuf {
        self.root.join("registry.json")
    }

    /// User-defined agents launched by a local command; kept by reset.
    pub fn custom_agents_file(&self) -> PathBuf {
        self.root.join("custom_agents.json")
    }

    /// Scheduled tasks (`tasks.rs`).
    pub fn tasks_file(&self) -> PathBuf {
        self.root.join("tasks.json")
    }

    /// Run history of one scheduled task, one JSON object per line.
    pub fn task_runs_file(&self, task_id: &str) -> PathBuf {
        self.root.join("task_runs").join(format!("{task_id}.jsonl"))
    }

    /// Host-side session metadata (`title`, `updatedAt`, soft `deleted`); kept
    /// by reset.
    pub fn session_meta_file(&self) -> PathBuf {
        self.root.join("session_meta.json")
    }

    /// Global shared memory file across agents and sessions; kept by reset.
    pub fn memory_file(&self) -> PathBuf {
        self.root.join("memory.md")
    }

    pub(crate) fn agents_dir(&self) -> PathBuf {
        self.root.join("agents")
    }

    pub fn agent(&self, id: &str) -> AgentPaths {
        AgentPaths::new(self.agents_dir().join(id))
    }

    /// Managed `browser4agent` installation directory; kept by reset.
    pub fn browser_dir(&self) -> PathBuf {
        self.root.join("browser4agent")
    }

    pub fn browser_binary(&self) -> PathBuf {
        self.browser_dir().join(BROWSER_BINARY_NAME)
    }

    pub fn browser_version_file(&self) -> PathBuf {
        self.browser_dir().join("version")
    }

    /// Caller must hold the instance lock. Configuration and installed agents
    /// are preserved.
    pub fn clear_runtime_state(&self) -> Result<()> {
        remove_if_present(&self.awake_status_file(), |path| fs::remove_file(path))?;
        remove_if_present(&self.peers_file(), |path| fs::remove_file(path))?;
        remove_if_present(&self.logs_dir(), |path| fs::remove_dir_all(path))?;
        match fs::read_dir(self.agents_dir()) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry?;
                    if entry.file_type()?.is_dir() {
                        let agent = AgentPaths::new(entry.path());
                        remove_if_present(&agent.install_dir(), |path| fs::remove_dir_all(path))?;
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error).context("failed to read agent runtime directory"),
        }
        Ok(())
    }
}

/// Installed binaries, disposable download staging and owned state for one
/// managed agent.
#[derive(Clone, Debug)]
pub(crate) struct AgentPaths {
    root: PathBuf,
}

impl AgentPaths {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn install_dir(&self) -> PathBuf {
        self.root.join("install")
    }

    pub fn version_dir(&self, version: &str) -> PathBuf {
        self.root.join("versions").join(version)
    }

    pub fn manifest_file(&self) -> PathBuf {
        self.root.join("managed-binary.json")
    }

    pub fn npx_manifest_file(&self) -> PathBuf {
        self.root.join("npx-manifest.json")
    }

    /// Agent state AgentDeck owns, such as the free agent's sessions; kept by
    /// reset.
    pub fn data_dir(&self) -> PathBuf {
        self.root.join("data")
    }
}

pub(crate) fn ensure_dir(path: &Path) -> Result<()> {
    fs::create_dir_all(path)
        .with_context(|| format!("failed to create directory: {}", path.display()))
}

pub(crate) fn write_file_atomic(path: &Path, bytes: impl AsRef<[u8]>) -> Result<()> {
    if let Some(parent) = path.parent() {
        ensure_dir(parent)?;
    }
    let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&temporary, bytes)
        .with_context(|| format!("failed to write temporary file: {}", temporary.display()))?;
    if let Err(err) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(err).with_context(|| format!("failed to replace file: {}", path.display()));
    }
    Ok(())
}

fn remove_if_present(path: &Path, remove: impl FnOnce(&Path) -> std::io::Result<()>) -> Result<()> {
    match remove(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).with_context(|| format!("failed to remove {}", path.display())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_removes_state_but_preserves_configuration_and_installed_agents() {
        let root = std::env::temp_dir().join(format!("agentdeck-reset-{}", std::process::id()));
        let preserved = [
            "daemon.json",
            "daemon.lock",
            "session_meta.json",
            "memory.md",
            "agents/codex/managed-binary.json",
            "agents/codex/versions/1.0/agent",
        ];
        let removed = [
            "remote_peers_v1.json",
            "logs/agentdeckd.2026-01-01.log",
            "agents/codex/install/partial/archive.zip",
        ];
        for file in preserved.iter().chain(removed.iter()) {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "test data").unwrap();
        }
        AppPaths::new(root.clone()).clear_runtime_state().unwrap();
        AppPaths::new(root.clone()).clear_runtime_state().unwrap();
        for file in preserved {
            assert_eq!(fs::read_to_string(root.join(file)).unwrap(), "test data");
        }
        for file in removed {
            assert!(!root.join(file).exists());
        }
        fs::remove_dir_all(root).unwrap();
    }
}
