//! Skills a client ships and enables in `peer_attach`. The client declares
//! their content hash, and the daemon asks for the files through
//! `skills_install` when that version is missing. Each enabled skill is
//! mounted through ACP `additionalDirectories`. DSH ignores those as skill
//! sources, so its launch also points `DSH_BUNDLED_SKILL_DIR` at `mounted/`,
//! a stable root whose entries link to the current version's skills. The
//! daemon doesn't know what any skill is for: a skill whose files contain
//! `{{LEARNED_PATH}}` gets a `learned/<skill>/` directory, kept across
//! versions and mounted with it, for notes agents write while using it.

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Component, Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use ts_rs::TS;

use crate::app_data::AppPaths;

/// Group of each feature (skill), as the client assigns them in `peer_attach`.
pub type FeatureGroups = HashMap<String, String>;

/// Offered features and groups (`--features`); unset or `None` offers
/// everything.
static OFFERED: OnceLock<Option<Vec<String>>> = OnceLock::new();

pub fn init_features(offered: Option<Vec<String>>) {
    let _ = OFFERED.set(offered);
}

fn offers(offered: Option<&[String]>, feature: &str, groups: &FeatureGroups) -> bool {
    offered.is_none_or(|offered| {
        offered
            .iter()
            .any(|name| name == feature || groups.get(feature) == Some(name))
    })
}

/// Whether this host offers the feature; one in no group is offered only by
/// name.
fn allows(feature: &str, groups: &FeatureGroups) -> bool {
    offers(OFFERED.get().cloned().flatten().as_deref(), feature, groups)
}

/// The client's features this host doesn't offer, for it to disable.
pub fn restricted_features(groups: &FeatureGroups) -> Vec<String> {
    let mut restricted: Vec<String> = groups
        .keys()
        .filter(|feature| !allows(feature, groups))
        .cloned()
        .collect();
    restricted.sort();
    restricted
}

/// Skills a client declares in `peer_attach`.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct SkillSelection {
    /// Content hash of the skills the client ships.
    #[serde(default)]
    pub hash: Option<String>,
    /// Skills of that version to mount into sessions.
    #[serde(default)]
    pub enabled: Vec<String>,
    /// Group of each skill the client supports, for `--features`.
    #[serde(default)]
    pub groups: FeatureGroups,
}

/// Skill files a client sends through `skills_install`, keyed by
/// `<skill>/<path>` relative paths.
#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "packages/agentdeck/src/bindings/")]
pub struct SkillBundle {
    pub hash: String,
    pub files: HashMap<String, String>,
}

/// Skill locations agents scan in additional directories. Aliases point to
/// the canonical `.agents/skills` root to avoid storing duplicate files.
const SKILL_ROOTS: &[&str] = &[".agents/skills", ".claude/skills", ".github/skills"];

const LEARNED_PLACEHOLDER: &str = "{{LEARNED_PATH}}";

/// Versions kept on disk, so clients on different builds don't reinstall in
/// turn.
const KEPT_VERSIONS: usize = 3;

/// Stable root that exposes the current version as `<skill>/SKILL.md`.
const MOUNT_DIR: &str = "mounted";

/// Version the latest attaching client uses, for agents configured once per
/// process.
static CURRENT: Mutex<Option<String>> = Mutex::new(None);

/// Serializes reconciliation of the skill mount.
static MOUNT_LOCK: Mutex<()> = Mutex::new(());

/// Skill groups of the latest attaching client, which filter `CURRENT` by
/// `--features`.
static CURRENT_GROUPS: Mutex<Option<FeatureGroups>> = Mutex::new(None);

/// Serializes bundle installation so concurrent clients don't clobber the same
/// staging dir.
static INSTALL_LOCK: Mutex<()> = Mutex::new(());

fn skills_dir() -> Result<PathBuf> {
    Ok(AppPaths::discover()?.skills_dir())
}

fn version_dir(root: &Path, hash: &str) -> Result<PathBuf> {
    if hash.is_empty() || !hash.chars().all(|c| c.is_ascii_alphanumeric()) {
        bail!("invalid skills hash {hash}");
    }
    Ok(root.join("versions").join(hash))
}

