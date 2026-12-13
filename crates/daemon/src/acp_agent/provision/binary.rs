use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Write},
    path::{Component, Path, PathBuf},
    sync::{Arc, Mutex as StdMutex, OnceLock},
    time::Duration,
};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use super::{
    super::catalog::{AgentCandidate, RegistryBinaryTarget, managed_binary_agent},
    OnUpdateReady, PreparedAgentCommand, append_program, joined_path, user_path_entries,
};
use crate::app_data;

const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(60);
const DOWNLOAD_TOTAL_TIMEOUT: Duration = Duration::from_secs(600);

static AGENT_INSTALL_LOCKS: OnceLock<StdMutex<HashMap<PathBuf, Arc<StdMutex<()>>>>> =
    OnceLock::new();
/// Managed agent root → version with a background update in flight, so two
/// starts don't download the same version twice and a prune keeps it until the
/// manifest points at it.
pub(super) static AGENT_UPDATES: OnceLock<StdMutex<HashMap<PathBuf, String>>> = OnceLock::new();
/// Executables of managed versions in use by a live agent process. A start that
/// switches to a newer version must not delete a directory still listed here.
static MANAGED_BINARY_USES: OnceLock<StdMutex<HashMap<PathBuf, usize>>> = OnceLock::new();

pub(super) fn agent_install_lock(root: &Path) -> Arc<StdMutex<()>> {
    let locks = AGENT_INSTALL_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut map = locks.lock().expect("agent install lock table poisoned");
    map.entry(root.to_path_buf())
        .or_insert_with(|| Arc::new(StdMutex::new(())))
        .clone()
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManagedBinaryManifest {
    pub(super) version: String,
    pub(super) command: String,
    #[serde(default)]
    pub(super) args: Vec<String>,
}

pub(super) struct PreparedProgram {
    pub(super) executable: PathBuf,
    pub(super) args: Vec<String>,
}

pub(super) fn safe_join(root: &Path, relative: &str) -> Result<PathBuf> {
    let mut path = root.to_path_buf();
    let mut has_name = false;
    for component in Path::new(relative).components() {
        match component {
            Component::CurDir => {}
            Component::Normal(name) => {
                path.push(name);
                has_name = true;
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                anyhow::bail!("managed agent command escapes its runtime directory")
            }
        }
    }
    if !has_name {
        anyhow::bail!("managed agent command path is empty");
    }
    Ok(path)
}

/// Static status of a downloaded managed binary under `agents/<id>/`.
pub(crate) struct ManagedBinaryInfo {
    pub version: String,
    pub executable: PathBuf,
    pub exists: bool,
}

/// Reads `managed-binary.json` and verifies the target binary file without
/// downloading or executing anything.
pub(crate) fn inspect_managed_binary(
    runtime: &app_data::AgentPaths,
) -> Result<Option<ManagedBinaryInfo>> {
    let path = runtime.manifest_file();
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(error).with_context(|| format!("failed to read {}", path.display()));
        }
    };
    let manifest: ManagedBinaryManifest = serde_json::from_slice(&bytes)
        .with_context(|| format!("invalid manifest at {}", path.display()))?;
    let executable = safe_join(runtime.root(), &manifest.command)?;
    let exists = executable.is_file();
    Ok(Some(ManagedBinaryInfo {
        version: manifest.version,
        executable,
        exists,
    }))
}

