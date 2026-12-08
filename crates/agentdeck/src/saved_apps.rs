//! Apps built with the host's `app` skill and saved on the phone, usable
//! without the host. Each one lives in `<root>/<id>/` and is served by the
//! `agentdeck-app` scheme with its id as the URL host, so every app has its
//! own origin. It opens by navigating the main webview to it rather than in a
//! frame: WebKit drops the storage of cross-origin frames when the app
//! restarts. `/__agentdeck/exit` on any app navigates back to the page that
//! opened it. Safe area insets come from the edge-to-edge plugin, whose script
//! runs on every page of the main webview.

use std::{
    fs,
    io::{Read as _, Write as _},
    path::{Component, Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Manager, Runtime, State, UriSchemeContext, UriSchemeResponder, Url, Webview,
    http::{
        Request, Response, StatusCode,
        header::{ACCESS_CONTROL_ALLOW_ORIGIN, CONTENT_TYPE},
    },
    webview::{PageLoadEvent, PageLoadPayload},
};

pub const SCHEME: &str = "agentdeck-app";
const RESERVED_DIR: &str = "__agentdeck";
const RESERVED_PREFIX: &str = "/__agentdeck/";
const EXIT_PATH: &str = "/__agentdeck/exit";
const SOURCE_PATH: &str = "__agentdeck/source.json";
const ICON_PATH: &str = "__agentdeck/icon.png";
const MAIN_WINDOW: &str = "main";

const MAX_ARCHIVE_FILES: usize = 500;
const MAX_ARCHIVE_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_ARCHIVE_TOTAL_BYTES: u64 = 20 * 1024 * 1024;

static STAGING_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub struct SavedApps {
    /// Page loading in the main webview, from `on_page_load`: asking the
    /// webview on Android's UI thread, where commands and links run, waits on
    /// that thread and aborts.
    page: Mutex<Option<Url>>,
    /// Page an app returns to, recorded when AgentDeck opens it.
    return_url: Mutex<Option<Url>>,
}

impl SavedApps {
    fn page(&self) -> Option<Url> {
        self.page.lock().expect("lock poisoned").clone()
    }

    #[cfg_attr(not(mobile), allow(dead_code))]
    fn showing_app(&self) -> bool {
        self.page().is_some_and(|url| showing_app(&url))
    }
}

#[cfg(mobile)]
fn clear_push_filter<R: Runtime>(app: &AppHandle<R>) {
    use tauri_plugin_fcm::FcmExt;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = handle.fcm().set_foreground_filter(None);
    });
}

/// Handler for `Builder::on_page_load`.
pub fn on_page_load<R: Runtime>(webview: &Webview<R>, payload: &PageLoadPayload<'_>) {
    if webview.label() == MAIN_WINDOW && payload.event() == PageLoadEvent::Started {
        let url = payload.url();
        *webview
            .state::<SavedApps>()
            .page
            .lock()
            .expect("lock poisoned") = Some(url.clone());
        #[cfg(mobile)]
        if showing_app(url) {
            clear_push_filter(webview.app_handle());
        }
    }
}

#[cfg(not(target_os = "ios"))]
fn root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("apps"))
}

/// In the App Group container, where the home screen widget lists the apps.
#[cfg(target_os = "ios")]
fn root<R: Runtime>(_app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(crate::share::app_group_dir()?.join("apps"))
}

/// Ids are URL hosts: lowercase letters and digits, starting with a letter.
fn check_id(id: &str) -> Result<(), String> {
    let valid = id.len() <= 63
        && id.starts_with(|c: char| c.is_ascii_lowercase())
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    valid
        .then_some(())
        .ok_or_else(|| format!("Invalid app id: {id}"))
}

/// `path` relative to an app directory, without climbing out of it.
fn check_path(path: &str) -> Result<&Path, String> {
    let path = Path::new(path.trim_start_matches('/'));
    path.components()
        .all(|part| matches!(part, Component::Normal(_)))
        .then_some(path)
        .ok_or_else(|| format!("Invalid app file path: {}", path.display()))
}

fn staging(root: &Path, id: &str) -> PathBuf {
    root.join(format!(".staging-{id}"))
}