fn learned_dir(root: &Path, skill: &str) -> PathBuf {
    root.join("learned").join(skill)
}

/// Relative symlink target from an alias root (`.claude/skills`,
/// `.github/skills`) to the canonical `.agents/skills` directory beside it.
const ALIAS_SKILL_ROOT_TARGET: &str = "../.agents/skills";

fn create_skill_root_alias(alias: &Path, canonical: &Path) -> Result<()> {
    if alias.symlink_metadata().is_ok() {
        return Ok(());
    }
    fs::create_dir_all(alias.parent().context("skill alias has no parent")?)?;
    create_skill_root_alias_impl(alias, canonical)
}

fn write_grok_plugin_manifest(skill_dir: &Path) -> Result<()> {
    let skill = skill_dir
        .file_name()
        .and_then(|name| name.to_str())
        .context("skill directory has no valid name")?;
    let manifest = skill_dir.join(".agents/.claude-plugin/plugin.json");
    fs::create_dir_all(manifest.parent().context("plugin manifest has no parent")?)?;
    fs::write(
        manifest,
        serde_json::to_vec(&serde_json::json!({ "name": format!("agentdeck-{skill}") }))?,
    )?;
    Ok(())
}

#[cfg(unix)]
fn create_skill_root_alias_impl(alias: &Path, _canonical: &Path) -> Result<()> {
    std::os::unix::fs::symlink(ALIAS_SKILL_ROOT_TARGET, alias)?;
    Ok(())
}

#[cfg(windows)]
fn create_skill_root_alias_impl(alias: &Path, canonical: &Path) -> Result<()> {
    // Symlink keeps the portable relative target; the copy fallback must
    // read `canonical` (absolute), never the relative symlink string.
    if let Err(symlink_error) = std::os::windows::fs::symlink_dir(ALIAS_SKILL_ROOT_TARGET, alias) {
        copy_dir(canonical, alias).with_context(|| {
            format!("failed to create skill alias ({symlink_error}) or copy its files")
        })?;
    }
    Ok(())
}

#[cfg(windows)]
fn copy_dir(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let target_path = target.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target_path)?;
        } else {
            fs::copy(entry.path(), target_path)?;
        }
    }
    Ok(())
}

/// Creates any missing alias roots under an installed version so upgraded
/// daemons pick up new roots (e.g. `.github/skills`) without re-downloading.
fn ensure_skill_root_aliases(version: &Path) -> Result<()> {
    let entries = match fs::read_dir(version) {
        Ok(entries) => entries,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err.into()),
    };
    for entry in entries {
        let entry = entry?;
        let skill_dir = entry.path();
        if !skill_dir.is_dir() {
            continue;
        }
        let canonical = skill_dir.join(SKILL_ROOTS[0]);
        if !canonical.is_dir() {
            continue;
        }
        write_grok_plugin_manifest(&skill_dir)?;
        for alias_root in &SKILL_ROOTS[1..] {
            create_skill_root_alias(&skill_dir.join(alias_root), &canonical)?;
        }
    }
    Ok(())
}

/// Whether the declared version is installed; an installed one becomes the
/// current version. Drops the enabled skills this host doesn't offer.
pub fn select(selection: &mut SkillSelection) -> bool {
    selection
        .enabled
        .retain(|skill| allows(skill, &selection.groups));
    *CURRENT_GROUPS.lock().expect("lock poisoned") = Some(selection.groups.clone());
    let installed = match selection.hash.as_deref() {
        Some(hash) => {
            let installed = match skills_dir().and_then(|root| version_dir(&root, hash)) {
                Ok(dir) if dir.is_dir() => ensure_skill_root_aliases(&dir).is_ok(),
                _ => false,
            };
            if installed {
                *CURRENT.lock().expect("lock poisoned") = Some(hash.to_string());
            }
            installed
        }
        None => true,
    };
    if let Err(error) = sync_skill_mount() {
        tracing::warn!("failed to refresh the skill mount: {error}");
    }
    installed
}

