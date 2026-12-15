use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    fs,
    path::Path,
    sync::{Mutex as StdMutex, OnceLock},
};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use super::{
    super::catalog::AgentCandidate, OnUpdateReady, append_program, executable_command,
    find_working_command, joined_path, user_path_entries,
};
use crate::app_data;

/// npx package specs with a prefetch in flight, so concurrent starts don't run
/// the same `npx` prefetch twice.
static NPX_PREFETCHES: OnceLock<StdMutex<HashSet<String>>> = OnceLock::new();

#[derive(Debug, Deserialize, Serialize)]
struct NpxManifest {
    packages: Vec<String>,
}

pub(super) fn read_npx_manifest(runtime: &app_data::AgentPaths) -> Option<Vec<String>> {
    let bytes = fs::read(runtime.npx_manifest_file()).ok()?;
    let manifest: NpxManifest = serde_json::from_slice(&bytes).ok()?;
    (!manifest.packages.is_empty()).then_some(manifest.packages)
}

pub(super) fn write_npx_manifest(runtime: &app_data::AgentPaths, packages: &[String]) {
    let Ok(bytes) = serde_json::to_vec_pretty(&NpxManifest {
        packages: packages.to_vec(),
    }) else {
        return;
    };
    if let Err(err) = app_data::write_file_atomic(&runtime.npx_manifest_file(), bytes) {
        tracing::warn!(
            "Failed to save npx manifest {}: {err}",
            runtime.npx_manifest_file().display()
        );
    }
}

/// Prefetch the new pinned package list into its own `_npx/<hash>` directory
/// without touching the running version's cache, then update the manifest so
/// the next start switches to it.
fn spawn_npx_prefetch(
    runtime: app_data::AgentPaths,
    agent_id: &str,
    npx: &Path,
    packages: &[String],
    path: OsString,
    env: &HashMap<String, String>,
    on_update_ready: OnUpdateReady,
) {
    let key = packages.join("\n");
    {
        let prefetches = NPX_PREFETCHES.get_or_init(|| StdMutex::new(HashSet::new()));
        let mut prefetches = prefetches.lock().expect("npx prefetch table poisoned");
        if !prefetches.insert(key.clone()) {
            return;
        }
    }
    let agent_id = agent_id.to_string();
    let npx = npx.to_path_buf();
    let packages = packages.to_vec();
    let env: Vec<(String, String)> = env
        .iter()
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    std::thread::spawn(move || {
        let _guard = NpxPrefetchGuard(key);
        let mut command = executable_command(&npx);
        command.arg("-y");
        for package in &packages {
            command.arg(format!("--package={package}"));
        }
        command
            .args(["--", "node", "-e", ""])
            .env("PATH", path)
            .stdin(std::process::Stdio::null());
        for (key, value) in &env {
            command.env(key, value);
        }
        let names = packages.join(", ");
        match command.output() {
            Ok(output) if output.status.success() => {
                write_npx_manifest(&runtime, &packages);
                tracing::info!("Updated npx agent packages: {names}");
                on_update_ready(&agent_id);
            }
            Ok(output) => tracing::warn!(
                "Failed to update npx agent packages {names}: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ),
            Err(err) => tracing::warn!("Failed to update npx agent packages {names}: {err}"),
        }
    });
}

struct NpxPrefetchGuard(String);

impl Drop for NpxPrefetchGuard {
    fn drop(&mut self) {
        if let Some(prefetches) = NPX_PREFETCHES.get()
            && let Ok(mut prefetches) = prefetches.lock()
        {
            prefetches.remove(&self.0);
        }
    }
}

/// Keeps launching the last cached package list while a registry bump
/// prefetches into a separate npx cache directory in the background.
pub(super) fn resolve_npx_packages(
    runtime: &app_data::AgentPaths,
    agent_id: &str,
    npx: &Path,
    target: &[String],
    path: OsString,
    env: &HashMap<String, String>,
    on_update_ready: Option<OnUpdateReady>,
) -> Vec<String> {
    if let Some(cached) = read_npx_manifest(runtime) {
        if cached != target
            && let Some(on_update_ready) = on_update_ready
        {
            spawn_npx_prefetch(
                runtime.clone(),
                agent_id,
                npx,
                target,
                path,
                env,
                on_update_ready,
            );
        }
        return cached;
    }
    write_npx_manifest(runtime, target);
    target.to_vec()
}

pub(super) fn prepare_npx_command(
    candidate: &AgentCandidate,
    package: &str,
    args: &[String],
    env: &HashMap<String, String>,
    on_update_ready: Option<OnUpdateReady>,
) -> Result<Vec<String>> {
    let npx = find_working_command("npx").with_context(|| {
        format!(
            "npx was not found; install Node.js to run {} ({})",
            candidate.name, candidate.id
        )
    })?;
    let path_entries = user_path_entries();
    let path = joined_path(&path_entries)?;
    let mut command = vec![format!("PATH={}", path.to_string_lossy())];
    for (k, v) in env {
        command.push(format!("{k}={v}"));
    }
    let pi_wrapper = candidate.id == "pi-acp" && find_working_command("pi").is_none();
    let target = if pi_wrapper {
        vec![
            "@earendil-works/pi-coding-agent".to_string(),
            package.to_string(),
        ]
    } else {
        vec![package.to_string()]
    };
    let (packages, cached) = match app_data::AppPaths::discover() {
        Ok(paths) => {
            let runtime = paths.agent(&candidate.id);
            let cached = read_npx_manifest(&runtime).is_some();
            (
                resolve_npx_packages(
                    &runtime,
                    &candidate.id,
                    &npx,
                    &target,
                    path,
                    env,
                    on_update_ready,
                ),
                cached,
            )
        }
        Err(_) => (target, false),
    };
    let mut npx_args = vec!["-y".to_string()];
    if cached {
        npx_args.push("--prefer-offline".to_string());
    }
    if packages.len() > 1 {
        for package in &packages {
            npx_args.push("-p".to_string());
            npx_args.push(package.clone());
        }
        npx_args.push("pi-acp".to_string());
    } else {
        npx_args.push(packages[0].clone());
    }
    npx_args.extend(args.iter().cloned());
    append_program(&mut command, &npx, &npx_args);
    Ok(command)
}