/// Starts saving app `id`; its files go to a staging directory until
/// `saved_app_commit`.
#[tauri::command]
pub fn saved_app_begin<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    check_id(&id)?;
    let dir = staging(&root(&app)?, &id);
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())
}

/// Writes one file (base64) of the app being saved.
#[tauri::command]
pub fn saved_app_write<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    path: String,
    data: String,
) -> Result<(), String> {
    check_id(&id)?;
    let file = staging(&root(&app)?, &id).join(check_path(&path)?);
    let data = STANDARD.decode(data).map_err(|e| e.to_string())?;
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(file, data).map_err(|e| e.to_string())
}

/// Replaces the saved app with the staged files.
#[tauri::command]
pub fn saved_app_commit<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    check_id(&id)?;
    let root = root(&app)?;
    let dir = root.join(&id);
    let _ = fs::remove_dir_all(&dir);
    fs::rename(staging(&root, &id), dir).map_err(|e| e.to_string())
}

/// Drops the staged files of a save that failed.
#[tauri::command]
pub fn saved_app_discard<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    check_id(&id)?;
    fs::remove_dir_all(staging(&root(&app)?, &id)).map_err(|e| e.to_string())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedAppSource {
    relay_id: String,
    agent: String,
    cwd: String,
}

#[derive(Serialize)]
pub struct SavedApp {
    id: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<SavedAppSource>,
}

#[derive(Deserialize)]
struct Manifest {
    #[serde(default)]
    id: String,
    name: String,
    #[serde(default)]
    description: Option<String>,
}

fn normalize_description(description: Option<String>) -> Option<String> {
    description
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// Saved apps, most recently saved first; names come from each app's
/// `agentdeck.json`, and optional edit source comes from
/// `__agentdeck/source.json`.
#[tauri::command]
pub fn saved_app_list<R: Runtime>(app: AppHandle<R>) -> Result<Vec<SavedApp>, String> {
    let Ok(entries) = fs::read_dir(root(&app)?) else {
        return Ok(Vec::new());
    };
    let mut apps: Vec<_> = entries
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let id = entry.file_name().into_string().ok()?;
            check_id(&id).ok()?;
            let manifest = fs::read(entry.path().join("agentdeck.json")).ok()?;
            let Manifest {
                name, description, ..
            } = serde_json::from_slice(&manifest).ok()?;
            let description = normalize_description(description);
            let source = fs::read(entry.path().join(SOURCE_PATH))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<SavedAppSource>(&bytes).ok());
            let saved = entry.metadata().and_then(|meta| meta.modified()).ok()?;
            Some((
                saved,
                SavedApp {
                    id,
                    name,
                    description,
                    source,
                },
            ))
        })
        .collect();
    apps.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(apps.into_iter().map(|(_, app)| app).collect())
}

/// Deletes a saved app's files; the data it stored in the webview stays.
#[tauri::command]
pub fn saved_app_remove<R: Runtime>(app: AppHandle<R>, id: String) -> Result<(), String> {
    check_id(&id)?;
    fs::remove_dir_all(root(&app)?.join(id)).map_err(|e| e.to_string())
}

fn is_reserved_path(path: &Path) -> bool {
    matches!(
        path.components().next(),
        Some(Component::Normal(first)) if first == RESERVED_DIR
    )
}

fn collect_pack_files(base: &Path, dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        let path = entry.path();
        let rel = path
            .strip_prefix(base)
            .map_err(|e| e.to_string())?
            .to_path_buf();
        if is_reserved_path(&rel) {
            continue;
        }
        if file_type.is_symlink() {
            return Err(format!(
                "Symlinks are not allowed in app: {}",
                rel.display()
            ));
        }
        if file_type.is_dir() {
            collect_pack_files(base, &path, out)?;
        } else if file_type.is_file() {
            out.push(rel);
        }
    }
    Ok(())
}