pub(super) fn read_manifest(runtime: &app_data::AgentPaths) -> Option<ManagedBinaryManifest> {
    let bytes = fs::read(runtime.manifest_file()).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn prepared_from_manifest(
    runtime: &app_data::AgentPaths,
    manifest: &ManagedBinaryManifest,
) -> Option<PreparedProgram> {
    let executable = safe_join(runtime.root(), &manifest.command).ok()?;
    executable.is_file().then(|| PreparedProgram {
        executable,
        args: manifest.args.clone(),
    })
}

pub(super) fn cached_managed_binary(
    runtime: &app_data::AgentPaths,
    version: &str,
) -> Option<PreparedProgram> {
    let manifest = read_manifest(runtime)?;
    if manifest.version != version {
        return None;
    }
    prepared_from_manifest(runtime, &manifest)
}

fn extract_zip(archive_path: &Path, destination: &Path) -> Result<()> {
    let file = File::open(archive_path)
        .with_context(|| format!("failed to open agent archive: {}", archive_path.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .with_context(|| format!("failed to read zip archive: {}", archive_path.display()))?;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .context("failed to read zip entry")?;
        let Some(enclosed_name) = entry.enclosed_name() else {
            continue;
        };
        let output_path = destination.join(enclosed_name);
        if entry.is_dir() {
            fs::create_dir_all(&output_path).with_context(|| {
                format!("failed to create directory: {}", output_path.display())
            })?;
            continue;
        }
        if let Some(parent) = output_path.parent() {
            fs::create_dir_all(parent).with_context(|| {
                format!("failed to create parent directory: {}", parent.display())
            })?;
        }
        let mut output = File::create(&output_path).with_context(|| {
            format!("failed to create extracted file: {}", output_path.display())
        })?;
        io::copy(&mut entry, &mut output)
            .with_context(|| format!("failed to extract agent file: {}", output_path.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Some(mode) = entry.unix_mode() {
                let _ = fs::set_permissions(&output_path, fs::Permissions::from_mode(mode));
            }
        }
    }
    Ok(())
}

pub(super) fn extract_agent_archive(
    archive_path: &Path,
    archive_url: &str,
    destination: &Path,
) -> Result<()> {
    let path = archive_url.split('?').next().unwrap_or(archive_url);
    if path.ends_with(".tar.gz") || path.ends_with(".tgz") {
        let file = File::open(archive_path)
            .with_context(|| format!("failed to open agent archive: {}", archive_path.display()))?;
        let tar = flate2::read::GzDecoder::new(file);
        let mut archive = tar::Archive::new(tar);
        archive
            .unpack(destination)
            .context("failed to extract agent tar archive")?;
        return Ok(());
    }
    if path.ends_with(".zip") {
        return extract_zip(archive_path, destination);
    }
    #[cfg(unix)]
    if path.ends_with(".tar.bz2") || path.ends_with(".tbz") {
        let status = std::process::Command::new("tar")
            .arg("-xjf")
            .arg(archive_path)
            .arg("-C")
            .arg(destination)
            .status()
            .context("failed to run tar -xjf")?;
        if !status.success() {
            anyhow::bail!("tar -xjf failed with status: {status}");
        }
        return Ok(());
    }
    // Single uncompressed binary or .exe
    let file_name = Path::new(&path).file_name().unwrap_or_default();
    let dest_file = destination.join(file_name);
    fs::copy(archive_path, &dest_file).context("failed to copy agent binary")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dest_file, fs::Permissions::from_mode(0o755));
    }
    Ok(())
}

pub(super) fn download_archive(
    archive_url: reqwest::Url,
    destination: &Path,
    connect_timeout: Duration,
    read_timeout: Duration,
    total_timeout: Duration,
) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("failed to initialize the managed agent downloader runtime")?;
    runtime.block_on(download_archive_async(
        archive_url,
        destination,
        connect_timeout,
        read_timeout,
        total_timeout,
    ))
}