fn write_bundle(root: &Path, bundle: &SkillBundle) -> Result<()> {
    let _guard = INSTALL_LOCK.lock().expect("lock poisoned");
    let target = version_dir(root, &bundle.hash)?;
    if target.is_dir() {
        return ensure_skill_root_aliases(&target);
    }
    let staging = root.join("versions").join(format!(".{}", bundle.hash));
    match fs::remove_dir_all(&staging) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err.into()),
        _ => {}
    }
    let mut skills = HashSet::new();
    for (path, contents) in &bundle.files {
        let path = Path::new(path);
        if !path.components().all(|c| matches!(c, Component::Normal(_))) {
            bail!("invalid skill file path {}", path.display());
        }
        let mut components = path.components();
        let skill = components
            .next()
            .and_then(|c| c.as_os_str().to_str())
            .context("empty skill file path")?;
        skills.insert(skill.to_string());
        let rest = components.as_path();
        let contents = if contents.contains(LEARNED_PLACEHOLDER) {
            let learned = learned_dir(root, skill);
            fs::create_dir_all(&learned)?;
            contents.replace(
                LEARNED_PLACEHOLDER,
                &learned.join("learned.md").to_string_lossy(),
            )
        } else {
            contents.clone()
        };
        let file = staging
            .join(skill)
            .join(SKILL_ROOTS[0])
            .join(skill)
            .join(rest);
        fs::create_dir_all(file.parent().context("skill file without parent")?)?;
        fs::write(file, &contents)?;
    }
    for skill in skills {
        write_grok_plugin_manifest(&staging.join(&skill))?;
        let canonical = staging.join(&skill).join(SKILL_ROOTS[0]);
        for alias_root in &SKILL_ROOTS[1..] {
            create_skill_root_alias(&staging.join(&skill).join(alias_root), &canonical)?;
        }
    }
    fs::rename(&staging, &target)?;
    prune(&root.join("versions"))
}

/// Drops all but the newest `KEPT_VERSIONS` versions.
fn prune(versions: &Path) -> Result<()> {
    let mut dirs = fs::read_dir(versions)?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            if entry.file_name().to_string_lossy().starts_with('.') {
                return None;
            }
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .filter(|(_, path)| path.is_dir())
        .collect::<Vec<_>>();
    dirs.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, dir) in dirs.into_iter().skip(KEPT_VERSIONS) {
        fs::remove_dir_all(dir)?;
    }
    Ok(())
}

/// Writes a client's skills as a new version and makes it current.
pub fn install(bundle: &SkillBundle) -> Result<()> {
    write_bundle(&skills_dir()?, bundle)?;
    *CURRENT.lock().expect("lock poisoned") = Some(bundle.hash.clone());
    // Best effort: a mount failure must not fail the shared install.
    if let Err(error) = sync_skill_mount() {
        tracing::warn!("failed to refresh the skill mount: {error}");
    }
    Ok(())
}

/// Stable root exposing the current version as `<skill>/SKILL.md`.
///
/// Any agent that scans that layout can point at it; dsh does so through
/// `DSH_BUNDLED_SKILL_DIR`.
pub fn skill_mount_root() -> Result<PathBuf> {
    Ok(skills_dir()?.join(MOUNT_DIR))
}

/// Reconcile the mount with the current version's offered skills.
///
/// Skills are linked as `mounted/<skill>`, never the version directory itself:
/// consumers scan a root one level deep.
fn sync_skill_mount() -> Result<()> {
    let skills = skills_dir()?;
    let version = CURRENT
        .lock()
        .expect("lock poisoned")
        .as_deref()
        .and_then(|hash| version_dir(&skills, hash).ok())
        .filter(|version| version.is_dir());
    let groups = CURRENT_GROUPS
        .lock()
        .expect("lock poisoned")
        .clone()
        .unwrap_or_default();
    let _guard = MOUNT_LOCK.lock().expect("lock poisoned");
    sync_mount(&skills.join(MOUNT_DIR), version.as_deref(), &groups)
}