/// Packs a saved app directory into a `.tar.gz` archive, omitting
/// `__agentdeck/`.
fn pack_app_dir(app_dir: &Path) -> Result<Vec<u8>, String> {
    if !app_dir.is_dir() {
        return Err("App directory does not exist".into());
    }
    if !app_dir.join("index.html").is_file() {
        return Err("App has no index.html".into());
    }
    let manifest_bytes = fs::read(app_dir.join("agentdeck.json"))
        .map_err(|_| "App has no agentdeck.json".to_string())?;
    let manifest: Manifest = serde_json::from_slice(&manifest_bytes)
        .map_err(|e| format!("Invalid agentdeck.json: {e}"))?;
    check_id(&manifest.id)?;
    if manifest.name.trim().is_empty() {
        return Err("App name is empty".into());
    }

    let mut files = Vec::new();
    collect_pack_files(app_dir, app_dir, &mut files)?;
    files.sort();
    if files.len() > MAX_ARCHIVE_FILES {
        return Err(format!("App has too many files (max {MAX_ARCHIVE_FILES})"));
    }

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    {
        let mut builder = tar::Builder::new(&mut encoder);
        let mut total_bytes: u64 = 0;
        for rel in files {
            let full = app_dir.join(&rel);
            let meta = fs::metadata(&full).map_err(|e| e.to_string())?;
            let size = meta.len();
            if size > MAX_ARCHIVE_FILE_BYTES {
                return Err(format!(
                    "File {} exceeds max size ({MAX_ARCHIVE_FILE_BYTES} bytes)",
                    rel.display()
                ));
            }
            total_bytes = total_bytes.saturating_add(size);
            if total_bytes > MAX_ARCHIVE_TOTAL_BYTES {
                return Err(format!(
                    "App exceeds max total size ({MAX_ARCHIVE_TOTAL_BYTES} bytes)"
                ));
            }
            let tar_path: PathBuf = rel
                .components()
                .map(|c| match c {
                    Component::Normal(part) => part,
                    _ => unreachable!(),
                })
                .collect();
            let mut file = fs::File::open(&full).map_err(|e| e.to_string())?;
            builder
                .append_file(tar_path, &mut file)
                .map_err(|e| e.to_string())?;
        }
        builder.finish().map_err(|e| e.to_string())?;
    }
    encoder.finish().map_err(|e| e.to_string())
}

/// Normalizes and validates an archive entry path, rejecting traversal and
/// `__agentdeck/`.
fn check_archive_path(raw: &Path) -> Result<PathBuf, String> {
    let mut normalized = PathBuf::new();
    for component in raw.components() {
        match component {
            Component::CurDir => continue,
            Component::Normal(part) => normalized.push(part),
            _ => return Err(format!("Invalid archive entry path: {}", raw.display())),
        }
    }
    if normalized.as_os_str().is_empty() {
        return Err("Empty archive entry path".into());
    }
    if is_reserved_path(&normalized) {
        return Err(format!(
            "Reserved archive entry path: {}",
            normalized.display()
        ));
    }
    Ok(normalized)
}

