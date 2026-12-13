use std::{
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::ImageFormat;
use rmcp::{
    ServiceExt,
    model::{CallToolRequestParams, CallToolResult, ClientConfig},
    service::{RoleClient, RunningService},
    transport::StreamableHttpClientTransport,
};
use serde_json::{Value, json};

use super::{Captured, JPEG_QUALITY, STREAM_JPEG_QUALITY, ScreenDriver, normalized_to_css};

const BROWSER4AGENT_BASE_URL: &str = "http://127.0.0.1:39271";
const BROWSER4AGENT_MCP_URL: &str = "http://127.0.0.1:39271/mcp";
const SCREENCAST_HEADER: &str = "x-b4a-screencast";
const SCREENCAST_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const FALLBACK_POLL_INTERVAL: Duration = Duration::from_millis(550);
const MAX_META_BYTES: usize = 1024 * 1024;
const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;

pub(super) type BrowserPeer = rmcp::service::Peer<RoleClient>;

fn local_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(SCREENCAST_CONNECT_TIMEOUT)
            .build()
            .expect("failed to build local HTTP client")
    })
}

#[derive(Debug)]
struct ScreencastFrame {
    meta: Value,
    jpeg: Vec<u8>,
}

struct LatestFrameSlot {
    state: Mutex<(Option<Result<ScreencastFrame, String>>, bool)>,
    notify: tokio::sync::Notify,
}

impl LatestFrameSlot {
    fn new() -> Self {
        Self {
            state: Mutex::new((None, false)),
            notify: tokio::sync::Notify::new(),
        }
    }

    fn push(&self, item: Result<ScreencastFrame, String>, close: bool) {
        let mut guard = self.state.lock().expect("lock poisoned");
        guard.0 = Some(item);
        if close {
            guard.1 = true;
        }
        drop(guard);
        self.notify.notify_one();
    }

    async fn next(&self) -> Result<ScreencastFrame, String> {
        loop {
            {
                let mut guard = self.state.lock().expect("lock poisoned");
                if let Some(item) = guard.0.take() {
                    return item;
                }
                if guard.1 {
                    return Err("Browser screencast ended".to_string());
                }
            }
            self.notify.notified().await;
        }
    }
}

struct ScreencastReader {
    slot: Arc<LatestFrameSlot>,
    reader_task: tokio::task::JoinHandle<()>,
}

impl ScreencastReader {
    fn spawn(mut response: reqwest::Response) -> Self {
        let slot = Arc::new(LatestFrameSlot::new());
        let writer = slot.clone();
        let reader_task = tokio::spawn(async move {
            let mut buf = Vec::new();
            loop {
                while let Some(parsed) = try_parse_screencast_frame(&mut buf) {
                    let is_terminal =
                        parsed.is_err() || parsed.as_ref().is_ok_and(|frame| frame.jpeg.is_empty());
                    writer.push(parsed, is_terminal);
                    if is_terminal {
                        return;
                    }
                }
                match response.chunk().await {
                    Ok(Some(chunk)) => buf.extend_from_slice(&chunk),
                    Ok(None) => {
                        writer.push(Err("Browser screencast ended".to_string()), true);
                        return;
                    }
                    Err(err) => {
                        writer.push(Err(format!("Browser screencast read failed: {err}")), true);
                        return;
                    }
                }
            }
        });
        Self { slot, reader_task }
    }

    async fn next_frame(&mut self) -> Result<ScreencastFrame, String> {
        self.slot.next().await
    }
}

impl Drop for ScreencastReader {
    fn drop(&mut self) {
        self.reader_task.abort();
    }
}