async fn download_archive_async(
    archive_url: reqwest::Url,
    destination: &Path,
    connect_timeout: Duration,
    read_timeout: Duration,
    total_timeout: Duration,
) -> Result<()> {
    let client = reqwest::Client::builder()
        .connect_timeout(connect_timeout)
        .read_timeout(read_timeout)
        .timeout(total_timeout)
        .user_agent(format!("agentdeckd/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .context("failed to create the managed agent downloader")?;

    let mut response = client
        .get(archive_url)
        .send()
        .await
        .context("failed to download the managed agent binary")?
        .error_for_status()
        .context("the agent download returned an error")?;
    let mut archive_file = File::create(destination)
        .with_context(|| format!("failed to create download file: {}", destination.display()))?;
    while let Some(chunk) = response
        .chunk()
        .await
        .context("failed to save the managed agent archive")?
    {
        archive_file
            .write_all(&chunk)
            .context("failed to save the managed agent archive")?;
    }
    archive_file
        .sync_all()
        .context("failed to flush the agent archive to disk")?;
    Ok(())
}

pub(super) fn install_registry_binary(
    runtime: &app_data::AgentPaths,
    registry_id: &str,
    version: &str,
    binary: &RegistryBinaryTarget,
    on_install: &dyn Fn(),
) -> Result<PreparedProgram> {
    let install_lock = agent_install_lock(runtime.root());
    let _guard = install_lock.lock().expect("agent install lock poisoned");

    if let Some(program) = cached_managed_binary(runtime, version) {
        tracing::info!("Reusing cached managed {registry_id} binary");
        return Ok(program);
    }
    on_install();

    let archive_url = reqwest::Url::parse(&binary.archive)
        .context("ACP registry returned an invalid agent archive URL")?;

    let version_dir = runtime.version_dir(version);
    let install_root = runtime
        .install_dir()
        .join(format!("{registry_id}-{version}"));
    let unpack_dir = install_root.join("unpack");
    let downloaded_archive = install_root.join(
        archive_url
            .path_segments()
            .and_then(|mut segments| segments.next_back())
            .filter(|last| !last.is_empty())
            .unwrap_or("agent-archive"),
    );

    let _ = fs::remove_dir_all(&install_root);
    fs::create_dir_all(&unpack_dir).with_context(|| {
        format!(
            "failed to create managed agent install directory: {}",
            unpack_dir.display()
        )
    })?;

    let result = (|| {
        download_archive(
            archive_url,
            &downloaded_archive,
            DOWNLOAD_CONNECT_TIMEOUT,
            DOWNLOAD_READ_TIMEOUT,
            DOWNLOAD_TOTAL_TIMEOUT,
        )?;

        tracing::info!(
            "Extracting managed {registry_id} binary to {}",
            unpack_dir.display()
        );
        extract_agent_archive(&downloaded_archive, &binary.archive, &unpack_dir)?;

        let source_executable = safe_join(&unpack_dir, &binary.cmd)?;
        if !source_executable.is_file() {
            anyhow::bail!(
                "managed agent archive did not extract the expected executable: {}",
                source_executable.display()
            );
        }

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&source_executable, fs::Permissions::from_mode(0o755));
        }

        if version_dir.is_dir() {
            let _ = fs::remove_dir_all(&version_dir);
        }
        if let Some(parent) = version_dir.parent() {
            fs::create_dir_all(parent).with_context(|| {
                format!(
                    "failed to create runtime version parent directory: {}",
                    parent.display()
                )
            })?;
        }
        fs::rename(&unpack_dir, &version_dir).with_context(|| {
            format!("failed to move managed agent to {}", version_dir.display())
        })?;

        let executable = safe_join(&version_dir, &binary.cmd)?;
        let relative_command = executable
            .strip_prefix(runtime.root())
            .context("failed to construct the managed agent relative command")?
            .to_string_lossy()
            .into_owned();

        let manifest = ManagedBinaryManifest {
            version: version.to_string(),
            command: relative_command,
            args: binary.args.clone(),
        };
        let manifest_path = runtime.manifest_file();
        app_data::write_file_atomic(
            &manifest_path,
            serde_json::to_vec_pretty(&manifest)
                .context("failed to serialize the managed agent manifest")?,
        )
        .with_context(|| {
            format!(
                "failed to write managed agent manifest: {}",
                manifest_path.display()
            )
        })?;

        Ok(PreparedProgram {
            executable,
            args: manifest.args,
        })
    })();
    let _ = fs::remove_dir_all(&install_root);
    result
}

/// The installed binary when it is already the requested version; otherwise a
/// start keeps the installed version and (when `on_update_ready` is set)
/// downloads the new one in the background. Only a first install (nothing
/// usable on disk) waits for the download.
pub(super) fn resolve_registry_binary(
    runtime: &app_data::AgentPaths,
    registry_id: &str,
    version: &str,
    binary: &RegistryBinaryTarget,
    on_update_ready: Option<OnUpdateReady>,
    on_install: &dyn Fn(),
) -> Result<(PreparedProgram, ManagedBinaryUse)> {
    if let Some(manifest) = read_manifest(runtime)
        && let Some(program) = prepared_from_manifest(runtime, &manifest)
    {
        let lease = ManagedBinaryUse::acquire(&program.executable);
        if program.executable.is_file() {
            if manifest.version == version {
                tracing::info!("Reusing cached managed {registry_id} binary");
                prune_other_versions(runtime, version);
            } else if let Some(on_update_ready) = on_update_ready {
                tracing::info!(
                    "Using the installed {registry_id} while version {version} downloads in the \
                     background"
                );
                spawn_managed_binary_update(
                    runtime.clone(),
                    registry_id,
                    version,
                    binary,
                    on_update_ready,
                );
            } else {
                tracing::info!("Reusing installed managed {registry_id} binary");
            }
            return Ok((program, lease));
        }
    }
    let program = install_registry_binary(runtime, registry_id, version, binary, on_install)?;
    let lease = ManagedBinaryUse::acquire(&program.executable);
    prune_other_versions(runtime, version);
    Ok((program, lease))
}

/// Keeps the managed executable's version directory alive while its process
/// runs.
pub(in crate::acp_agent) struct ManagedBinaryUse(PathBuf);

impl ManagedBinaryUse {
    fn acquire(executable: &Path) -> Self {
        let uses = MANAGED_BINARY_USES.get_or_init(|| StdMutex::new(HashMap::new()));
        *uses
            .lock()
            .expect("managed binary use table poisoned")
            .entry(executable.to_path_buf())
            .or_default() += 1;
        Self(executable.to_path_buf())
    }
}

impl Drop for ManagedBinaryUse {
    fn drop(&mut self) {
        if let Some(uses) = MANAGED_BINARY_USES.get()
            && let Ok(mut uses) = uses.lock()
            && let Some(count) = uses.get_mut(&self.0)
        {
            *count -= 1;
            if *count == 0 {
                uses.remove(&self.0);
            }
        }
    }
}