/// Safely unpacks a `.tar.gz` archive into `root/<id>/`, replacing any earlier
/// copy.
fn unpack_app_archive(root: &Path, archive: &[u8]) -> Result<SavedApp, String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let seq = STAGING_SEQ.fetch_add(1, Ordering::Relaxed);
    let staging_dir = root.join(format!(".staging-import-{}-{seq}", std::process::id()));
    let _ = fs::remove_dir_all(&staging_dir);
    fs::create_dir_all(&staging_dir).map_err(|e| e.to_string())?;

    let result = (|| -> Result<SavedApp, String> {
        let mut tar = tar::Archive::new(GzDecoder::new(archive));
        let entries = tar.entries().map_err(|e| format!("Invalid archive: {e}"))?;
        let mut file_count: usize = 0;
        let mut total_bytes: u64 = 0;

        for entry in entries {
            let entry = entry.map_err(|e| format!("Corrupt archive entry: {e}"))?;
            let entry_type = entry.header().entry_type();
            if entry_type.is_pax_global_extensions()
                || entry_type.is_pax_local_extensions()
                || entry_type.is_gnu_longname()
            {
                continue;
            }
            let raw_path = entry
                .path()
                .map_err(|e| format!("Invalid entry path: {e}"))?
                .into_owned();

            if entry_type.is_dir() {
                if raw_path == Path::new(".") || raw_path == Path::new("./") {
                    continue;
                }
                let rel = check_archive_path(&raw_path)?;
                fs::create_dir_all(staging_dir.join(rel)).map_err(|e| e.to_string())?;
                continue;
            }
            if !entry_type.is_file() {
                return Err(format!(
                    "Unsupported archive entry type for {}",
                    raw_path.display()
                ));
            }

            let rel = check_archive_path(&raw_path)?;
            file_count += 1;
            if file_count > MAX_ARCHIVE_FILES {
                return Err(format!(
                    "Archive has too many files (max {MAX_ARCHIVE_FILES})"
                ));
            }

            let dest = staging_dir.join(&rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = fs::File::create(&dest).map_err(|e| e.to_string())?;
            let mut limited = entry.take(MAX_ARCHIVE_FILE_BYTES + 1);
            let mut buf = [0u8; 8192];
            let mut file_bytes: u64 = 0;
            loop {
                let n = limited
                    .read(&mut buf)
                    .map_err(|e| format!("Failed reading {}: {e}", rel.display()))?;
                if n == 0 {
                    break;
                }
                file_bytes += n as u64;
                if file_bytes > MAX_ARCHIVE_FILE_BYTES {
                    return Err(format!(
                        "File {} exceeds max size ({MAX_ARCHIVE_FILE_BYTES} bytes)",
                        rel.display()
                    ));
                }
                total_bytes = total_bytes.saturating_add(n as u64);
                if total_bytes > MAX_ARCHIVE_TOTAL_BYTES {
                    return Err(format!(
                        "Archive exceeds max total size ({MAX_ARCHIVE_TOTAL_BYTES} bytes)"
                    ));
                }
                out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            }
            out.flush().map_err(|e| e.to_string())?;
        }

        if !staging_dir.join("index.html").is_file() {
            return Err("Archive has no index.html".into());
        }
        let manifest_bytes = fs::read(staging_dir.join("agentdeck.json"))
            .map_err(|_| "Archive has no agentdeck.json".to_string())?;
        let Manifest {
            id,
            name,
            description,
        } = serde_json::from_slice(&manifest_bytes)
            .map_err(|e| format!("Invalid agentdeck.json: {e}"))?;
        check_id(&id)?;
        let name = name.trim().to_string();
        if name.is_empty() {
            return Err("App name is empty".into());
        }
        let description = normalize_description(description);

        let target = root.join(&id);
        let _ = fs::remove_dir_all(&target);
        fs::rename(&staging_dir, &target).map_err(|e| e.to_string())?;
        Ok(SavedApp {
            id,
            name,
            description,
            source: None,
        })
    })();

    if result.is_err() {
        let _ = fs::remove_dir_all(&staging_dir);
    }
    result
}

/// Packs saved app `id` into a base64-encoded `.tar.gz` archive.
#[tauri::command]
pub fn saved_app_pack<R: Runtime>(app: AppHandle<R>, id: String) -> Result<String, String> {
    check_id(&id)?;
    let dir = root(&app)?.join(&id);
    let archive = pack_app_dir(&dir)?;
    Ok(STANDARD.encode(archive))
}

/// Unpacks a base64-encoded `.tar.gz` archive and installs it as a saved app.
#[tauri::command]
pub fn saved_app_unpack<R: Runtime>(
    app: AppHandle<R>,
    archive: String,
) -> Result<SavedApp, String> {
    let bytes = STANDARD
        .decode(archive)
        .map_err(|e| format!("Invalid base64 archive: {e}"))?;
    unpack_app_archive(&root(&app)?, &bytes)
}

/// Writes the rasterized PNG icon (`__agentdeck/icon.png`) for a saved app.
#[tauri::command]
pub fn saved_app_set_icon<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    data: String,
) -> Result<(), String> {
    check_id(&id)?;
    let dir = root(&app)?.join(&id);
    if !dir.is_dir() {
        return Err(format!("App {id} is not saved"));
    }
    let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
    let icon = dir.join(ICON_PATH);
    if let Some(parent) = icon.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(icon, bytes).map_err(|e| e.to_string())
}