fn try_parse_screencast_frame(buf: &mut Vec<u8>) -> Option<Result<ScreencastFrame, String>> {
    if buf.len() < 4 {
        return None;
    }
    let meta_len = u32::from_be_bytes(buf[0..4].try_into().ok()?) as usize;
    if meta_len > MAX_META_BYTES {
        return Some(Err(format!(
            "Invalid screencast metadata length: {meta_len}"
        )));
    }
    let jpeg_len_offset = 4 + meta_len;
    if buf.len() < jpeg_len_offset + 4 {
        return None;
    }
    let jpeg_len =
        u32::from_be_bytes(buf[jpeg_len_offset..jpeg_len_offset + 4].try_into().ok()?) as usize;
    if jpeg_len > MAX_FRAME_BYTES {
        return Some(Err(format!("Invalid screencast frame length: {jpeg_len}")));
    }
    let total_len = jpeg_len_offset + 4 + jpeg_len;
    if buf.len() < total_len {
        return None;
    }
    let meta = match serde_json::from_slice::<Value>(&buf[4..jpeg_len_offset]) {
        Ok(value) => value,
        Err(err) => return Some(Err(format!("Invalid screencast metadata JSON: {err}"))),
    };
    let jpeg = buf[jpeg_len_offset + 4..total_len].to_vec();
    buf.drain(..total_len);
    Some(Ok(ScreencastFrame { meta, jpeg }))
}

enum ScreencastConnect {
    Connected(ScreencastReader),
    /// Older `browser4agent` without `/screencast`, Firefox, or DevTools open —
    /// fall back to throttled `screenshot_tab`.
    Fallback,
    /// Fatal error (tab closed, browser4agent unreachable, etc.).
    Fatal(String),
}

async fn connect_screencast(
    tab_id: i64,
    max_width: u32,
    max_height: u32,
    quality: u8,
) -> ScreencastConnect {
    let url = format!(
        "{BROWSER4AGENT_BASE_URL}/screencast?tab_id={tab_id}&max_width={max_width}&\
         max_height={max_height}&quality={quality}"
    );
    let response = match tokio::time::timeout(
        SCREENCAST_CONNECT_TIMEOUT,
        local_http_client().get(&url).send(),
    )
    .await
    {
        Ok(Ok(resp)) => resp,
        Ok(Err(err)) => {
            if err.is_connect() {
                return ScreencastConnect::Fatal(format!(
                    "browser4agent is not running (install its browser extension): {err}"
                ));
            }
            return ScreencastConnect::Fallback;
        }
        Err(_) => return ScreencastConnect::Fallback,
    };

    let has_marker = response
        .headers()
        .get(SCREENCAST_HEADER)
        .and_then(|v| v.to_str().ok())
        == Some("1");
    let status = response.status();

    if status.is_success() {
        return ScreencastConnect::Connected(ScreencastReader::spawn(response));
    }

    if (!has_marker && status == reqwest::StatusCode::NOT_FOUND)
        || (has_marker
            && matches!(
                status,
                reqwest::StatusCode::NOT_IMPLEMENTED | reqwest::StatusCode::CONFLICT
            ))
    {
        return ScreencastConnect::Fallback;
    }

    let detail = response
        .json::<Value>()
        .await
        .ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| format!("browser4agent screencast returned HTTP {status}"));
    ScreencastConnect::Fatal(detail)
}

enum BrowserMode {
    /// Push-based CDP `Page.startScreencast` over `browser4agent`'s local HTTP
    /// stream.
    Screencast(ScreencastReader),
    /// `screenshot_tab` via MCP (older `browser4agent`, Firefox, DevTools-open
    /// tabs, or single-frame capture).
    ScreenshotPoll {
        client: RunningService<RoleClient, ClientConfig>,
        frame: Value,
        quality: u8,
        min_interval: Option<Duration>,
    },
}

pub(super) struct BrowserDriver {
    tab_id: i64,
    mode: Option<BrowserMode>,
}

impl BrowserDriver {
    /// Single-frame capture driver (used by `screen_capture`).
    pub(super) async fn connect(tab_id: i64) -> Result<Self, String> {
        let client = connect_browser4agent().await?;
        let peer = client.peer();
        let tab = find_tab(peer, tab_id)
            .await?
            .ok_or_else(|| format!("Browser tab {tab_id} is closed"))?;
        let frame = json!({
            "kind": "browser",
            "title": tab.get("title").cloned().unwrap_or_default(),
            "url": tab.get("url").cloned().unwrap_or_default(),
            "mobile": tab_is_mobile(peer, tab_id).await,
        });
        Ok(Self {
            tab_id,
            mode: Some(BrowserMode::ScreenshotPoll {
                client,
                frame,
                quality: JPEG_QUALITY,
                min_interval: None,
            }),
        })
    }