fn sync_mount(mount: &Path, version: Option<&Path>, groups: &FeatureGroups) -> Result<()> {
    fs::create_dir_all(mount)?;
    let desired = version.map(|version| skill_links(version, groups));
    for entry in fs::read_dir(mount)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if desired
            .as_ref()
            .is_none_or(|links| !links.contains_key(&name))
        {
            remove_skill_entry(&entry.path())?;
        }
    }
    for (name, source) in desired.into_iter().flatten() {
        let link = mount.join(&name);
        let linked = fs::read_link(&link).is_ok_and(|target| target == source);
        if linked || copied_from(&link, &source) {
            continue;
        }
        remove_skill_entry(&link)?;
        create_skill_link(&source, &link)?;
    }
    Ok(())
}

/// One link per offered skill: `<version>/<skill>/.agents/skills/<skill>`.
fn skill_links(version: &Path, groups: &FeatureGroups) -> HashMap<String, PathBuf> {
    let Ok(entries) = fs::read_dir(version) else {
        return HashMap::new();
    };
    let mut links = HashMap::new();
    for entry in entries.flatten() {
        let skill = entry.file_name().to_string_lossy().into_owned();
        if skill.starts_with('.') || !allows(&skill, groups) {
            continue;
        }
        let source = entry.path().join(SKILL_ROOTS[0]).join(&skill);
        if source.join("SKILL.md").is_file() {
            links.insert(skill, source);
        }
    }
    links
}

fn remove_skill_entry(path: &Path) -> Result<()> {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    if metadata.file_type().is_symlink() {
        #[cfg(unix)]
        fs::remove_file(path)?;
        #[cfg(windows)]
        fs::remove_dir(path)?;
    } else if metadata.is_dir() {
        fs::remove_dir_all(path)?;
    } else {
        fs::remove_file(path)?;
    }
    Ok(())
}

#[cfg(unix)]
fn create_skill_link(source: &Path, link: &Path) -> Result<()> {
    std::os::unix::fs::symlink(source, link)?;
    Ok(())
}

#[cfg(windows)]
fn create_skill_link(source: &Path, link: &Path) -> Result<()> {
    // Symlinks need Developer Mode or elevation; a copy keeps the root usable.
    if std::os::windows::fs::symlink_dir(source, link).is_ok() {
        return Ok(());
    }
    copy_dir(source, link)
        .with_context(|| format!("failed to link or copy skill {}", source.display()))?;
    fs::write(
        link.join(".agentdeck-source"),
        source.to_string_lossy().as_bytes(),
    )?;
    Ok(())
}

#[cfg(windows)]
fn copied_from(link: &Path, source: &Path) -> bool {
    fs::read_to_string(link.join(".agentdeck-source"))
        .is_ok_and(|current| current.trim() == source.to_string_lossy().as_ref())
}

#[cfg(not(windows))]
fn copied_from(_link: &Path, _source: &Path) -> bool {
    false
}

fn directories(root: &Path, selection: &SkillSelection) -> Vec<PathBuf> {
    let Some(Ok(version)) = selection
        .hash
        .as_deref()
        .map(|hash| version_dir(root, hash))
    else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for skill in &selection.enabled {
        let dir = version.join(skill);
        if !dir.is_dir() {
            continue;
        }
        dirs.push(dir);
        // Agents write their notes there, so it is mounted too.
        let learned = learned_dir(root, skill);
        if learned.is_dir() {
            dirs.push(learned);
        }
    }
    dirs
}

/// Additional directories carrying the enabled skills.
pub fn skill_directories(selection: &SkillSelection) -> Vec<PathBuf> {
    skills_dir()
        .map(|root| directories(&root, selection))
        .unwrap_or_default()
}

/// Paths for every skill offered to the latest attaching client, optionally
/// joined with a skill root for agents configured once per process.
pub fn current_skill_paths(root: Option<&str>) -> Vec<PathBuf> {
    let Some(hash) = CURRENT.lock().expect("lock poisoned").clone() else {
        return Vec::new();
    };
    let Ok(version) = skills_dir().and_then(|root| version_dir(&root, &hash)) else {
        return Vec::new();
    };
    let groups = CURRENT_GROUPS
        .lock()
        .expect("lock poisoned")
        .clone()
        .unwrap_or_default();
    skill_paths_in(&version, root, &groups)
}