/// Asks the Android launcher to pin a shortcut opening saved app `id`; iOS uses
/// the widget instead.
#[tauri::command]
pub fn saved_app_pin<R: Runtime>(
    app: AppHandle<R>,
    id: String,
    name: String,
) -> Result<(), String> {
    check_id(&id)?;
    #[cfg(target_os = "android")]
    {
        use tauri_plugin_pin_shortcut::{PinShortcutExt, Shortcut};
        let icon = root(&app)?.join(&id).join(ICON_PATH);
        app.pin_shortcut()
            .pin(Shortcut {
                url: format!("agentdeck://app/{id}"),
                id,
                label: name,
                icon_path: icon.to_string_lossy().into_owned(),
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, name);
        Err("Pinning needs Android".into())
    }
}

/// URL of a saved app; Android exposes custom schemes as `https://<scheme>.<host>`.
fn app_url(id: &str) -> Url {
    let url = if cfg!(any(target_os = "android", windows)) {
        format!("https://{SCHEME}.{id}/")
    } else {
        format!("{SCHEME}://{id}/")
    };
    Url::parse(&url).expect("valid app URL")
}

/// Navigates the main webview from AgentDeck to saved app `id`.
#[tauri::command]
pub fn saved_app_open<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, SavedApps>,
    id: String,
) -> Result<(), String> {
    check_id(&id)?;
    if !root(&app)?.join(&id).is_dir() {
        return Err(format!("App {id} is not saved"));
    }
    let window = app
        .get_webview_window(MAIN_WINDOW)
        .ok_or("Main window unavailable")?;
    *state.return_url.lock().expect("lock poisoned") =
        state.page().and_then(|url| url.join("/").ok());
    #[cfg(mobile)]
    clear_push_filter(&app);
    window.navigate(app_url(&id)).map_err(|e| e.to_string())
}

/// Whether the main webview shows a saved app rather than AgentDeck.
#[cfg_attr(not(mobile), allow(dead_code))]
fn showing_app(url: &Url) -> bool {
    url.scheme() == SCHEME
        || url
            .host_str()
            .is_some_and(|host| host.starts_with(&format!("{SCHEME}.")))
}

/// Id of an `agentdeck://app/<id>` link, which home screen entries open.
#[cfg_attr(not(mobile), allow(dead_code))]
fn linked_app_id(url: &Url) -> Option<&str> {
    let id = url.path().strip_prefix('/')?;
    (url.scheme() == "agentdeck" && url.host_str() == Some("app") && check_id(id).is_ok())
        .then_some(id)
}

/// AgentDeck's frontend handles links while it shows. While an app shows, a
/// link to another saved app opens it here, and any other link (e.g. shared
/// content) goes back to AgentDeck, which takes it as it starts.
#[cfg(mobile)]
pub fn handle_links<R: Runtime>(app: &AppHandle<R>) {
    use tauri_plugin_deep_link::DeepLinkExt;
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        if !handle.state::<SavedApps>().showing_app() {
            return;
        }
        let Some(window) = handle.get_webview_window(MAIN_WINDOW) else {
            return;
        };
        let urls = event.urls();
        match urls.first().and_then(linked_app_id) {
            Some(id) if root(&handle).is_ok_and(|root| root.join(id).is_dir()) => {
                let _ = window.navigate(app_url(id));
            }
            _ => exit(&handle),
        }
    });
}

/// A push tap while an app shows goes back to AgentDeck, which takes the tap
/// as it starts; tauri-plugin-fcm posts `FcmNotificationOpened` on a tap.
/// Android does this in `MainActivity.kt`, which gets the tap's intent.
#[cfg(target_os = "ios")]
pub fn exit_on_push_tap<R: Runtime>(app: &AppHandle<R>) {
    use objc2_foundation::{NSNotificationCenter, NSString};
    let handle = app.clone();
    let block = block2::RcBlock::new(move |_| {
        if handle.state::<SavedApps>().showing_app() {
            exit(&handle);
        }
    });
    let name = NSString::from_str("FcmNotificationOpened");
    // Posted on the main thread by the notification center delegate.
    let observer = unsafe {
        NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
            Some(&name),
            None,
            None,
            &block,
        )
    };
    // Observes for the life of the App.
    std::mem::forget(observer);
}

/// Back to the page that opened the app.
fn exit<R: Runtime>(app: &AppHandle<R>) {
    let url = app
        .state::<SavedApps>()
        .return_url
        .lock()
        .expect("lock poisoned")
        .clone();
    if let (Some(url), Some(window)) = (url, app.get_webview_window(MAIN_WINDOW)) {
        let _ = window.navigate(url);
    }
}