    /// Live streaming driver: prefers `browser4agent`'s native CDP screencast
    /// stream, falling back to throttled `screenshot_tab` on older
    /// `browser4agent`, Firefox, or DevTools-open tabs.
    pub(super) async fn connect_stream(
        tab_id: i64,
        max_width: u32,
        max_height: u32,
    ) -> Result<Self, String> {
        match connect_screencast(tab_id, max_width, max_height, STREAM_JPEG_QUALITY).await {
            ScreencastConnect::Connected(reader) => {
                return Ok(Self {
                    tab_id,
                    mode: Some(BrowserMode::Screencast(reader)),
                });
            }
            ScreencastConnect::Fallback => {}
            ScreencastConnect::Fatal(err) => return Err(err),
        }

        let client = connect_browser4agent().await?;
        let peer = client.peer();
        let tab = find_tab(peer, tab_id)
            .await?
            .ok_or_else(|| format!("Browser tab {tab_id} is closed"))?;
        let mobile = tokio::time::timeout(Duration::from_millis(400), tab_is_mobile(peer, tab_id))
            .await
            .unwrap_or(false);
        let frame = json!({
            "kind": "browser",
            "title": tab.get("title").cloned().unwrap_or_default(),
            "url": tab.get("url").cloned().unwrap_or_default(),
            "mobile": mobile,
        });
        Ok(Self {
            tab_id,
            mode: Some(BrowserMode::ScreenshotPoll {
                client,
                frame,
                quality: STREAM_JPEG_QUALITY,
                min_interval: Some(FALLBACK_POLL_INTERVAL),
            }),
        })
    }
}

impl ScreenDriver for BrowserDriver {
    fn is_push(&self) -> bool {
        matches!(self.mode, Some(BrowserMode::Screencast(_)))
    }

    fn min_frame_interval(&self) -> Duration {
        match &self.mode {
            Some(BrowserMode::ScreenshotPoll {
                min_interval: Some(interval),
                ..
            }) => *interval,
            _ => Duration::from_millis(33),
        }
    }

    fn capture(
        &mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Captured, String>> + Send + '_>>
    {
        let tab_id = self.tab_id;
        Box::pin(async move {
            let Some(mode) = self.mode.as_mut() else {
                return Err("Browser service already closed".to_string());
            };
            match mode {
                BrowserMode::Screencast(reader) => {
                    let frame = reader.next_frame().await?;
                    if frame.jpeg.is_empty() {
                        let msg = frame
                            .meta
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("Browser screencast ended");
                        return Err(msg.to_string());
                    }
                    let css_viewport = parse_screencast_viewport(&frame.meta);
                    let info_frame = json!({
                        "kind": "browser",
                        "title": frame.meta.get("title").and_then(Value::as_str).unwrap_or_default(),
                        "url": frame.meta.get("url").and_then(Value::as_str).unwrap_or_default(),
                        "mobile": frame.meta.get("mobile").and_then(Value::as_bool).unwrap_or(false),
                    });
                    Ok(Captured::Frame {
                        bytes: frame.jpeg,
                        frame: info_frame,
                        format: ImageFormat::Jpeg,
                        css_viewport,
                    })
                }
                BrowserMode::ScreenshotPoll {
                    client,
                    frame,
                    quality,
                    ..
                } => capture_browser_fast(client.peer(), tab_id, frame.clone(), *quality).await,
            }
        })
    }

    fn browser_peer(&self) -> Option<BrowserPeer> {
        match &self.mode {
            Some(BrowserMode::ScreenshotPoll { client, .. }) => Some(client.peer().clone()),
            _ => None,
        }
    }

    fn detach_cdp(
        &mut self,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        let tab_id = self.tab_id;
        Box::pin(async move {
            if let Some(BrowserMode::ScreenshotPoll { client, .. }) = &self.mode {
                detach_cdp(client.peer(), tab_id).await;
            }
        })
    }

    fn close(&mut self) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>> {
        let mode = self.mode.take();
        Box::pin(async move {
            match mode {
                Some(BrowserMode::Screencast(reader)) => {
                    // Dropping the HTTP response closes the TCP connection and
                    // tells browser4agent to stop CDP screencast and detach.
                    drop(reader);
                }
                Some(BrowserMode::ScreenshotPoll { client, .. }) => {
                    let _ = client.cancel().await;
                }
                None => {}
            }
        })
    }
}

fn parse_screencast_viewport(meta: &Value) -> Option<(f64, f64)> {
    let w = meta.get("cssWidth").and_then(Value::as_f64)?;
    let h = meta.get("cssHeight").and_then(Value::as_f64)?;
    (w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0).then_some((w, h))
}

pub(super) async fn connect_browser4agent()
-> Result<RunningService<RoleClient, ClientConfig>, String> {
    ClientConfig::default()
        .serve(StreamableHttpClientTransport::from_uri(
            BROWSER4AGENT_MCP_URL,
        ))
        .await
        .map_err(|err| {
            format!("browser4agent is not running (install its browser extension): {err}")
        })
}

/// Minimal metadata for an open browser tab reported by `browser4agent`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserTab {
    pub id: i64,
    pub url: String,
}