fn skill_paths_in(version: &Path, root: Option<&str>, groups: &FeatureGroups) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(version) else {
        return Vec::new();
    };
    entries
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name() != ".DS_Store")
        .filter(|entry| allows(&entry.file_name().to_string_lossy(), groups))
        .map(|entry| {
            let path = entry.path();
            root.map_or_else(|| path.clone(), |root| path.join(root))
        })
        .collect()
}

/// Skill roots for agents that scan a directory for skills.
pub fn all_skill_paths() -> Vec<PathBuf> {
    current_skill_paths(Some(SKILL_ROOTS[0]))
}

/// Plugin roots for agents that load skills through `.agents` plugins.
pub fn all_plugin_paths() -> Vec<PathBuf> {
    current_skill_paths(Some(".agents"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn current_skill_paths_omit_macos_metadata() {
        let version =
            std::env::temp_dir().join(format!("agentdeck-skill-paths-{}", std::process::id()));
        let _ = fs::remove_dir_all(&version);
        fs::create_dir_all(version.join("chart")).unwrap();
        fs::write(version.join(".DS_Store"), "").unwrap();

        let paths = skill_paths_in(&version, Some(".agents"), &FeatureGroups::default());
        assert_eq!(paths, vec![version.join("chart/.agents")]);

        fs::remove_dir_all(version).unwrap();
    }

    #[test]
    fn mounted_root_tracks_the_current_version() {
        let root =
            std::env::temp_dir().join(format!("agentdeck-skills-mounted-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let version = root.join("versions/abc");
        for skill in ["chart", "job"] {
            let dir = version.join(skill).join(SKILL_ROOTS[0]).join(skill);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("SKILL.md"), skill).unwrap();
        }
        // A feature without an instruction file is not mountable.
        fs::create_dir_all(version.join("assets").join(SKILL_ROOTS[0]).join("assets")).unwrap();
        let mount = root.join("mounted");

        sync_mount(&mount, Some(&version), &FeatureGroups::default()).unwrap();
        for skill in ["chart", "job"] {
            assert!(mount.join(skill).join("SKILL.md").is_file(), "{skill}");
        }
        assert!(!mount.join("assets").exists());

        let next = root.join("versions/def");
        let chart = next.join("chart").join(SKILL_ROOTS[0]).join("chart");
        fs::create_dir_all(&chart).unwrap();
        fs::write(chart.join("SKILL.md"), "chart").unwrap();
        sync_mount(&mount, Some(&next), &FeatureGroups::default()).unwrap();
        assert!(mount.join("chart").join("SKILL.md").is_file());
        assert!(!mount.join("job").exists(), "stale entry removed");
        assert!(
            version
                .join("job")
                .join(SKILL_ROOTS[0])
                .join("job")
                .join("SKILL.md")
                .is_file(),
            "removing the entry keeps the installed version"
        );

        sync_mount(&mount, None, &FeatureGroups::default()).unwrap();
        assert!(!mount.join("chart").exists());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn offers_listed_features_and_groups() {
        let groups = FeatureGroups::from([
            ("chart".to_string(), "basic".to_string()),
            ("job".to_string(), "desktop".to_string()),
        ]);
        assert!(offers(None, "job", &groups));
        let offered = ["basic".to_string(), "screen".to_string()];
        assert!(offers(Some(&offered), "chart", &groups));
        assert!(!offers(Some(&offered), "job", &groups));
        assert!(offers(Some(&offered), "screen", &groups));
        assert!(!offers(Some(&offered), "map", &groups));
    }

    #[test]
    fn installs_versions_for_supported_agents() {
        let root = std::env::temp_dir().join(format!("agentdeck-skills-{}", std::process::id()));
        let bundle = SkillBundle {
            hash: "abc".to_string(),
            files: HashMap::from([
                ("chart/SKILL.md".to_string(), "chart".to_string()),
                (
                    "job/SKILL.md".to_string(),
                    format!("notes: {LEARNED_PLACEHOLDER}"),
                ),
                ("app/template/.gitignore".to_string(), "dist".to_string()),
            ]),
        };
        write_bundle(&root, &bundle).unwrap();
        let version = root.join("versions/abc");
        for skill_root in SKILL_ROOTS {
            let chart = version
                .join("chart")
                .join(skill_root)
                .join("chart/SKILL.md");
            assert_eq!(fs::read_to_string(chart).unwrap(), "chart");
            let app = version.join("app").join(skill_root).join("app");
            assert!(app.join("template/.gitignore").is_file());
        }
        let chart_manifest: serde_json::Value = serde_json::from_slice(
            &fs::read(version.join("chart/.agents/.claude-plugin/plugin.json")).unwrap(),
        )
        .unwrap();
        let job_manifest: serde_json::Value = serde_json::from_slice(
            &fs::read(version.join("job/.agents/.claude-plugin/plugin.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(chart_manifest["name"], "agentdeck-chart");
        assert_eq!(job_manifest["name"], "agentdeck-job");
        #[cfg(unix)]
        for alias_root in &SKILL_ROOTS[1..] {
            assert!(
                fs::symlink_metadata(version.join("chart").join(alias_root))
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
        }
        let job = fs::read_to_string(version.join("job/.claude/skills/job/SKILL.md")).unwrap();
        let learned = learned_dir(&root, "job");
        assert_eq!(
            job,
            format!("notes: {}", learned.join("learned.md").display())
        );

        let selection = SkillSelection {
            hash: Some("abc".to_string()),
            enabled: vec!["job".to_string(), "map".to_string()],
            ..Default::default()
        };
        assert_eq!(
            directories(&root, &selection),
            vec![version.join("job"), learned]
        );
        assert!(directories(&root, &SkillSelection::default()).is_empty());

        let escape = SkillBundle {
            hash: "def".to_string(),
            files: HashMap::from([("../x".to_string(), String::new())]),
        };
        assert!(write_bundle(&root, &escape).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_installs_of_same_version_succeed() {
        let root = std::env::temp_dir().join(format!(
            "agentdeck-skills-concurrent-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let files = (0..16)
            .map(|i| (format!("skill{i}/SKILL.md"), format!("content-{i}")))
            .collect::<HashMap<_, _>>();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(4));
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let root = root.clone();
                let files = files.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let bundle = SkillBundle {
                        hash: "samehash".to_string(),
                        files,
                    };
                    barrier.wait();
                    write_bundle(&root, &bundle)
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap().unwrap();
        }
        assert!(
            root.join("versions/samehash/skill0/.agents/skills/skill0/SKILL.md")
                .is_file()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn backfills_missing_alias_roots_on_existing_version() {
        let root =
            std::env::temp_dir().join(format!("agentdeck-skills-backfill-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let version = root.join("versions/oldhash");
        let canonical = version.join("chart").join(SKILL_ROOTS[0]).join("chart");
        fs::create_dir_all(&canonical).unwrap();
        fs::write(canonical.join("SKILL.md"), "chart").unwrap();
        // Pre-alias install: only the canonical root exists.
        assert!(!version.join("chart/.github/skills").exists());

        write_bundle(
            &root,
            &SkillBundle {
                hash: "oldhash".to_string(),
                files: HashMap::from([("chart/SKILL.md".to_string(), "unused".to_string())]),
            },
        )
        .unwrap();

        let manifest: serde_json::Value = serde_json::from_slice(
            &fs::read(version.join("chart/.agents/.claude-plugin/plugin.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(manifest["name"], "agentdeck-chart");
        for alias_root in &SKILL_ROOTS[1..] {
            let skill_md = version
                .join("chart")
                .join(alias_root)
                .join("chart/SKILL.md");
            assert_eq!(fs::read_to_string(skill_md).unwrap(), "chart");
        }
        // Existing canonical content is left alone (no re-download).
        assert_eq!(
            fs::read_to_string(canonical.join("SKILL.md")).unwrap(),
            "chart"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn prune_ignores_hidden_staging_directories() {
        let root =
            std::env::temp_dir().join(format!("agentdeck-skills-prune-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let versions = root.join("versions");
        for name in ["v1", "v2", "v3", ".staging"] {
            fs::create_dir_all(versions.join(name)).unwrap();
        }
        prune(&versions).unwrap();
        for name in ["v1", "v2", "v3", ".staging"] {
            assert!(versions.join(name).is_dir(), "{name} should be preserved");
        }
        fs::remove_dir_all(root).unwrap();
    }
}