fn status(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(status).body(Vec::new()).unwrap()
}

fn serve<R: Runtime>(app: &AppHandle<R>, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri = request.uri();
    let host = uri.host().unwrap_or_default();
    let id = host.strip_prefix(&format!("{SCHEME}.")).unwrap_or(host);
    let path = uri.path();
    if path == EXIT_PATH {
        exit(app);
        // A navigation answered with 204 stays on the page until the webview
        // leaves it.
        return status(StatusCode::NO_CONTENT);
    }
    if path.starts_with(RESERVED_PREFIX) {
        return status(StatusCode::NOT_FOUND);
    }
    let file = match (check_id(id), check_path(path), root(app)) {
        (Ok(()), Ok(file), Ok(root)) if path.ends_with('/') => {
            root.join(id).join(file).join("index.html")
        }
        (Ok(()), Ok(file), Ok(root)) => root.join(id).join(file),
        _ => return status(StatusCode::NOT_FOUND),
    };
    let Ok(body) = fs::read(&file) else {
        return status(StatusCode::NOT_FOUND);
    };
    let mime = mime_guess::from_path(&file).first_or_octet_stream();
    let content_type = if mime.type_() == mime_guess::mime::TEXT {
        format!("{mime}; charset=utf-8")
    } else {
        mime.to_string()
    };
    Response::builder()
        .header(CONTENT_TYPE, content_type)
        .header(ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap()
}

/// Handler for `register_asynchronous_uri_scheme_protocol(SCHEME, handler)`.
pub fn handler<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || responder.respond(serve(&app, &request)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_url_hosts() {
        assert!(check_id("k3m9q2xv7a1p").is_ok());
        for id in ["", "3abc", "Abc", "a-b", "a.b"] {
            assert!(check_id(id).is_err(), "{id}");
        }
    }

    #[test]
    fn paths_stay_in_the_app() {
        assert!(check_path("/static/js/index.js").is_ok());
        assert!(check_path("/a/../../b").is_err());
    }

    #[test]
    fn app_links_name_a_saved_app() {
        let id = |url: &str| linked_app_id(&Url::parse(url).unwrap()).map(str::to_owned);
        assert_eq!(
            id("agentdeck://app/k3m9q2xv7a1p").as_deref(),
            Some("k3m9q2xv7a1p")
        );
        assert_eq!(id("agentdeck://share"), None);
        assert_eq!(id("agentdeck://app/a/b"), None);
    }

    fn temp_dir(name: &str) -> PathBuf {
        let seq = STAGING_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "agentdeck-saved-apps-test-{}-{}-{seq}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_archive(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut encoder);
            for (path, data) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_size(data.len() as u64);
                header.set_mode(0o644);
                header.set_cksum();
                builder.append_data(&mut header, path, *data).unwrap();
            }
            builder.finish().unwrap();
        }
        encoder.finish().unwrap()
    }

    #[test]
    fn pack_and_unpack_roundtrip_excludes_reserved_dir() {
        let src_root = temp_dir("pack-src");
        let app_dir = src_root.join("k3m9q2xv7a1p");
        fs::create_dir_all(app_dir.join("static")).unwrap();
        fs::create_dir_all(app_dir.join(RESERVED_DIR)).unwrap();
        fs::write(app_dir.join("index.html"), b"<html>v1</html>").unwrap();
        fs::write(
            app_dir.join("agentdeck.json"),
            br#"{"id":"k3m9q2xv7a1p","name":"Habit Tracker","description":"Track daily habits"}"#,
        )
        .unwrap();
        fs::write(app_dir.join("static/app.js"), b"console.log(1)").unwrap();
        fs::write(
            app_dir.join(SOURCE_PATH),
            br#"{"relayId":"r1","agent":"claude","cwd":"/tmp"}"#,
        )
        .unwrap();
        fs::write(app_dir.join(ICON_PATH), b"png-bytes").unwrap();

        let archive = pack_app_dir(&app_dir).unwrap();

        let dst_root = temp_dir("pack-dst");
        let installed = unpack_app_archive(&dst_root, &archive).unwrap();
        assert_eq!(installed.id, "k3m9q2xv7a1p");
        assert_eq!(installed.name, "Habit Tracker");
        assert_eq!(installed.description.as_deref(), Some("Track daily habits"));
        assert!(installed.source.is_none());

        let installed_dir = dst_root.join("k3m9q2xv7a1p");
        assert_eq!(
            fs::read(installed_dir.join("index.html")).unwrap(),
            b"<html>v1</html>"
        );
        assert_eq!(
            fs::read(installed_dir.join("static/app.js")).unwrap(),
            b"console.log(1)"
        );
        assert!(!installed_dir.join(RESERVED_DIR).exists());

        // Re-installing replaces the existing copy cleanly.
        fs::write(app_dir.join("index.html"), b"<html>v2</html>").unwrap();
        fs::remove_file(app_dir.join("static/app.js")).unwrap();
        let archive_v2 = pack_app_dir(&app_dir).unwrap();
        unpack_app_archive(&dst_root, &archive_v2).unwrap();
        assert_eq!(
            fs::read(installed_dir.join("index.html")).unwrap(),
            b"<html>v2</html>"
        );
        assert!(!installed_dir.join("static/app.js").exists());

        let _ = fs::remove_dir_all(src_root);
        let _ = fs::remove_dir_all(dst_root);
    }

    #[test]
    fn unpack_rejects_traversal_reserved_and_symlinks() {
        let dst_root = temp_dir("security");

        // Reserved __agentdeck directory injection
        let reserved = make_archive(&[
            ("index.html", b"<html/>"),
            ("agentdeck.json", br#"{"id":"a1","name":"A"}"#),
            ("__agentdeck/source.json", br#"{"relayId":"x"}"#),
        ]);
        assert!(unpack_app_archive(&dst_root, &reserved).is_err());

        // Path traversal (crafted raw header since tar::Builder rejects `..` by
        // default)
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut encoder);
            let mut header = tar::Header::new_gnu();
            header.as_gnu_mut().unwrap().name[..11].copy_from_slice(b"../evil.txt");
            header.set_size(4);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append(&header, &b"evil"[..]).unwrap();
            builder.finish().unwrap();
        }
        let traversal = encoder.finish().unwrap();
        assert!(unpack_app_archive(&dst_root, &traversal).is_err());

        // Symlink entry
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut encoder);
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(tar::EntryType::Symlink);
            header.set_size(0);
            header.set_mode(0o777);
            builder
                .append_link(&mut header, "link.txt", "/etc/passwd")
                .unwrap();
            builder.finish().unwrap();
        }
        let symlink = encoder.finish().unwrap();
        assert!(unpack_app_archive(&dst_root, &symlink).is_err());

        let _ = fs::remove_dir_all(dst_root);
    }

    #[test]
    fn unpack_rejects_missing_required_files_and_oversized_file() {
        let dst_root = temp_dir("limits");

        // Missing index.html
        let no_index = make_archive(&[("agentdeck.json", br#"{"id":"a1","name":"A"}"#)]);
        assert!(unpack_app_archive(&dst_root, &no_index).is_err());

        // Missing agentdeck.json
        let no_manifest = make_archive(&[("index.html", b"<html/>")]);
        assert!(unpack_app_archive(&dst_root, &no_manifest).is_err());

        // Invalid id in agentdeck.json
        let bad_id = make_archive(&[
            ("index.html", b"<html/>"),
            ("agentdeck.json", br#"{"id":"Bad-Id","name":"A"}"#),
        ]);
        assert!(unpack_app_archive(&dst_root, &bad_id).is_err());

        // Oversized single file (gzip compresses zeros tightly, tests streaming
        // cap)
        let big = vec![0u8; (MAX_ARCHIVE_FILE_BYTES + 1) as usize];
        let oversized = make_archive(&[
            ("index.html", b"<html/>"),
            ("agentdeck.json", br#"{"id":"a1","name":"A"}"#),
            ("big.bin", &big),
        ]);
        assert!(unpack_app_archive(&dst_root, &oversized).is_err());

        // Staging directories are cleaned up on failure
        assert!(fs::read_dir(&dst_root).unwrap().next().is_none());

        let _ = fs::remove_dir_all(dst_root);
    }
}