async fn list_tabs(peer: &BrowserPeer) -> Result<Vec<Value>, String> {
    let tabs = call_tool(peer, "list_tabs", json!({})).await?;
    Ok(tool_text(&tabs)
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .and_then(|tabs| tabs.get("tabs")?.as_array().cloned())
        .unwrap_or_default())
}

async fn find_tab(peer: &BrowserPeer, tab_id: i64) -> Result<Option<Value>, String> {
    Ok(list_tabs(peer)
        .await?
        .into_iter()
        .find(|tab| tab.get("id").and_then(Value::as_i64) == Some(tab_id)))
}

/// Lists open tabs from `browser4agent`; returns `None` when `browser4agent`
/// is not running or unreachable within 2 seconds.
pub async fn list_browser_tabs() -> Option<Vec<BrowserTab>> {
    let check = async {
        let client = connect_browser4agent().await.ok()?;
        let tabs = list_tabs(client.peer()).await.ok();
        let _ = client.cancel().await;
        tabs.map(|items| {
            items
                .into_iter()
                .filter_map(|tab| {
                    let id = tab.get("id").and_then(Value::as_i64)?;
                    let url = tab
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    Some(BrowserTab { id, url })
                })
                .collect()
        })
    };
    tokio::time::timeout(Duration::from_secs(2), check)
        .await
        .ok()
        .flatten()
}

/// Whether browser4agent on this machine drives the browser holding this tab.
/// Tab ids are per browser, so the URL must match too.
pub async fn browser_has_tab(tab_id: i64, url: &str) -> bool {
    let check = async {
        let client = connect_browser4agent().await.ok()?;
        let tab = find_tab(client.peer(), tab_id).await.ok().flatten();
        let _ = client.cancel().await;
        tab
    };
    tokio::time::timeout(Duration::from_secs(1), check)
        .await
        .ok()
        .flatten()
        .is_some_and(|tab| tab.get("url").and_then(Value::as_str) == Some(url))
}

/// Opens `url` in a new tab of the browser running `browser4agent` and returns
/// its tab id, or `None` when `browser4agent` is unavailable.
pub async fn open_browser_tab(url: &str) -> Option<i64> {
    let url = url.to_string();
    let open = async move {
        let client = connect_browser4agent().await.ok()?;
        let result = call_tool(
            client.peer(),
            "execute_script_in_background",
            json!({
                "func_str": "async (url) => { const tab = await chrome.tabs.create({ url }); return tab.id; }",
                "args": [url],
            }),
        )
        .await
        .ok();
        let _ = client.cancel().await;
        let result = result?;
        tool_text(&result)
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
            .and_then(|value| value.get("result")?.as_i64().or_else(|| value.as_i64()))
    };
    tokio::time::timeout(Duration::from_secs(5), open)
        .await
        .ok()
        .flatten()
}

