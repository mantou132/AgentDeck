use std::{
    collections::{HashMap, HashSet},
    env,
    ffi::OsString,
    fs::{self, File},
    io::{self, Write},
    path::{Component, Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex as StdMutex, OnceLock},
    time::Duration,
};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use super::catalog::{AgentCandidate, AgentLaunch, RegistryBinaryTarget, managed_binary_agent};
use crate::app_data;

const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(60);
const DOWNLOAD_TOTAL_TIMEOUT: Duration = Duration::from_secs(600);

static AGENT_INSTALL_LOCKS: OnceLock<StdMutex<HashMap<PathBuf, Arc<StdMutex<()>>>>> =
    OnceLock::new();
/// Managed agent root → version with a background update in flight, so two
/// starts don't download the same version twice and a prune keeps it until the
/// manifest points at it.
static AGENT_UPDATES: OnceLock<StdMutex<HashMap<PathBuf, String>>> = OnceLock::new();
/// Executables of managed versions in use by a live agent process. A start that
/// switches to a newer version must not delete a directory still listed here.
static MANAGED_BINARY_USES: OnceLock<StdMutex<HashMap<PathBuf, usize>>> = OnceLock::new();
/// npx package specs with a prefetch in flight, so concurrent starts don't run
/// the same `npx` prefetch twice.
static NPX_PREFETCHES: OnceLock<StdMutex<HashSet<String>>> = OnceLock::new();

fn agent_install_lock(root: &Path) -> Arc<StdMutex<()>> {
    let locks = AGENT_INSTALL_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()));
    let mut map = locks.lock().expect("agent install lock table poisoned");
    map.entry(root.to_path_buf())
        .or_insert_with(|| Arc::new(StdMutex::new(())))
        .clone()
}

/// Browsers launched from Finder/Dock only inherit macOS' minimal PATH, which
/// hides CLIs installed under Homebrew or user-local tool managers. Extend the
/// inherited PATH with the usual install locations before probing/launching.
pub(crate) fn user_path_entries() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = env::var_os("PATH")
        .map(|path| env::split_paths(&path).collect())
        .unwrap_or_default();
    if !cfg!(windows) {
        let mut extras = vec![
            PathBuf::from("/opt/homebrew/bin"), // Homebrew on Apple Silicon
            PathBuf::from("/opt/homebrew/sbin"),
            PathBuf::from("/usr/local/bin"), // Homebrew on Intel, npm global
        ];
        if let Some(home) = dirs::home_dir() {
            extras.push(home.join(".local/bin")); // uv/pipx style user installs
            extras.push(home.join(".cargo/bin"));
            extras.push(home.join(".volta/bin"));
            extras.push(home.join("Library/pnpm"));
        }
        for dir in extras {
            if dir.is_dir() && !paths.contains(&dir) {
                paths.push(dir);
            }
        }
    }
    paths
}

fn joined_path(paths: &[PathBuf]) -> Result<OsString> {
    env::join_paths(paths).context("failed to construct the agent PATH")
}

#[cfg(not(windows))]
fn executable_candidates(name: &str) -> Vec<PathBuf> {
    user_path_entries()
        .into_iter()
        .map(|dir| dir.join(name))
        .collect()
}

#[cfg(windows)]
fn executable_candidates(name: &str) -> Vec<PathBuf> {
    let names = if Path::new(name).extension().is_some() {
        vec![OsString::from(name)]
    } else {
        let extensions = env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
        extensions
            .split(';')
            .filter(|extension| !extension.is_empty())
            .map(|extension| OsString::from(format!("{name}{extension}")))
            .collect()
    };
    let mut candidates = Vec::new();
    for dir in user_path_entries() {
        for name in &names {
            candidates.push(dir.join(name));
        }
    }
    candidates
}

fn is_windows_batch_script(path: &Path) -> bool {
    cfg!(windows)
        && path.extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
        })
}

fn executable_command(executable: &Path) -> Command {
    if is_windows_batch_script(executable) {
        let mut cmd = Command::new("cmd");
        cmd.args(["/D", "/C"]).arg(executable);
        return cmd;
    }
    Command::new(executable)
}