/// Drop versions other than `version` now that a runtime switched to it, except
/// the installed version (the manifest still points at it), the one downloading
/// in the background, and directories a live process still uses (`free` and
/// `opencode` share one).
pub(super) fn prune_other_versions(runtime: &app_data::AgentPaths, version: &str) {
    let mut keep = vec![runtime.version_dir(version)];
    if let Some(manifest_version) = read_manifest(runtime).map(|manifest| manifest.version) {
        keep.push(runtime.version_dir(&manifest_version));
    }
    let pending_version = AGENT_UPDATES.get().and_then(|updates| {
        let updates = updates.lock().ok()?;
        updates.get(runtime.root()).cloned()
    });
    if let Some(pending_version) = pending_version {
        keep.push(runtime.version_dir(&pending_version));
    }
    let Ok(entries) = fs::read_dir(runtime.root().join("versions")) else {
        return;
    };
    let active: Vec<PathBuf> = MANAGED_BINARY_USES
        .get()
        .and_then(|uses| {
            uses.lock()
                .ok()
                .map(|uses| uses.keys().cloned().collect::<Vec<_>>())
        })
        .unwrap_or_default();
    for entry in entries.flatten() {
        let path = entry.path();
        if keep.contains(&path) {
            continue;
        }
        if active
            .iter()
            .any(|executable| executable.starts_with(&path))
        {
            continue;
        }
        if let Err(err) = fs::remove_dir_all(&path)
            && err.kind() != io::ErrorKind::NotFound
        {
            tracing::warn!(
                "Failed to remove old managed agent version {}: {err}",
                path.display()
            );
        }
    }
}

/// Removes its root from `AGENT_UPDATES` even if the download panics, so the
/// next start can retry.
struct ManagedUpdateGuard(PathBuf);

impl Drop for ManagedUpdateGuard {
    fn drop(&mut self) {
        if let Some(updates) = AGENT_UPDATES.get()
            && let Ok(mut updates) = updates.lock()
        {
            updates.remove(&self.0);
        }
    }
}

fn spawn_managed_binary_update(
    runtime: app_data::AgentPaths,
    registry_id: &str,
    version: &str,
    binary: &RegistryBinaryTarget,
    on_update_ready: OnUpdateReady,
) {
    let root = runtime.root().to_path_buf();
    {
        let updates = AGENT_UPDATES.get_or_init(|| StdMutex::new(HashMap::new()));
        let mut updates = updates.lock().expect("agent update lock table poisoned");
        if updates.contains_key(&root) {
            return;
        }
        updates.insert(root.clone(), version.to_string());
    }
    let registry_id = registry_id.to_string();
    let version = version.to_string();
    let binary = binary.clone();
    std::thread::spawn(move || {
        let _guard = ManagedUpdateGuard(runtime.root().to_path_buf());
        tracing::info!("Updating managed {registry_id} to {version} in the background");
        match install_registry_binary(&runtime, &registry_id, &version, &binary, &|| {}) {
            Ok(_) => {
                tracing::info!("Managed {registry_id} updated to {version}");
                on_update_ready(&registry_id);
            }
            Err(err) => tracing::warn!("Failed to update managed {registry_id}: {err:#}"),
        }
    });
}

pub(super) fn prepare_native_command(
    candidate: &AgentCandidate,
    user_cli: Option<PathBuf>,
    version: &str,
    binary: &RegistryBinaryTarget,
    on_update_ready: Option<OnUpdateReady>,
    on_install: &dyn Fn(),
) -> Result<PreparedAgentCommand> {
    let mut managed = None;
    let program = if let Some(executable) = user_cli {
        tracing::info!(
            "Using user-installed {} CLI: {}",
            candidate.name,
            executable.display()
        );
        PreparedProgram {
            executable,
            args: binary.args.clone(),
        }
    } else {
        let owner = managed_binary_agent(&candidate.id);
        let runtime = app_data::AppPaths::discover()?.agent(owner);
        tracing::info!(
            "Using managed {} CLI from {}",
            candidate.name,
            runtime.root().display()
        );
        let (program, lease) = resolve_registry_binary(
            &runtime,
            owner,
            version,
            binary,
            on_update_ready,
            on_install,
        )?;
        managed = Some(lease);
        program
    };
    let path_entries = user_path_entries();
    let mut command = vec![format!(
        "PATH={}",
        joined_path(&path_entries)?.to_string_lossy()
    )];
    for (k, v) in &binary.env {
        command.push(format!("{k}={v}"));
    }
    append_program(&mut command, &program.executable, &program.args);
    Ok(PreparedAgentCommand { command, managed })
}