/// Best-effort closes a tab in the browser running `browser4agent`.
pub async fn close_browser_tab(tab_id: i64) {
    let close = async move {
        let Ok(client) = connect_browser4agent().await else {
            return;
        };
        let _ = call_tool(
            client.peer(),
            "execute_script_in_background",
            json!({
                "func_str": "async (id) => { await chrome.tabs.remove(id); }",
                "args": [tab_id],
            }),
        )
        .await;
        let _ = client.cancel().await;
    };
    let _ = tokio::time::timeout(Duration::from_secs(3), close).await;
}

fn detect_image_format(mime_type: &str, bytes: &[u8]) -> Result<ImageFormat, String> {
    if let Ok(format) = image::guess_format(bytes) {
        return Ok(format);
    }
    let mime = mime_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/jpeg" | "image/jpg" => Ok(ImageFormat::Jpeg),
        "image/png" => Ok(ImageFormat::Png),
        _ => Err(format!("Unsupported screenshot format ({mime_type})")),
    }
}

async fn capture_browser_fast(
    peer: &BrowserPeer,
    tab_id: i64,
    frame: Value,
    quality: u8,
) -> Result<Captured, String> {
    let shot = call_tool(
        peer,
        "screenshot_tab",
        json!({ "tab_id": tab_id, "format": "jpeg", "quality": quality }),
    )
    .await?;
    let data = shot
        .content
        .iter()
        .find_map(|content| content.as_image())
        .ok_or("browser4agent returned no screenshot")?;
    let bytes = STANDARD
        .decode(&data.data)
        .map_err(|err| format!("Invalid browser screenshot: {err}"))?;
    let format = detect_image_format(&data.mime_type, &bytes)?;
    Ok(Captured::Frame {
        bytes,
        frame,
        format,
        css_viewport: None,
    })
}

/// Whether the tab emulates a phone (DevTools device mode sets a mobile UA
/// and coarse pointer). Pages that reject scripts, like `chrome://`, count as
/// desktop.
async fn tab_is_mobile(peer: &BrowserPeer, tab_id: i64) -> bool {
    let script = json!({
        "tab_id": tab_id,
        "func_str": "() => !!navigator.userAgentData?.mobile || matchMedia('(pointer: coarse)').matches",
    });
    let Ok(result) = call_tool(peer, "execute_script", script).await else {
        return false;
    };
    tool_text(&result)
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .and_then(|value| value.get("result")?.as_bool())
        .unwrap_or(false)
}

async fn call_tool(
    peer: &BrowserPeer,
    name: &str,
    arguments: Value,
) -> Result<CallToolResult, String> {
    let Value::Object(arguments) = arguments else {
        unreachable!("tool arguments are an object");
    };
    let result = peer
        .call_tool(CallToolRequestParams::new(name.to_string()).with_arguments(arguments))
        .await
        .map_err(|err| format!("browser4agent {name} failed: {err}"))?;
    if result.is_error == Some(true) {
        let text = tool_text(&result).unwrap_or_default();
        return Err(format!("browser4agent {name} failed: {text}"));
    }
    Ok(result)
}

fn tool_text(result: &CallToolResult) -> Option<&str> {
    result
        .content
        .iter()
        .find_map(|content| Some(content.as_text()?.text.as_str()))
}

fn parse_cdp_viewport(metrics: &Value) -> Result<(f64, f64), String> {
    for key in [
        "cssVisualViewport",
        "visualViewport",
        "cssLayoutViewport",
        "layoutViewport",
    ] {
        let Some(viewport) = metrics.get(key) else {
            continue;
        };
        let width = viewport.get("clientWidth").and_then(Value::as_f64);
        let height = viewport.get("clientHeight").and_then(Value::as_f64);
        if let (Some(w), Some(h)) = (width, height)
            && w.is_finite()
            && h.is_finite()
            && w > 0.0
            && h > 0.0
        {
            return Ok((w, h));
        }
    }
    Err("Failed to read browser viewport dimensions via CDP".to_string())
}