fn executable_works(executable: &Path, path_entries: &[PathBuf]) -> bool {
    if !executable.is_file() {
        return false;
    }
    let mut command = executable_command(executable);
    command.arg("--version");
    if let Ok(path) = joined_path(path_entries) {
        command.env("PATH", path);
    }
    command
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false)
}

fn find_working_command(name: &str) -> Option<PathBuf> {
    let path_entries = user_path_entries();
    executable_candidates(name)
        .into_iter()
        .find(|executable| executable_works(executable, &path_entries))
}

fn append_program(command: &mut Vec<String>, executable: &Path, args: &[String]) {
    if is_windows_batch_script(executable) {
        command.extend(["cmd".to_string(), "/D".to_string(), "/C".to_string()]);
    }
    command.push(executable.to_string_lossy().into_owned());
    command.extend(args.iter().cloned());
}

/// On Windows, resolves a bare command name via `PATHEXT` and wraps `.cmd` /
/// `.bat` targets in `cmd /D /C` so `Command::new` can spawn them directly.
pub(super) fn resolve_program_for_spawn(program: &str, args: &[String]) -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        if program.eq_ignore_ascii_case("cmd") || program.eq_ignore_ascii_case("cmd.exe") {
            return (program.to_string(), args.to_vec());
        }
        let resolved = if !program.contains('/') && !program.contains('\\') {
            executable_candidates(program)
                .into_iter()
                .find(|candidate| candidate.is_file())
                .unwrap_or_else(|| PathBuf::from(program))
        } else {
            PathBuf::from(program)
        };
        if is_windows_batch_script(&resolved) {
            let mut wrapped_args = Vec::with_capacity(args.len() + 3);
            wrapped_args.extend([
                "/D".to_string(),
                "/C".to_string(),
                resolved.to_string_lossy().into_owned(),
            ]);
            wrapped_args.extend(args.iter().cloned());
            return ("cmd".to_string(), wrapped_args);
        }
        return (resolved.to_string_lossy().into_owned(), args.to_vec());
    }
    #[cfg(not(windows))]
    {
        (program.to_string(), args.to_vec())
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ManagedBinaryManifest {
    version: String,
    command: String,
    #[serde(default)]
    args: Vec<String>,
}

struct PreparedProgram {
    executable: PathBuf,
    args: Vec<String>,
}

/// A prepared launch and the lease that keeps its managed version on disk
/// while the process runs. Callers must hold it until the agent exits.
pub(super) struct PreparedAgentCommand {
    pub(super) command: Vec<String>,
    pub(super) managed: Option<ManagedBinaryUse>,
}

fn safe_join(root: &Path, relative: &str) -> Result<PathBuf> {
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

/// Static, side-effect-free command lookup used by `agentdeckd doctor`.
/// Checks an explicit path directly or searches `PATH` (plus usual Unix user
/// install directories) without executing the binary.
pub(crate) fn find_command_file(command: &str) -> Option<PathBuf> {
    let path = Path::new(command);
    if command.contains('/') || command.contains('\\') || path.is_absolute() {
        return path.is_file().then(|| path.to_path_buf());
    }
    executable_candidates(command)
        .into_iter()
        .find(|candidate| candidate.is_file())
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

fn read_manifest(runtime: &app_data::AgentPaths) -> Option<ManagedBinaryManifest> {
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

fn cached_managed_binary(runtime: &app_data::AgentPaths, version: &str) -> Option<PreparedProgram> {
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

fn extract_agent_archive(archive_path: &Path, archive_url: &str, destination: &Path) -> Result<()> {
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

fn download_archive(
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

fn install_registry_binary(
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
/// start keeps the installed version and (when `background_update` is set)
/// downloads the new one in the background. Only a first install (nothing
/// usable on disk) waits for the download.
fn resolve_registry_binary(
    runtime: &app_data::AgentPaths,
    registry_id: &str,
    version: &str,
    binary: &RegistryBinaryTarget,
    background_update: bool,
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
            } else if background_update {
                tracing::info!(
                    "Using the installed {registry_id} while version {version} downloads in the \
                     background"
                );
                spawn_managed_binary_update(runtime.clone(), registry_id, version, binary);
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
pub(super) struct ManagedBinaryUse(PathBuf);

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
fn prune_other_versions(runtime: &app_data::AgentPaths, version: &str) {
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
            Ok(_) => tracing::info!("Managed {registry_id} updated to {version}"),
            Err(err) => tracing::warn!("Failed to update managed {registry_id}: {err:#}"),
        }
    });
}

fn prepare_native_command(
    candidate: &AgentCandidate,
    user_cli: Option<PathBuf>,
    version: &str,
    binary: &RegistryBinaryTarget,
    background_update: bool,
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
            background_update,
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

#[derive(Debug, Deserialize, Serialize)]
struct NpxManifest {
    packages: Vec<String>,
}

fn read_npx_manifest(runtime: &app_data::AgentPaths) -> Option<Vec<String>> {
    let bytes = fs::read(runtime.npx_manifest_file()).ok()?;
    let manifest: NpxManifest = serde_json::from_slice(&bytes).ok()?;
    (!manifest.packages.is_empty()).then_some(manifest.packages)
}

fn write_npx_manifest(runtime: &app_data::AgentPaths, packages: &[String]) {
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
    npx: &Path,
    packages: &[String],
    path: OsString,
    env: &HashMap<String, String>,
) {
    let key = packages.join("\n");
    {
        let prefetches = NPX_PREFETCHES.get_or_init(|| StdMutex::new(HashSet::new()));
        let mut prefetches = prefetches.lock().expect("npx prefetch table poisoned");
        if !prefetches.insert(key.clone()) {
            return;
        }
    }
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
fn resolve_npx_packages(
    runtime: &app_data::AgentPaths,
    npx: &Path,
    target: &[String],
    path: OsString,
    env: &HashMap<String, String>,
    background_update: bool,
) -> Vec<String> {
    if let Some(cached) = read_npx_manifest(runtime) {
        if cached != target && background_update {
            spawn_npx_prefetch(runtime.clone(), npx, target, path, env);
        }
        return cached;
    }
    write_npx_manifest(runtime, target);
    target.to_vec()
}

fn prepare_npx_command(
    candidate: &AgentCandidate,
    package: &str,
    args: &[String],
    env: &HashMap<String, String>,
    background_update: bool,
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
    let packages = match app_data::AppPaths::discover() {
        Ok(paths) => resolve_npx_packages(
            &paths.agent(&candidate.id),
            &npx,
            &target,
            path,
            env,
            background_update,
        ),
        Err(_) => target,
    };
    let mut npx_args = vec!["-y".to_string(), "--prefer-offline".to_string()];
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

fn prepare_uvx_command(
    candidate: &AgentCandidate,
    package: &str,
    args: &[String],
    env: &HashMap<String, String>,
) -> Result<Vec<String>> {
    let uvx = find_working_command("uvx").with_context(|| {
        format!(
            "uvx was not found; install uv (Python package runner) to run {} ({})",
            candidate.name, candidate.id
        )
    })?;
    let path_entries = user_path_entries();
    let mut command = vec![format!(
        "PATH={}",
        joined_path(&path_entries)?.to_string_lossy()
    )];
    for (k, v) in env {
        command.push(format!("{k}={v}"));
    }
    let mut uvx_args = vec![package.to_string()];
    uvx_args.extend(args.iter().cloned());
    append_program(&mut command, &uvx, &uvx_args);
    Ok(command)
}

fn prepare_custom_command(
    candidate: &AgentCandidate,
    program: &str,
    args: &[String],
    env: &HashMap<String, String>,
) -> Result<Vec<String>> {
    let executable = if Path::new(program).components().count() > 1 {
        PathBuf::from(program)
    } else {
        executable_candidates(program)
            .into_iter()
            .find(|executable| executable.is_file())
            .with_context(|| {
                format!(
                    "{program} was not found; install it to run {} ({})",
                    candidate.name, candidate.id
                )
            })?
    };
    let path_entries = user_path_entries();
    let mut command = vec![format!(
        "PATH={}",
        joined_path(&path_entries)?.to_string_lossy()
    )];
    for (k, v) in env {
        command.push(format!("{k}={v}"));
    }
    append_program(&mut command, &executable, args);
    Ok(command)
}

/// `on_install` runs before a managed binary is downloaded. `background_update`
/// is only enabled for long-lived daemon runtimes so short-lived CLI commands
/// don't spawn detached downloads or npx prefetches.
pub(super) fn prepare_agent_command(
    candidate: AgentCandidate,
    background_update: bool,
    on_install: &dyn Fn(),
) -> Result<PreparedAgentCommand> {
    let user_cli = candidate.cli.as_deref().and_then(find_working_command);
    match &candidate.launch {
        AgentLaunch::Binary { version, target } => prepare_native_command(
            &candidate,
            user_cli,
            version,
            target,
            background_update,
            on_install,
        ),
        AgentLaunch::Npx { package, args, env } => Ok(PreparedAgentCommand {
            command: prepare_npx_command(&candidate, package, args, env, background_update)?,
            managed: None,
        }),
        AgentLaunch::Uvx { package, args, env } => Ok(PreparedAgentCommand {
            command: prepare_uvx_command(&candidate, package, args, env)?,
            managed: None,
        }),
        AgentLaunch::Command { command, args, env } => Ok(PreparedAgentCommand {
            command: prepare_custom_command(&candidate, command, args, env)?,
            managed: None,
        }),
    }
}

#[cfg(test)]
mod tests {
    use std::{
        io::{Read, Write},
        net::TcpListener,
        sync::atomic::{AtomicBool, Ordering},
        time::{Duration, SystemTime, UNIX_EPOCH},
    };

    use super::{cached_managed_binary, extract_agent_archive, resolve_registry_binary, safe_join};

    #[test]
    fn npx_keeps_cached_packages_until_manifest_updates() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("agentdeck-npx-{unique}"));
        let runtime = crate::app_data::AgentPaths::new(root.join("qwen"));
        let env = std::collections::HashMap::new();
        let v1 = vec!["@qwen-code/qwen-code@0.29.4".to_string()];
        let v2 = vec!["@qwen-code/qwen-code@0.30.0".to_string()];

        // First launch records the target package list.
        let first = super::resolve_npx_packages(
            &runtime,
            std::path::Path::new("npx"),
            &v1,
            std::ffi::OsString::new(),
            &env,
            false,
        );
        assert_eq!(first, v1);
        assert_eq!(super::read_npx_manifest(&runtime), Some(v1.clone()));

        // A registry bump keeps launching the cached version until a prefetch
        // updates the manifest.
        let bumped = super::resolve_npx_packages(
            &runtime,
            std::path::Path::new("npx"),
            &v2,
            std::ffi::OsString::new(),
            &env,
            false,
        );
        assert_eq!(bumped, v1);

        super::write_npx_manifest(&runtime, &v2);
        let switched = super::resolve_npx_packages(
            &runtime,
            std::path::Path::new("npx"),
            &v2,
            std::ffi::OsString::new(),
            &env,
            false,
        );
        assert_eq!(switched, v2);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn extracts_tar_gz_zip_and_standalone_agents() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("agentdeck-archives-{unique}"));
        std::fs::create_dir_all(&root).unwrap();
        let content = b"agent fixture";
        let executable = "bin/agent.exe";

        let archive_path = root.join("agent.tar.gz");
        let gzip = flate2::write::GzEncoder::new(
            std::fs::File::create(&archive_path).unwrap(),
            flate2::Compression::default(),
        );
        let mut archive = tar::Builder::new(gzip);
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        archive
            .append_data(&mut header, executable, &content[..])
            .unwrap();
        archive.into_inner().unwrap().finish().unwrap();
        let destination = root.join("tar");
        extract_agent_archive(
            &archive_path,
            "https://example.com/agent.tar.gz?download=1",
            &destination,
        )
        .unwrap();
        assert_eq!(
            std::fs::read(destination.join(executable)).unwrap(),
            content
        );

        let archive_path = root.join("agent.zip");
        let mut archive = zip::ZipWriter::new(std::fs::File::create(&archive_path).unwrap());
        archive
            .start_file(executable, zip::write::SimpleFileOptions::default())
            .unwrap();
        archive.write_all(content).unwrap();
        archive.finish().unwrap();
        let destination = root.join("zip");
        extract_agent_archive(&archive_path, "https://example.com/agent.zip", &destination)
            .unwrap();
        assert_eq!(
            std::fs::read(destination.join(executable)).unwrap(),
            content
        );

        let archive_path = root.join("agent.exe");
        std::fs::write(&archive_path, content).unwrap();
        let destination = root.join("standalone");
        std::fs::create_dir_all(&destination).unwrap();
        extract_agent_archive(&archive_path, "https://example.com/agent.exe", &destination)
            .unwrap();
        assert_eq!(
            std::fs::read(destination.join("agent.exe")).unwrap(),
            content
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn managed_binary_command_stays_inside_runtime() {
        let runtime = std::env::temp_dir().join("agentdeck-runtime-root");
        assert_eq!(
            safe_join(&runtime, "./dist-package/cursor-agent").expect("safe path"),
            runtime.join("dist-package").join("cursor-agent")
        );
    }

    #[test]
    fn loads_cached_managed_binary_manifest() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after unix epoch")
            .as_nanos();
        let runtime_dir = std::env::temp_dir().join(format!("agentdeck-cursor-{unique}"));
        let runtime = crate::app_data::AgentPaths::new(runtime_dir.clone());
        let binary_dir = runtime.version_dir("1.0.0");
        std::fs::create_dir_all(&binary_dir).expect("create binary directory");
        let executable = binary_dir.join(if cfg!(windows) {
            "cursor.cmd"
        } else {
            "cursor"
        });
        std::fs::write(&executable, "").expect("write stub executable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755))
                .expect("mark stub executable");
        }
        let manifest = serde_json::json!({
            "version": "1.0.0",
            "command": executable.strip_prefix(&runtime_dir).unwrap().to_string_lossy(),
            "args": ["acp"]
        });
        std::fs::write(
            runtime.manifest_file(),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .expect("write binary manifest");

        let cached = cached_managed_binary(&runtime, "1.0.0").expect("find cached binary");
        assert!(cached_managed_binary(&runtime, "2.0.0").is_none());
        std::fs::remove_dir_all(&runtime_dir).expect("remove runtime directory");

        assert_eq!(cached.executable, executable);
        assert_eq!(cached.args, vec!["acp".to_string()]);
    }

    fn write_cached_stub(
        runtime: &crate::app_data::AgentPaths,
        version: &str,
    ) -> std::path::PathBuf {
        let binary_dir = runtime.version_dir(version);
        std::fs::create_dir_all(&binary_dir).expect("create binary directory");
        let executable = binary_dir.join(if cfg!(windows) { "agent.cmd" } else { "agent" });
        std::fs::write(&executable, "").expect("write stub executable");
        let manifest = serde_json::json!({
            "version": version,
            "command": executable.strip_prefix(runtime.root()).unwrap().to_string_lossy(),
            "args": ["acp"]
        });
        std::fs::write(
            runtime.manifest_file(),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .expect("write binary manifest");
        executable
    }

    fn agent_archive(content: &[u8]) -> Vec<u8> {
        let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        let mut archive = tar::Builder::new(gzip);
        let mut header = tar::Header::new_gnu();
        header.set_size(content.len() as u64);
        header.set_mode(0o755);
        header.set_cksum();
        archive.append_data(&mut header, "agent", content).unwrap();
        archive.into_inner().unwrap().finish().unwrap()
    }

    fn serve_archive(body: Vec<u8>) -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            stream.write_all(&body).unwrap();
            stream.flush().unwrap();
        });
        (format!("http://{addr}/agent.tar.gz"), server)
    }

    #[test]
    fn keeps_using_the_installed_binary_while_a_newer_version_downloads() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("agentdeck-update-{unique}"));
        let paths = crate::app_data::AppPaths::new(root.clone());
        let runtime = paths.agent("agent");
        let installed = write_cached_stub(&runtime, "1.0.0");

        let (archive_url, server) = serve_archive(agent_archive(b"new agent"));
        let target = super::RegistryBinaryTarget {
            archive: archive_url,
            cmd: "agent".to_string(),
            args: vec!["acp".to_string()],
            env: std::collections::HashMap::new(),
            sha256: None,
        };
        let on_install_called = AtomicBool::new(false);

        let (program, installed_lease) =
            resolve_registry_binary(&runtime, "agent", "2.0.0", &target, true, &|| {
                on_install_called.store(true, Ordering::SeqCst);
            })
            .expect("start with the installed version");
        assert_eq!(program.executable, installed);
        assert!(!on_install_called.load(Ordering::SeqCst));

        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while super::read_manifest(&runtime).map(|manifest| manifest.version)
            != Some("2.0.0".to_string())
        {
            assert!(
                std::time::Instant::now() < deadline,
                "background update did not finish"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        server.join().unwrap();

        // Switching to the new version leaves the one still in use alone.
        let (switched, _switched_lease) =
            resolve_registry_binary(&runtime, "agent", "2.0.0", &target, true, &|| {
                panic!("the installed version must be reused");
            })
            .expect("use the updated version");
        assert_eq!(
            switched.executable,
            runtime.version_dir("2.0.0").join("agent")
        );
        assert!(runtime.version_dir("1.0.0").is_dir());

        drop(installed_lease);
        let _latest = resolve_registry_binary(&runtime, "agent", "2.0.0", &target, true, &|| {
            panic!("the installed version must be reused");
        })
        .expect("prune the unused version");
        assert!(!runtime.version_dir("1.0.0").exists());
        assert!(runtime.version_dir("2.0.0").is_dir());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn different_agent_installs_do_not_block_each_other() {
        use std::{
            collections::HashMap,
            sync::atomic::{AtomicBool, Ordering},
        };

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("agentdeck-install-parallel-{unique}"));
        let runtime_a = crate::app_data::AgentPaths::new(root.join("agent-a"));
        let runtime_b = crate::app_data::AgentPaths::new(root.join("agent-b"));
        let executable_b = write_cached_stub(&runtime_b, "1.0.0");

        let lock_a = super::agent_install_lock(runtime_a.root());
        let _guard_a = lock_a.lock().expect("lock agent-a");

        // Another uncached agent can acquire its own install lock concurrently.
        let lock_b = super::agent_install_lock(runtime_b.root());
        assert!(lock_b.try_lock().is_ok());

        // And a cached agent is not blocked while agent-a is installing.
        let on_install_called = AtomicBool::new(false);
        let dummy_target = super::RegistryBinaryTarget {
            archive: "https://example.invalid/agent.tar.gz".to_string(),
            cmd: "agent".to_string(),
            args: vec!["acp".to_string()],
            env: HashMap::new(),
            sha256: None,
        };
        let program =
            super::install_registry_binary(&runtime_b, "agent-b", "1.0.0", &dummy_target, &|| {
                on_install_called.store(true, Ordering::SeqCst)
            })
            .expect("agent-b should resolve without waiting on agent-a");

        assert_eq!(program.executable, executable_b);
        assert!(!on_install_called.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn same_agent_runtime_install_serializes_and_reuses_cache() {
        use std::{
            collections::HashMap,
            sync::{
                Arc,
                atomic::{AtomicBool, Ordering},
                mpsc,
            },
            time::Duration,
        };

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("agentdeck-install-serial-{unique}"));
        let runtime = crate::app_data::AgentPaths::new(root.join("opencode"));

        let lock = super::agent_install_lock(runtime.root());
        let guard = lock.lock().expect("lock shared runtime");

        let (done_tx, done_rx) = mpsc::channel();
        let on_install_called = Arc::new(AtomicBool::new(false));
        let on_install_flag = on_install_called.clone();
        let worker_root = runtime.root().to_path_buf();
        let handle = std::thread::spawn(move || {
            let worker_runtime = crate::app_data::AgentPaths::new(worker_root);
            let dummy_target = super::RegistryBinaryTarget {
                archive: "https://example.invalid/opencode.tar.gz".to_string(),
                cmd: "agent".to_string(),
                args: vec!["acp".to_string()],
                env: HashMap::new(),
                sha256: None,
            };
            let result = super::install_registry_binary(
                &worker_runtime,
                "opencode",
                "1.0.0",
                &dummy_target,
                &|| on_install_flag.store(true, Ordering::SeqCst),
            );
            let _ = done_tx.send(result.map(|program| program.executable));
        });

        assert!(
            done_rx.recv_timeout(Duration::from_millis(50)).is_err(),
            "second install for the same runtime should wait for the first"
        );

        let executable = write_cached_stub(&runtime, "1.0.0");
        drop(guard);

        let resolved = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("second install should unblock after lock release")
            .expect("second install should reuse cached binary");
        handle.join().expect("worker thread should exit cleanly");

        assert_eq!(resolved, executable);
        assert!(!on_install_called.load(Ordering::SeqCst));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn prune_keeps_the_installed_and_downloading_versions() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after unix epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!("agentdeck-prune-{unique}"));
        let runtime = crate::app_data::AgentPaths::new(root.join("agent"));
        let installed = write_cached_stub(&runtime, "1.0.0");
        let pending = runtime.version_dir("2.0.0");
        std::fs::create_dir_all(&pending).unwrap();
        super::AGENT_UPDATES
            .get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
            .lock()
            .unwrap()
            .insert(runtime.root().to_path_buf(), "2.0.0".to_string());

        // A start that asks for a third version must keep the one the manifest
        // points at and the one still downloading.
        super::prune_other_versions(&runtime, "3.0.0");

        assert!(installed.is_file());
        assert!(pending.is_dir());

        super::AGENT_UPDATES
            .get()
            .unwrap()
            .lock()
            .unwrap()
            .remove(runtime.root());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn slow_active_download_succeeds_past_read_timeout() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            time::Duration,
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.set_nodelay(true);
            let mut buf = [0u8; 512];
            let _ = stream.read(&mut buf);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\n")
                .unwrap();
            stream.flush().unwrap();
            for chunk in [b"abc", b"def", b"ghi", b"jkl"] {
                std::thread::sleep(Duration::from_millis(250));
                stream.write_all(chunk).unwrap();
                stream.flush().unwrap();
            }
        });

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after unix epoch")
            .as_nanos();
        let dest = std::env::temp_dir().join(format!("agentdeck-dl-slow-{unique}.bin"));
        let url = reqwest::Url::parse(&format!("http://{addr}/agent.bin")).unwrap();

        // Total time (>=1000ms) exceeds read_timeout (600ms), yet every chunk
        // arrives in time.
        super::download_archive(
            url,
            &dest,
            Duration::from_secs(2),
            Duration::from_millis(600),
            Duration::from_secs(5),
        )
        .expect("active slow download should succeed");

        server.join().unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), b"abcdefghijkl");
        let _ = std::fs::remove_file(&dest);
    }

    #[test]
    fn stalled_download_aborts_after_read_timeout() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
            time::Duration,
        };

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.set_nodelay(true);
            let mut buf = [0u8; 512];
            let _ = stream.read(&mut buf);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nabc")
                .unwrap();
            stream.flush().unwrap();
            std::thread::sleep(Duration::from_millis(600));
        });

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock should be after unix epoch")
            .as_nanos();
        let dest = std::env::temp_dir().join(format!("agentdeck-dl-stall-{unique}.bin"));
        let url = reqwest::Url::parse(&format!("http://{addr}/agent.bin")).unwrap();

        let err = super::download_archive(
            url,
            &dest,
            Duration::from_secs(2),
            Duration::from_millis(100),
            Duration::from_secs(5),
        )
        .expect_err("stalled download should time out");

        assert!(err.to_string().contains("archive"));
        server.join().unwrap();
        let _ = std::fs::remove_file(&dest);
    }
}