async fn cdp_command(
    peer: &BrowserPeer,
    tab_id: i64,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let result = call_tool(
        peer,
        "debugger_send_command",
        json!({ "tab_id": tab_id, "method": method, "params": params }),
    )
    .await?;
    let Some(text) = tool_text(&result) else {
        return Ok(Value::Null);
    };
    serde_json::from_str(text).map_err(|err| format!("Invalid CDP {method} response: {err}"))
}

pub(super) async fn detach_cdp(peer: &BrowserPeer, tab_id: i64) {
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        call_tool(peer, "debugger_detach", json!({ "tab_id": tab_id })),
    )
    .await;
}

pub(super) enum FastTapResult {
    Handled,
    /// Endpoint not present on older `browser4agent`; caller should fall back
    /// to MCP.
    Unavailable,
    Error(String),
}

/// Fast-path tap via `browser4agent`'s `/screencast/input` endpoint (zero
/// QuickJS VM overhead, zero MCP round-trips).
pub(super) async fn tap_fast(tab_id: i64, x: f64, y: f64, viewport: (f64, f64)) -> FastTapResult {
    let css_x = normalized_to_css(x, viewport.0);
    let css_y = normalized_to_css(y, viewport.1);
    let url = format!("{BROWSER4AGENT_BASE_URL}/screencast/input");
    let response = match local_http_client()
        .post(&url)
        .json(&json!({
            "tabId": tab_id,
            "action": "tap",
            "x": css_x,
            "y": css_y,
        }))
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(_) => return FastTapResult::Unavailable,
    };

    let has_marker = response
        .headers()
        .get(SCREENCAST_HEADER)
        .and_then(|v| v.to_str().ok())
        == Some("1");
    let status = response.status();

    if status.is_success() {
        return FastTapResult::Handled;
    }
    if !has_marker && status == reqwest::StatusCode::NOT_FOUND {
        return FastTapResult::Unavailable;
    }
    let detail = response
        .json::<Value>()
        .await
        .ok()
        .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| format!("browser4agent input returned HTTP {status}"));
    FastTapResult::Error(detail)
}

async fn cdp_click(peer: &BrowserPeer, tab_id: i64, css_x: f64, css_y: f64) -> Result<(), String> {
    cdp_command(
        peer,
        tab_id,
        "Input.dispatchMouseEvent",
        json!({
            "type": "mousePressed",
            "x": css_x,
            "y": css_y,
            "button": "left",
            "buttons": 1,
            "clickCount": 1,
        }),
    )
    .await?;
    cdp_command(
        peer,
        tab_id,
        "Input.dispatchMouseEvent",
        json!({
            "type": "mouseReleased",
            "x": css_x,
            "y": css_y,
            "button": "left",
            "buttons": 0,
            "clickCount": 1,
        }),
    )
    .await?;
    Ok(())
}

/// Dispatches a click at normalized `(x, y)` via MCP CDP fallback (used when
/// `/screencast/input` is unavailable on older `browser4agent`) and returns the
/// CSS viewport size used.
pub(super) async fn tap(
    peer: &BrowserPeer,
    tab_id: i64,
    x: f64,
    y: f64,
    cached_viewport: Option<(f64, f64)>,
) -> Result<(f64, f64), String> {
    let (width, height) = match cached_viewport {
        Some(viewport) => viewport,
        None => {
            let metrics = cdp_command(peer, tab_id, "Page.getLayoutMetrics", json!({})).await?;
            parse_cdp_viewport(&metrics)?
        }
    };
    let css_x = normalized_to_css(x, width);
    let css_y = normalized_to_css(y, height);
    cdp_click(peer, tab_id, css_x, css_y).await?;
    Ok((width, height))
}

#[cfg(test)]
mod tests {
    use image::{RgbImage, codecs::jpeg::JpegEncoder};

    use super::*;

    #[test]
    fn detects_jpeg_and_png_formats() {
        assert_eq!(
            detect_image_format("image/jpeg", &[]).unwrap(),
            ImageFormat::Jpeg
        );
        assert_eq!(
            detect_image_format("image/PNG; charset=utf-8", &[]).unwrap(),
            ImageFormat::Png
        );

        let image = RgbImage::from_pixel(4, 4, image::Rgb([1, 2, 3]));
        let mut jpeg = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg, JPEG_QUALITY)
            .encode_image(&image)
            .unwrap();
        assert_eq!(detect_image_format("", &jpeg).unwrap(), ImageFormat::Jpeg);
        assert_eq!(
            detect_image_format("image/jpeg", b"\x89PNG\r\n\x1a\n").unwrap(),
            ImageFormat::Png
        );
    }

    #[test]
    fn parses_cdp_layout_metrics_viewport() {
        let metrics = json!({
            "visualViewport": { "clientWidth": 800.0, "clientHeight": 600.0 },
            "cssVisualViewport": { "clientWidth": 390.0, "clientHeight": 844.0 },
        });
        assert_eq!(parse_cdp_viewport(&metrics).unwrap(), (390.0, 844.0));

        let fallback = json!({
            "layoutViewport": { "clientWidth": 1280, "clientHeight": 720 },
        });
        assert_eq!(parse_cdp_viewport(&fallback).unwrap(), (1280.0, 720.0));
        assert!(parse_cdp_viewport(&json!({})).is_err());
    }

    #[test]
    fn parses_chunked_screencast_frames() {
        let meta1 = serde_json::to_vec(&json!({
            "cssWidth": 1280.0,
            "cssHeight": 720.0,
            "title": "Login",
            "url": "https://example.com/login",
            "mobile": false,
        }))
        .unwrap();
        let jpeg1 = b"jpeg-one";
        let meta2 = serde_json::to_vec(&json!({ "error": "Tab closed" })).unwrap();

        let mut wire = Vec::new();
        wire.extend_from_slice(&(meta1.len() as u32).to_be_bytes());
        wire.extend_from_slice(&meta1);
        wire.extend_from_slice(&(jpeg1.len() as u32).to_be_bytes());
        wire.extend_from_slice(jpeg1);
        wire.extend_from_slice(&(meta2.len() as u32).to_be_bytes());
        wire.extend_from_slice(&meta2);
        wire.extend_from_slice(&0u32.to_be_bytes());

        // Partial chunk returns None until complete.
        let mut buf = wire[..6].to_vec();
        assert!(try_parse_screencast_frame(&mut buf).is_none());

        buf.extend_from_slice(&wire[6..]);
        let f1 = try_parse_screencast_frame(&mut buf).unwrap().unwrap();
        assert_eq!(f1.jpeg, jpeg1);
        assert_eq!(parse_screencast_viewport(&f1.meta), Some((1280.0, 720.0)));

        let f2 = try_parse_screencast_frame(&mut buf).unwrap().unwrap();
        assert!(f2.jpeg.is_empty());
        assert_eq!(f2.meta["error"], "Tab closed");
        assert!(buf.is_empty());
    }

    #[tokio::test]
    async fn latest_frame_slot_coalesces_and_reports_close() {
        let slot = LatestFrameSlot::new();
        slot.push(
            Ok(ScreencastFrame {
                meta: json!({ "n": 1 }),
                jpeg: b"old".to_vec(),
            }),
            false,
        );
        slot.push(
            Ok(ScreencastFrame {
                meta: json!({ "n": 2 }),
                jpeg: b"new".to_vec(),
            }),
            false,
        );
        let frame = slot.next().await.unwrap();
        assert_eq!(frame.jpeg, b"new");
        assert_eq!(frame.meta["n"], 2);

        slot.push(Err("closed".to_string()), true);
        assert_eq!(slot.next().await.unwrap_err(), "closed");
        assert_eq!(slot.next().await.unwrap_err(), "Browser screencast ended");
    }
}
